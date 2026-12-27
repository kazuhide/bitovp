import {
	isAisaManagedLivePlan,
	markWithheldPlanSources,
	patchLivePresetSchema,
	patchPlanPresetSchema,
	planHasErrors,
	publicVodSourceProjection,
	validateLiveChannel,
	validatePlan,
	watchSelfIntersectionIssues,
	watchTemplateIssues,
} from "@bitovp/core";
import { DB_NULL, type Prisma, watchAzureOutputAccounts } from "@bitovp/db";
import { NextResponse } from "next/server";
import { aisaLiveAccessAllowed } from "@/lib/server/aisa-live-access";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	liveMirrorWriteGate,
	liveWriteEnvelope,
} from "@/lib/server/live-mirror-gate";
import {
	resolveAzureDeliveryPlan,
	serverPlanValidationOptions,
} from "@/lib/server/plan-validation";
import { equivalentVodPlanDefaults } from "@/lib/server/vod-plan-defaults";
import { azureOutputAccountError } from "@/lib/vod-azure-outputs";
import {
	editWatchConfiguration,
	saveWatchChanges,
} from "@/lib/watch/configuration";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * Structural JSON equality — order-insensitive for objects, sensitive for
 * arrays. Needed because the stored body round-tripped through jsonb (which
 * normalizes key order), so `JSON.stringify` equality would false-negative
 * and bump `revision` on every body-carrying PATCH.
 */
function jsonStructuralEqual(a: unknown, b: unknown): boolean {
	if (a === b) {
		return true;
	}
	if (Array.isArray(a) || Array.isArray(b)) {
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((v, i) => jsonStructuralEqual(v, b[i]))
		);
	}
	if (a && b && typeof a === "object" && typeof b === "object") {
		const ak = Object.keys(a);
		const bk = Object.keys(b);
		return (
			ak.length === bk.length &&
			ak.every(
				(k) =>
					Object.hasOwn(b, k) &&
					jsonStructuralEqual(
						(a as Record<string, unknown>)[k],
						(b as Record<string, unknown>)[k],
					),
			)
		);
	}
	return false;
}

/**
 * One user plan preset, full body included (for loading into the wizard). Legacy HDR source locators are withheld on reads. Scoped to `kind: FULL_PLAN` so this surface
 * only ever touches plan presets.
 */
export async function GET(_req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		const ctx = await getServerContext();
		// Both TEMPLATE kinds  — partial kinds stay invisible
		// to this surface. FULL_PLAN consumers are unaffected: their ids are
		// FULL_PLAN rows.
		const preset = await ctx.prisma.preset.findFirst({
			where: { id, kind: { in: ["FULL_PLAN", "LIVE_PLAN"] } },
		});
		if (!preset) {
			return jsonError(404, "Not found");
		}
		if (
			preset.kind === "LIVE_PLAN" &&
			isAisaManagedLivePlan(preset.body) &&
			!aisaLiveAccessAllowed(ctx.tenant)
		)
			return jsonError(404, "Not found");
		const safe = publicVodSourceProjection(preset, preset.body);
		return NextResponse.json(
			{ ...safe, body: markWithheldPlanSources(preset.body, safe.body) },
			{
				headers: { "Cache-Control": "private, no-store" },
			},
		);
	} catch (err) {
		return routeError(err);
	}
}

/**
 * Re-edit . Compare-and-set on `updatedAt`: the client sends
 * the row's updatedAt as it last read it; a lost race is a 409, never a
 * silent last-writer-wins. `revision` bumps only when the body CHANGES
 * (structural compare — jsonb normalized the stored key order, so stringify
 * equality would bump spuriously); metadata/launchDefaults edits never bump.
 * A body the wizard cannot re-open is refused with the same PRESET-SAVE rule
 * as POST — an uneditable template violates the feature's own requirement.
 */
export async function PATCH(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	const { request: rawBody, confirmation } = liveWriteEnvelope(
		await readJson(req),
	);
	try {
		const ctx = await getServerContext();
		return await editWatchConfiguration(ctx.prisma, async (tx, actions) => {
			// The row's KIND picks the schema : a LIVE_PLAN row's
			// plan field must parse as a live plan, with the live validator as its
			// openability gate. Read kind+body in one query; the CAS below still
			// closes the read-write window.
			const current = await tx.preset.findFirst({
				where: { id, kind: { in: ["FULL_PLAN", "LIVE_PLAN"] } },
				select: { body: true, kind: true },
			});
			if (!current) {
				return jsonError(404, "Not found");
			}
			const isLive = current.kind === "LIVE_PLAN";
			if (
				isLive &&
				isAisaManagedLivePlan(current.body) &&
				!aisaLiveAccessAllowed(ctx.tenant)
			)
				return jsonError(404, "Not found");
			const parsed = (
				isLive ? patchLivePresetSchema : patchPlanPresetSchema
			).safeParse(rawBody);
			if (!parsed.success) {
				return validationError(parsed.error);
			}
			if (
				isLive &&
				isAisaManagedLivePlan(parsed.data.plan) &&
				!aisaLiveAccessAllowed(ctx.tenant)
			)
				return jsonError(404, "Not found");
			if (parsed.data.plan !== undefined) {
				let azureOutputAccounts: ReadonlyMap<string, string> | undefined;
				if (!isLive) {
					const resolved = await resolveAzureDeliveryPlan(
						tx,
						parsed.data.plan as Parameters<typeof validatePlan>[0],
					);
					if (!resolved.plan) return jsonError(400, azureOutputAccountError);
					parsed.data.plan = resolved.plan;
					azureOutputAccounts = resolved.accounts;
				}
				const gate = isLive
					? validateLiveChannel(
							parsed.data.plan as Parameters<typeof validateLiveChannel>[0],
							serverPlanValidationOptions(),
						)
					: validatePlan(
							parsed.data.plan as Parameters<typeof validatePlan>[0],
							serverPlanValidationOptions(),
						);
				if (planHasErrors(gate)) {
					return jsonError(400, "Plan has validation errors");
				}
				if (isLive) {
					const blocked = liveMirrorWriteGate(
						ctx.tenant,
						parsed.data.plan as Parameters<typeof validateLiveChannel>[0],
						{
							action: "replace",
							presetId: id,
							expectedUpdatedAt: parsed.data.expectedUpdatedAt,
						},
						confirmation,
					);
					if (blocked) return blocked;
				}
				/**
				 * A watch rule's self-intersection check runs when the RULE is saved
				 * and this route can move the ground
				 * under it afterwards. A preset that was a safe watch template when
				 * the rule was created can be edited here to write into the bucket
				 * and prefix that rule watches, and the sweep would then discover
				 * every encode's own output as a new source: an unbounded, billable
				 * loop, reached without touching the rule at all.
				 *
				 * So the same rule is enforced from the other side. Only rules that
				 * actually USE this preset are consulted, and the check runs against
				 * the INCOMING body.
				 */
				const watchers = await tx.watchRule.findMany({
					where: { presetId: id },
					select: {
						id: true,
						outputCredentialId: true,
						name: true,
						credentialId: true,
						azureAccountName: true,
						bucket: true,
						prefix: true,
						outputPrefixTemplate: true,
						credential: { select: { provider: true } },
					},
				});
				if (watchers.length && !azureOutputAccounts)
					azureOutputAccounts = await watchAzureOutputAccounts(
						tx,
						parsed.data.plan,
					);
				for (const rule of watchers) {
					if (rule.outputCredentialId) continue; // Validate the effective destination after CAS, inside this transaction.
					const issues = watchSelfIntersectionIssues(parsed.data.plan, {
						...rule,
						azureOutputAccounts,
					});
					if (issues.length > 0) {
						return jsonError(
							422,
							`Watch rule "${rule.name}" cannot use these output settings. ${issues[0]?.message}`,
							{ issues },
						);
					}
					// Same reasoning, second rule:
					// a create-time compatibility check is bypassable by editing the
					// preset afterwards. An edit that swaps the template's input to
					// a kind substitution cannot target — or to one this rule's
					// credential cannot back — would leave the rule claiming objects
					// and failing on every one of them.
					const compat = watchTemplateIssues(parsed.data.plan, {
						// Optional: an unresolvable credential degrades to the
						// documented "caller could not resolve one" arm — the check is
						// skipped rather than crashing the edit.
						credentialProvider: rule.credential?.provider,
						// EVERY create-time template code except NOT_A_PLAN. The first
						// cut filtered to INPUT_KIND and CREDENTIAL_PROVIDER, which
						// left the bypass HALF-open: watch-rules/route.ts enforces
						// all four at create time, and INPUT_COUNT / NO_INGEST are
						// just as voidable by editing the preset afterwards. Review
						// proved it by running the route — adding a second input and
						// re-pointing an ingest stream at it (a separate audio
						// mezzanine, a perfectly valid edit) returned 200 and wrote
						// the preset, after which the rule claimed objects and failed
						// on every one with INPUT_COUNT.
						//
						// NOT_A_PLAN stays out: a LIVE_PLAN body legitimately trips
						// it, and this branch runs for plan presets of either kind.
					}).filter((i) => i.code !== "NOT_A_PLAN");
					if (compat.length > 0) {
						return jsonError(
							422,
							// The remedy, not just the diagnosis. Rule PATCH deliberately
							// cannot change credentialId/presetId (bucket/credential/preset
							// changes are a NEW rule), so an operator told only "this
							// breaks rule X" has no way to act on it from the rule side.
							`This preset is the template for watch rule "${rule.name}", and the edit would leave that rule unable to instantiate it. Either keep the preset compatible, or select a compatible preset for that watch rule`,
							{ issues: compat },
						);
					}
				}
			}
			// The bump decision reads the CURRENT body outside the write — safe
			// because the CAS below closes the window: if the body changed after
			// this read, updatedAt moved too and the update matches zero rows.
			const savedPlan = parsed.data.plan;
			const sameLegacyPlan =
				savedPlan !== undefined &&
				current.kind === "FULL_PLAN" &&
				equivalentVodPlanDefaults(savedPlan).some((variant) =>
					jsonStructuralEqual(current.body, variant),
				);
			const bump =
				savedPlan !== undefined &&
				!sameLegacyPlan &&
				!jsonStructuralEqual(current.body, savedPlan);
			const affected =
				bump && !isLive
					? await tx.$queryRaw<
							{ id: string }[]
						>`SELECT id FROM "WatchRule" WHERE "presetId"=${id}::uuid ORDER BY id FOR UPDATE`
					: [];
			const result = await tx.preset.updateMany({
				where: {
					id,
					kind: current.kind,
					updatedAt: new Date(parsed.data.expectedUpdatedAt),
				},
				data: {
					...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
					...(parsed.data.description !== undefined
						? { description: parsed.data.description }
						: {}),
					...(savedPlan !== undefined
						? {
								body: sameLegacyPlan
									? (current.body as Prisma.InputJsonValue)
									: savedPlan,
							}
						: {}),
					...(parsed.data.launchDefaults !== undefined
						? {
								launchDefaults:
									parsed.data.launchDefaults === null
										? DB_NULL
										: parsed.data.launchDefaults,
							}
						: {}),
					...(bump ? { revision: { increment: 1 } } : {}),
				},
			});
			if (result.count === 0) {
				// The row existed a moment ago (read above) — zero matches means
				// updatedAt moved: a lost race. (A concurrent DELETE lands here
				// too; the client's re-GET disambiguates to 404.)
				return jsonError(
					409,
					"Preset was modified since you loaded it — reload and retry",
				);
			}
			if (affected.length)
				await saveWatchChanges(
					tx,
					actions,
					affected.map((rule) => rule.id),
					"edit",
				);
			const updated = await tx.preset.findFirst({
				where: { id, kind: current.kind },
			});
			if (!updated) {
				return jsonError(404, "Not found");
			}
			// Another writer can replace the body after our successful CAS. The
			// reread is a new response, so authorize the version actually returned.
			if (
				updated.kind === "LIVE_PLAN" &&
				isAisaManagedLivePlan(updated.body) &&
				!aisaLiveAccessAllowed(ctx.tenant)
			)
				return jsonError(404, "Not found");
			const safe = publicVodSourceProjection(updated, updated.body);
			return NextResponse.json(
				{ ...safe, body: markWithheldPlanSources(updated.body, safe.body) },
				{
					headers: { "Cache-Control": "private, no-store" },
				},
			);
		});
	} catch (err) {
		// @@unique([kind, name]) collision on rename → P2002.
		if ((err as { code?: string }).code === "P2002") {
			return jsonError(409, "A preset with that name exists");
		}
		return routeError(err);
	}
}

export async function DELETE(_req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		const ctx = await getServerContext();
		let permittedKinds: Prisma.PresetWhereInput = {
			kind: { in: ["FULL_PLAN", "LIVE_PLAN"] },
		};
		if (!aisaLiveAccessAllowed(ctx.tenant)) {
			const current = await ctx.prisma.preset.findFirst({
				where: { id, kind: "LIVE_PLAN" },
				select: { body: true },
			});
			if (current && isAisaManagedLivePlan(current.body))
				return jsonError(404, "Not found");
			const ordinaryKinds: Prisma.PresetWhereInput[] = [{ kind: "FULL_PLAN" }];
			// Bind nonowner deletion to the inspected Live body. A concurrent
			// conversion into AISA must not pass the earlier authorization.
			if (current && current.body !== null)
				ordinaryKinds.push({
					kind: "LIVE_PLAN",
					body: { equals: current.body },
				});
			permittedKinds = { OR: ordinaryKinds };
		}
		// Ordinary preset deletion stays idempotent when the authorized row
		// disappeared or changed after the read.
		await ctx.prisma.preset.deleteMany({
			where: { id, ...permittedKinds },
		});
		return new NextResponse(null, { status: 204 });
	} catch (err) {
		// WatchRule.preset is onDelete: Restrict — a rule without its template
		// is a broken automation, so the delete is refused, not cascaded
		// . P2003 = the FK said no.
		if ((err as { code?: string }).code === "P2003") {
			return jsonError(
				409,
				"Watch rules reference this template — delete or repoint them first",
			);
		}
		return routeError(err);
	}
}
