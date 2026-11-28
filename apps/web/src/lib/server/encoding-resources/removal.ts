import "server-only";
import { randomUUID } from "node:crypto";
import type { AppTransactionClient } from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { writeAuditLog } from "../audit";
import { sameConfirmedResourceIds } from "../confirmed-resource-ids";
import { getServerContext, type ServerContext } from "../context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "../http";
import { removalAllowed } from "./retirement";
import {
	mayRemove,
	originalAccess,
	type ResourceOwner,
	recordedScopeMatches,
	resourceSdk,
	resourceSource,
} from "./route";
import { object, parseResourceLog, selectResource } from "./selection";
import {
	filterIdsHash,
	readEntireStreamFilterIds,
	recordedStreamFilters,
	streamFilterChange,
	streamFilterRemovalSchema,
	streamFilterTargets,
	verifyStreamFilterCollection,
} from "./stream-filter-removal";

const commandSchema = z.strictObject({
	step: z.string().min(1).max(512),
	attempt: z.number().int().nonnegative(),
	confirmResourceId: z.string().min(1).max(512),
	retry: z.boolean().optional(),
	filters: streamFilterRemovalSchema.optional(),
});
type Command = z.infer<typeof commandSchema>;
type Access = NonNullable<Awaited<ReturnType<typeof originalAccess>>>;
type Action = "remove" | "verify";
const sendingLeaseMs = 60_000;
function settled(
	state: "REMOVED" | "REFUSED" | "CHANGED",
	disposition: "recorded" | "changed" | "not-sent" | "refused",
) {
	return { done: true as const, state, disposition };
}
class Refusal extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}
async function lookup(
	ctx: ServerContext,
	owner: ResourceOwner,
	cmd: Command,
	db = ctx.prisma as Pick<
		AppTransactionClient,
		"encodingJob" | "liveChannelRun"
	>,
) {
	const source = await resourceSource(ctx, owner, db);
	if (!source) throw new Refusal(404, "Execution not found.");
	const history = parseResourceLog(source.stepLog);
	const selected = history && selectResource(history, cmd.step);
	if (!selected) throw new Refusal(404, "Recorded resource not found.");
	const change =
		cmd.filters && history && "jobId" in owner
			? (() => {
					const proof = recordedStreamFilters(history, selected);
					if (
						!proof ||
						streamFilterTargets(cmd.filters).some(
							(id) => !proof.ids.includes(id),
						)
					)
						throw new Refusal(
							409,
							"The filter attachments cannot be verified from this execution.",
						);
					selected.parentScopes.push(...proof.scopes);
					return streamFilterChange(cmd.filters, selected.address);
				})()
			: undefined;
	if (cmd.filters && !change)
		throw new Refusal(409, "Filter removal requires a VOD stream.");
	const remove = selected.family.remove;
	if (!remove && !change) throw new Refusal(409, "This resource is read-only.");
	if (
		selected.address.id !== cmd.confirmResourceId ||
		selected.summary.attempt !== cmd.attempt
	)
		throw new Refusal(
			409,
			"The selected resource changed. Refresh the execution.",
		);
	if (history?.ids.get(selected.address.id)?.length !== 1)
		throw new Refusal(409, "The resource has multiple recorded owners.");
	return { source, selected, remove, change };
}
async function reserve(
	ctx: ServerContext,
	owner: ResourceOwner,
	cmd: Command,
	access: Access,
	action: Action,
) {
	return ctx.prisma.$transaction(async (tx) => {
		const [account] = await tx.$queryRaw<
			{ id: string }[]
		>`SELECT id FROM "BitmovinAccount" WHERE id=${access.id}::uuid AND "resourceScopeVersion"=${access.resourceScopeVersion}::uuid FOR SHARE`;
		if (!account)
			throw new Refusal(409, "The original provider account changed.");
		const job = "jobId" in owner;
		const sourceKind = job ? "VOD" : "LIVE";
		const sourceId = job ? owner.jobId : owner.runId;
		if (job) {
			await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id=${sourceId}::uuid FOR UPDATE`;
		} else {
			await tx.$queryRaw`SELECT id FROM "LiveChannel" WHERE id=${owner.channelId}::uuid FOR UPDATE`;
			await tx.$queryRaw`SELECT id FROM "LiveChannelRun" WHERE id=${sourceId}::uuid AND "liveChannelId"=${owner.channelId}::uuid FOR UPDATE`;
		}
		const { source, selected, remove, change } = await lookup(
			ctx,
			owner,
			cmd,
			tx,
		);
		if (!recordedScopeMatches(source, selected, access))
			throw new Refusal(409, "The recorded provider account changed.");
		const providerId = selected.address.id;
		const sourceKey = {
			sourceKind,
			sourceId,
			attempt: cmd.attempt,
			providerId,
		};
		const collection =
			cmd.filters?.mode === "collection" ? cmd.filters : undefined;
		const collectionPrefix = `${cmd.step}:filters:collection:`;
		const pendingCollection =
			collection && action === "verify" && !collection.operationId
				? await tx.encodingResourceRemoval.findFirst({
						where: {
							...sourceKey,
							step: { startsWith: collectionPrefix },
							state: { in: ["SENDING", "UNKNOWN"] },
						},
					})
				: null;
		const key = {
			...sourceKey,
			step:
				pendingCollection?.step ??
				(change ? `${cmd.step}:filters:${change.receiptSuffix}` : cmd.step),
		};
		const prior =
			pendingCollection ??
			(await tx.encodingResourceRemoval.findFirst({ where: key }));
		if (
			prior &&
			(prior.accountId !== access.id ||
				prior.scopeVersion !== access.resourceScopeVersion)
		)
			throw new Refusal(
				409,
				"The removal belongs to another provider account scope.",
			);
		if (
			collection &&
			prior &&
			collection.filterIds &&
			!sameConfirmedResourceIds(prior.collectionFilterIds, collection.filterIds)
		)
			throw new Refusal(
				409,
				"This confirmation already belongs to a different filter collection.",
			);
		if (prior?.state === "REMOVED")
			return collection && prior.collectionChanged
				? settled("CHANGED", "changed")
				: settled("REMOVED", "recorded");
		if (collection && prior && action === "remove") {
			if (prior.state === "REFUSED") return settled("REFUSED", "refused");
			throw new Refusal(
				409,
				"Check the previous removal before confirming the collection again.",
			);
		}
		if (
			job &&
			(change ||
				selected.entry.kind === "CREATE_STREAM" ||
				selected.entry.kind === "CREATE_ENCODING")
		) {
			const encodingId = change
				? selected.address.parent("encodingId")
				: undefined;
			const other = await tx.encodingResourceRemoval.findFirst({
				where: {
					pendingJobId: sourceId,
					NOT: key,
					...(encodingId
						? { providerId: { in: [providerId, encodingId] } }
						: selected.entry.kind === "CREATE_STREAM"
							? { providerId, step: { startsWith: `${cmd.step}:filters:` } }
							: { step: { contains: ":filters:" } }),
				},
				select: { id: true },
			});
			if (other) throw new Refusal(409, "A related removal is still pending.");
		}
		if (action === "verify" && (!prior || prior.state === "REFUSED"))
			throw new Refusal(409, "There is no pending removal to verify.");
		if (
			prior?.state === "SENDING" &&
			Date.now() - prior.updatedAt.getTime() < sendingLeaseMs
		)
			throw new Refusal(409, "The removal is still in progress.");
		if (
			collection &&
			prior?.state === "SENDING" &&
			prior.collectionFilterIds.length > 0 &&
			!prior.collectionDispatchUntil
		) {
			// Release only if the expired claimant never acquired permission to send.
			const release = await tx.encodingResourceRemoval.updateMany({
				where: {
					id: prior.id,
					token: prior.token,
					state: "SENDING",
					collectionDispatchUntil: null,
				},
				data: { state: "REFUSED", pendingJobId: null, pendingRunId: null },
			});
			if (release.count !== 1)
				throw new Refusal(
					409,
					"The recorded removal changed. Reload the execution.",
				);
			return settled("REFUSED", "not-sent");
		}
		if (
			collection &&
			prior?.collectionDispatchUntil &&
			Date.now() < prior.collectionDispatchUntil.getTime()
		)
			throw new Refusal(409, "The removal is still in progress.");
		if (action === "remove" && prior && !cmd.retry)
			throw new Refusal(409, "Check the previous removal before retrying.");
		if (action === "remove") {
			if (source.retainedOutputIds.has(providerId))
				throw new Refusal(
					409,
					"This output is retained for Live-to-VOD publication.",
				);
			if (!removalAllowed(owner, source.removable))
				throw new Refusal(
					409,
					"channelId" in owner
						? "Resource removal is unavailable for Live runs."
						: "Finish the VOD job before removing a resource.",
				);
			const [check] = await tx.$queryRaw<
				{ exclusive: boolean }[]
			>`SELECT bitovp_resource_exclusive(${sourceKind}::text,${sourceId}::uuid,${cmd.step}::text,${cmd.attempt}::integer,${providerId}::text,${access.id}::uuid) AS exclusive`;
			if (!check?.exclusive)
				throw new Refusal(
					409,
					"The service cannot verify exclusive ownership of this resource.",
				);
		}
		const token = randomUUID();
		const pending = {
			pendingJobId: job ? sourceId : null,
			pendingRunId: job ? null : sourceId,
		};
		const state = { state: "SENDING", token, ...pending };
		const claim = prior
			? await tx.encodingResourceRemoval.update({
					where: { id: prior.id, token: prior.token },
					data: state,
					select: { id: true, updatedAt: true },
				})
			: await tx.encodingResourceRemoval.create({
					data: {
						...key,
						...state,
						channelId: job ? null : owner.channelId,
						accountId: access.id,
						scopeVersion: access.resourceScopeVersion,
						...(collection?.filterIds && {
							collectionFilterIds: collection.filterIds,
						}),
					},
					select: { id: true, updatedAt: true },
				});
		const previousCollectionKey =
			collection && prior?.step.startsWith(collectionPrefix)
				? prior.step.slice(collectionPrefix.length)
				: "";
		return {
			done: false as const,
			id: claim.id,
			claimedAt: claim.updatedAt,
			leaseExpiresAt: claim.updatedAt.getTime() + sendingLeaseMs,
			token,
			selected,
			remove,
			change,
			collectionAcknowledged: prior?.collectionAcknowledged === true,
			collectionFilterIds:
				prior?.collectionFilterIds ?? collection?.filterIds ?? [],
			// Before the UUID confirmation key, only a membership hash was recorded.
			legacyFilterIdsHash: /^[a-f0-9]{64}$/.test(previousCollectionKey)
				? previousCollectionKey
				: undefined,
			uncertain: prior?.state === "UNKNOWN" || prior?.state === "SENDING",
		};
	});
}

export async function removeResource(
	req: Request,
	owner: ResourceOwner,
	action: Action,
) {
	for (const id of Object.values(owner)) {
		const invalid = invalidIdResponse(id);
		if (invalid) return invalid;
	}
	const parsed = commandSchema.safeParse(await readJson(req));
	if (!parsed.success) return validationError(parsed.error);
	const filters = parsed.data.filters;
	if (
		action === "remove" &&
		filters?.mode === "collection" &&
		(!filters.filterIds || !filters.operationId)
	)
		return jsonError(400, "Confirm the filter collection before removing it.");
	try {
		const ctx = await getServerContext();
		if (!mayRemove(ctx)) return jsonError(403, "Operator access required.");
		const cmd = parsed.data;
		const { source, selected } = await lookup(ctx, owner, cmd);
		const access = await originalAccess(ctx, source, selected);
		if (!access)
			return jsonError(
				409,
				"The resource's original provider account cannot be verified.",
			);
		const claim = await reserve(ctx, owner, cmd, access, action);
		if (claim.done)
			return NextResponse.json(
				{ state: claim.state, disposition: claim.disposition },
				{
					status: claim.disposition === "refused" ? 409 : 200,
					headers: { "Cache-Control": "private, no-store" },
				},
			);
		const { family, address } = claim.selected;
		const collection = claim.change?.collection === true;
		let sent = false;
		let directCollectionRefusal = false;
		const remaining = claim.leaseExpiresAt - Date.now();
		const signal = AbortSignal.timeout(
			collection ? Math.max(0, Math.min(15_000, remaining)) : 15_000,
		);
		const api = resourceSdk(access, signal, address.id, {
			fixedDetailPath: family.fixedDetailPath?.(address),
			streamFilterPath: claim.change?.path,
			completeStreamFilters: collection,
			encodingAbsenceCheckId:
				collection && action === "verify"
					? address.parent("encodingId")
					: undefined,
			streamFilterDelete:
				collection && action === "remove"
					? {
							ids: claim.collectionFilterIds,
							leaseExpiresAt: claim.leaseExpiresAt,
							authorize: async () => {
								if (Date.now() >= claim.leaseExpiresAt)
									throw new Refusal(
										409,
										"The filter collection claim expired.",
									);
								const deadline = new Date(claim.leaseExpiresAt);
								const marked = await ctx.prisma.$executeRaw`
							UPDATE "EncodingResourceRemoval"
							SET "collectionDispatchUntil" = ${deadline}
							WHERE id=${claim.id}::uuid AND token=${claim.token}::uuid AND state='SENDING'
								AND "collectionDispatchUntil" IS NULL AND "updatedAt"=${claim.claimedAt}
								AND (clock_timestamp() AT TIME ZONE 'UTC') < ${deadline}
						`;
								if (marked !== 1)
									throw new Refusal(
										409,
										"The filter collection claim changed.",
									);
							},
							markSent: () => {
								sent = true;
							},
							markRefused: () => {
								directCollectionRefusal = true;
							},
						}
					: undefined,
			discriminator: family.expectedDiscriminator,
		});
		let state: "REFUSED" | "UNKNOWN" | "REMOVED" = "UNKNOWN";
		let disposition:
			| "removed"
			| "absent"
			| "empty"
			| "present"
			| "unknown"
			| "refused"
			| "changed" = "unknown";
		try {
			if (!claim.change) await family.detail(api, address);
			const verifyingCollection = collection && action === "verify";
			const verified = verifyingCollection
				? await verifyStreamFilterCollection(api, address)
				: undefined;
			const inspection = verifyingCollection
				? { present: verified ?? [], complete: true }
				: await claim.change?.inspect(
						api,
						action === "remove" && (collection || !claim.uncertain),
					);
			if (inspection?.complete && inspection.present.length === 0) {
				if (
					verifyingCollection &&
					verified !== null &&
					!claim.collectionAcknowledged
				) {
					disposition = "empty";
				} else {
					state = "REMOVED";
					disposition = "absent";
				}
			} else if (action === "verify") {
				if (
					collection &&
					inspection &&
					(claim.collectionFilterIds.length > 0
						? !sameConfirmedResourceIds(
								inspection.present,
								claim.collectionFilterIds,
							)
						: claim.legacyFilterIdsHash &&
							filterIdsHash(inspection.present) !== claim.legacyFilterIdsHash)
				) {
					// A list change alone cannot settle an in-flight provider effect.
					if (claim.collectionAcknowledged) state = "REMOVED";
					disposition = "changed";
				} else if (!inspection || inspection.present.length > 0)
					disposition = "present";
			} else {
				if (!collection) sent = true;
				if (claim.change && inspection)
					await claim.change.remove(api, inspection);
				else if (claim.remove) await claim.remove(api, address);
				if (collection) {
					const acknowledged =
						await ctx.prisma.encodingResourceRemoval.updateMany({
							where: { id: claim.id, token: claim.token, state: "SENDING" },
							data: { collectionAcknowledged: true },
						});
					if (acknowledged.count !== 1)
						throw new Error("The filter collection receipt changed.");
					if ((await readEntireStreamFilterIds(api, address)).length !== 0)
						throw new Error("The filter collection is still present.");
				}
				state = "REMOVED";
				disposition = "removed";
			}
		} catch (err) {
			const e = object(err);
			if (!claim.change && e?.httpStatusCode === 404 && e.errorCode === 1001) {
				state = "REMOVED";
				disposition = "absent";
			} else if (
				!claim.uncertain &&
				action === "remove" &&
				(!sent ||
					(collection
						? directCollectionRefusal
						: [400, 401, 403, 409, 422].includes(Number(e?.httpStatusCode))))
			) {
				state = "REFUSED";
				disposition = "refused";
			}
		}
		const resolved = state !== "UNKNOWN";
		const { count } = await ctx.prisma.encodingResourceRemoval.updateMany({
			where: { id: claim.id, token: claim.token, state: "SENDING" },
			data: {
				state,
				...(collection && { collectionChanged: disposition === "changed" }),
				...(collection &&
					action === "remove" &&
					!sent && { collectionDispatchUntil: null }),
				...(resolved ? { pendingJobId: null, pendingRunId: null } : {}),
			},
		});
		if (count !== 1)
			return jsonError(
				409,
				"The recorded removal changed. Reload the execution.",
			);
		const status =
			state === "REMOVED" ||
			disposition === "present" ||
			disposition === "empty" ||
			disposition === "changed"
				? 200
				: state === "REFUSED"
					? 409
					: 502;
		const result = {
			state:
				state === "REMOVED" && disposition === "changed" ? "CHANGED" : state,
			disposition,
		};
		await writeAuditLog(
			ctx,
			{
				method: req.method,
				path: new URL(req.url).pathname,
				bitmovinAccountId: access.id,
				request: {
					step: cmd.step,
					attempt: cmd.attempt,
					resourceId: address.id,
					...(cmd.filters && { filters: cmd.filters }),
				},
				response: result,
				statusCode: status,
			},
			req,
		);
		return NextResponse.json(
			{
				...result,
				...(status >= 400
					? {
							error:
								state === "REFUSED"
									? "The provider refused the removal."
									: "Removal could not be confirmed. Check provider state before retrying.",
						}
					: {}),
			},
			{ status, headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (e) {
		if (e instanceof Refusal) return jsonError(e.status, e.message);
		return routeError(e);
	}
}
