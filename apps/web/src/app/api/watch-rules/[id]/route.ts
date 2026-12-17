import { watchSelfIntersectionIssues, watchTemplateIssues } from "@bitovp/core";
import { watchAzureOutputAccounts } from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	completeWatchSync,
	routeId,
	syncWatchWindows,
} from "@/lib/watch/aws-route-sync";
import { watchWebhookPath } from "@/lib/watch/cloud-events";
import {
	editWatchConfiguration,
	lockWatchRule,
	outputSnapshot,
	saveWatchChanges,
} from "@/lib/watch/configuration";
import {
	watchOutputPrefixTemplateSchema,
	watchRuleResponse,
} from "@/lib/watch/schemas";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * Rule detail : the rule + its recent object rows with job
 * linkage — the operator's answer to "what happened to my file".
 */
export async function GET(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		const ctx = await getServerContext();
		const rule = await ctx.prisma.watchRule.findUnique({
			where: { id },
			include: {
				credential: { select: { label: true } },
				preset: { select: { name: true } },
			},
		});
		if (!rule) {
			return jsonError(404, "Not found");
		}
		// The activity view is intentionally bounded. Held receipts have their own
		// stable order so approving a row cannot shift another one past the cursor.
		const query = new URL(req.url).searchParams;
		const held = query.get("held") === "1";
		const after = query.get("after");
		if (held && after !== null) {
			const invalid = invalidIdResponse(after);
			if (invalid) return invalid;
		}
		const limit = 100;
		const objects = await ctx.prisma.watchedObject.findMany({
			where: {
				watchRuleId: id,
				...(held && {
					holdReason: "WATCH_CONFIG_REVISION_CHANGED",
					state: "ERROR",
					encodingJobId: null,
					...(after && { id: { gt: after } }),
				}),
			},
			orderBy: held ? { id: "asc" } : { updatedAt: "desc" },
			take: held ? limit + 1 : limit,
			omit: { s3Event: true },
			include: {
				encodingJob: { select: { id: true, status: true, name: true } },
			},
		});
		const { s3EventTokenHash, ...publicRule } = rule;
		return NextResponse.json({
			...watchRuleResponse(publicRule),
			watchLambdaArn: rule.awsManagedEventRouting
				? process.env.BITOVP_AWS_WATCH_LAMBDA_ARN
				: undefined,
			...(rule.triggerMode !== "POLL"
				? {
						webhookPath: watchWebhookPath(rule.organizationId, rule.id),
						eventTokenConfigured: !!s3EventTokenHash,
					}
				: {}),
			credentialLabel: rule.credential.label,
			presetName: rule.preset.name,
			credential: undefined,
			preset: undefined,
			...(held &&
				objects.length > limit && { nextHeldCursor: objects[limit - 1]?.id }),
			objects: objects.slice(0, limit).map((object) => ({
				...object,
				// BigInt cannot serialize; the UI only displays it.
				size: object.size === null ? null : Number(object.size),
			})),
		});
	} catch (err) {
		return routeError(err);
	}
}

const patchSchema = z.strictObject({
	enabled: z.boolean().optional(),
	presetId: z.uuid().optional(),
	outputLocationPresetId: z.uuid().nullable().optional(),
	/**
	 * : required (as literal true) to enable a rule the data
	 * reset disarmed. The reset deleted WatchedObject — the at-most-once
	 * memory — so this enable re-detects EVERYTHING under the prefix and
	 * submits billable encodings. The one-object re-arm route guards the
	 * same act three ways; the all-objects version was unguarded.
	 */
	acknowledgeRedetection: z.literal(true).optional(),
	extensions: z
		.array(z.string().min(1).max(16).toLowerCase())
		.max(20)
		.optional(),
	// review-87b I-3: the SAME refined schema as create — a PATCH must not
	// bypass the uniquifying-token requirement.
	outputPrefixTemplate: watchOutputPrefixTemplateSchema.optional(),
	labels: z.array(z.string().min(1).max(64)).max(10).optional(),
	pollIntervalSec: z.number().int().min(60).max(3_600).optional(),
	stabilityChecks: z.number().int().min(1).max(10).optional(),
	maxConcurrentJobs: z.number().int().min(1).max(20).optional(),
});

/** The watched source stays immutable; output and template edits keep its receipts. */
export async function PATCH(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	const parsed = patchSchema.safeParse(await readJson(req));
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	try {
		const ctx = await getServerContext();
		return await editWatchConfiguration(ctx.prisma, async (tx, actions) => {
			const { acknowledgeRedetection, ...patch } = parsed.data;
			await lockWatchRule(tx, id);
			const output = await outputSnapshot(tx, patch.outputLocationPresetId);
			const data: Record<string, unknown> = { ...patch, ...output };
			if (patch.presetId) {
				const preset = await tx.preset.findUnique({
					where: { id: patch.presetId },
					select: { kind: true },
				});
				if (preset?.kind !== "FULL_PLAN")
					return jsonError(422, "Preset must be a FULL_PLAN preset", {
						code: "WATCH_PRESET_UNAVAILABLE",
					});
			}
			let expectedResetStamp: Date | null | undefined;
			// Re-enabling a rule must pass the same checks as creating one, even
			// when its output prefix is unchanged. A retired template can still be paused.
			if (
				patch.enabled !== undefined ||
				patch.outputPrefixTemplate !== undefined
			) {
				const rule = await tx.watchRule.findUnique({
					where: { id },
					select: {
						disarmedByResetAt: true,
						outputCredentialId: true,
						awsManagedEventRouting: true,
						triggerMode: true,
						credentialId: true,
						credential: { select: { provider: true } },
						azureAccountName: true,
						bucket: true,
						prefix: true,
						outputPrefixTemplate: true,
						preset: { select: { body: true } },
					},
				});
				if (!rule) return jsonError(404, "Not found");
				if (patch.enabled !== undefined && rule.triggerMode !== "POLL") {
					delete data.enabled;
					data.eventEnabled = patch.enabled;
				}
				if (patch.enabled) expectedResetStamp = rule.disarmedByResetAt;
				if (patch.enabled && rule.disarmedByResetAt) {
					if (!acknowledgeRedetection) {
						// 409, not 400: the request is well-formed; the STATE makes
						// it billable, and the caller must say they know.
						return jsonError(
							409,
							rule.triggerMode !== "POLL"
								? rule.awsManagedEventRouting
									? "The data reset deleted this rule’s history. Enabling it issues a new token and replayed uploads may start new encodings. Confirm redetection to enable."
									: "The data reset deleted this rule’s event history and revoked its token. Issue a new token after enabling. Replayed uploads can start new encodings. Repeat with acknowledgeRedetection: true to enable."
								: "This rule was disarmed by the data reset, which deleted its watched-object memory. Enabling it re-detects every object under the prefix as NEW and submits an encoding for each — that is billable. Repeat with acknowledgeRedetection: true if that is what you want.",
						);
					}
					// The acknowledgement consumes the stamp: the NEXT reset stamps
					// again, and an un-stamped rule enables without ceremony.
					data.disarmedByResetAt = null;
				}

				if (
					!rule.outputCredentialId &&
					patch.outputLocationPresetId === undefined &&
					!patch.presetId &&
					(patch.enabled || patch.outputPrefixTemplate !== undefined)
				) {
					const issues = [
						...watchTemplateIssues(rule.preset.body, {
							credentialProvider: rule.credential.provider,
						}),
						...watchSelfIntersectionIssues(rule.preset.body, {
							...rule,
							azureOutputAccounts: await watchAzureOutputAccounts(
								tx,
								rule.preset.body,
							),
							outputPrefixTemplate:
								patch.outputPrefixTemplate ?? rule.outputPrefixTemplate,
						}),
					];
					if (issues.length > 0) {
						return jsonError(422, "Preset cannot serve as a watch template", {
							issues,
						});
					}
				}
			}
			const { count } = await tx.watchRule.updateMany({
				// Keep the acknowledgement bound to the reset state checked above.
				where: {
					id,
					...(expectedResetStamp === undefined
						? {}
						: { disarmedByResetAt: expectedResetStamp }),
				},
				data,
			});
			if (count === 0) {
				if (
					expectedResetStamp !== undefined &&
					(await tx.watchRule.findUnique({
						where: { id },
						select: { id: true },
					}))
				) {
					return jsonError(
						409,
						"The watch rule changed. Reload before enabling it.",
					);
				}
				return jsonError(404, "Not found");
			}
			const changed =
				patch.presetId !== undefined ||
				patch.outputLocationPresetId !== undefined ||
				patch.extensions !== undefined ||
				patch.outputPrefixTemplate !== undefined ||
				patch.labels !== undefined;
			if (!changed && patch.enabled === false) {
				const disabled = await tx.watchRule.findUnique({ where: { id } });
				if (disabled?.awsManagedEventRouting)
					await syncWatchWindows(tx, actions, disabled);
			} else if (changed || patch.enabled) {
				await saveWatchChanges(tx, actions, [id], changed ? "edit" : "toggle");
			}
			return NextResponse.json({ id, ...patch });
		});
	} catch (err) {
		return routeError(err);
	}
}

/**
 * The deferred receipt constraint also checks the cascading deletes. Let it
 * make the decision at commit so an encoding or measurement starting during
 * DELETE cannot lose its source history. routeError maps conflicts to 409.
 */
export async function DELETE(_req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	try {
		const ctx = await getServerContext();
		const rule = await ctx.prisma.watchRule.findUnique({
			where: { id },
			select: { organizationId: true, id: true, awsManagedEventRouting: true },
		});
		const { count } = await ctx.prisma.watchRule.deleteMany({ where: { id } });
		if (count === 0) {
			return jsonError(404, "Not found");
		}
		if (rule?.awsManagedEventRouting)
			await completeWatchSync(ctx.prisma, [
				{ ...routeId(rule), operation: "deleteRoute" },
			]);
		return NextResponse.json({ id, deleted: true });
	} catch (err) {
		return routeError(err);
	}
}
