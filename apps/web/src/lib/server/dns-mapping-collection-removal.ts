import "server-only";
import { classifyProviderStatusWord } from "@bitovp/core";
import type { AppTransactionClient } from "@bitovp/db";
import { NextResponse } from "next/server";
import { LIST_LIMIT_MAX } from "@/lib/infrastructure/schemas";
import { writeAuditLog } from "./audit";
import {
	acknowledgedCollectionIds,
	sameConfirmedResourceIds,
} from "./confirmed-resource-ids";
import type { ServerContext } from "./context";
import {
	completeDnsMappingIds,
	type DnsMappingProvider,
} from "./dns-mapping-provider";
import {
	canWriteDnsMappings,
	dnsMappingWriteBudget,
	normalizeDnsMappingAccess,
	withDnsMappingWrite,
} from "./dns-mapping-write";
import {
	originalAccess,
	recordedScopeMatches,
} from "./encoding-resources/route";
import {
	parseResourceLog,
	selectResource,
} from "./encoding-resources/selection";
import { jsonError } from "./http";

async function ownedTarget(
	db: Pick<AppTransactionClient, "liveChannelRun">,
	encodingId: string,
) {
	const run = await db.liveChannelRun.findUnique({
		where: { bitmovinEncodingId: encodingId },
		select: {
			id: true,
			liveChannelId: true,
			status: true,
			stepLog: true,
			liveChannel: {
				select: {
					origin: true,
					status: true,
					createdAt: true,
					plan: true,
					bitmovinAccountId: true,
					bitmovinEncodingId: true,
				},
			},
		},
	});
	if (run?.liveChannel.origin !== "MANAGED") return null;
	const log = parseResourceLog(run.stepLog);
	const steps = log?.ids.get(encodingId);
	const step = steps?.length === 1 ? steps[0] : undefined;
	const selected = log && step ? selectResource(log, step.step) : null;
	if (
		selected?.entry.kind !== "CREATE_ENCODING" ||
		!selected.entry.resourceAccount
	)
		return null;
	return { run, selected, channel: run.liveChannel };
}

type OwnedTarget = NonNullable<Awaited<ReturnType<typeof ownedTarget>>>;

function stableRunState(target: OwnedTarget, encodingId: string) {
	const currentEncoding = target.channel.bitmovinEncodingId === encodingId;
	if (
		target.run.status === "RUNNING" &&
		currentEncoding &&
		target.channel.status === "RUNNING"
	)
		return "RUNNING";
	if (
		target.run.status === "STOPPED" &&
		(!currentEncoding || target.channel.status === "STOPPED")
	)
		return "STOPPED";
}

const changingLiveState = () =>
	jsonError(
		409,
		"The Live encoding is changing state. Refresh before removing its DNS mappings.",
	);

const unverifiableCollection = () =>
	jsonError(
		502,
		"Could not verify the Live encoding and its DNS mapping collection.",
	);

async function readIds(provider: DnsMappingProvider, encodingId: string) {
	const { api } = provider;
	await api.encoding.live.encodings.dnsMappings.list(encodingId, {
		offset: 0,
		limit: LIST_LIMIT_MAX,
	});
	const ids = completeDnsMappingIds(provider.raw(), encodingId);
	if (!ids) throw new Error("The DNS mapping collection is incomplete.");
	return ids;
}

export async function dnsMappingCollectionEligibility(
	ctx: ServerContext,
	bitmovinAccountId: string,
	encodingId: string,
) {
	if (!canWriteDnsMappings(ctx))
		return jsonError(403, "Operator access required.");
	const target = await ownedTarget(ctx.prisma, encodingId);
	const eligibleTarget =
		target &&
		target.selected.entry.resourceAccount?.id === bitmovinAccountId &&
		stableRunState(target, encodingId);
	const access =
		eligibleTarget &&
		(await originalAccess(ctx, target.channel, target.selected));
	const eligible = !!(access && normalizeDnsMappingAccess(access));
	return NextResponse.json(
		{ eligible },
		{ headers: { "Cache-Control": "private, no-store" } },
	);
}

type Command = {
	bitmovinAccountId: string;
	encodingId: string;
	confirmEncodingId: string;
	confirmMappingIds: string[];
};

export async function deleteDnsMappingCollection(
	req: Request,
	ctx: ServerContext,
	command: Command,
) {
	const {
		bitmovinAccountId,
		encodingId,
		confirmEncodingId,
		confirmMappingIds,
	} = command;
	const budget = dnsMappingWriteBudget(req);
	if (encodingId !== confirmEncodingId)
		return jsonError(409, "Confirm the exact Live encoding ID.");
	const target = await ownedTarget(ctx.prisma, encodingId);
	if (!target) return jsonError(404, "Managed Live encoding not found.");
	if (target.selected.entry.resourceAccount?.id !== bitmovinAccountId)
		return jsonError(409, "The original provider account does not match.");
	if (!stableRunState(target, encodingId)) return changingLiveState();
	const recorded = await originalAccess(ctx, target.channel, target.selected);
	const access = recorded && normalizeDnsMappingAccess(recorded);
	if (!access) return jsonError(409, "The original provider account changed.");
	const path = `/encoding/live/encodings/${encodingId}/dns-mappings`;
	const startedAt = Date.now();
	const response = await withDnsMappingWrite(
		ctx,
		req,
		encodingId,
		budget,
		access,
		async (_tx, _deferAudit, provider) => {
			const { api } = provider;
			try {
				// This operates on the current provider collection. A provider-side
				// change after the read can affect which mappings it removes.
				await api.encoding.live.encodings.dnsMappings.deleteAll(encodingId);
				if (
					provider.status() !== 200 ||
					!acknowledgedCollectionIds(provider.raw(), confirmMappingIds) ||
					(await readIds(provider, encodingId)).length !== 0
				)
					throw new Error(
						"The DNS mapping collection removal could not be confirmed.",
					);
				provider.settle();
				return NextResponse.json({ ids: confirmMappingIds, unresolvedIds: [] });
			} catch {
				if (provider.refused())
					return jsonError(
						502,
						"The provider refused to remove the DNS mappings.",
					);
				return unverifiableCollection();
			}
		},
		{
			async preflight(tx, provider) {
				// Use the same channel/run lock order as Live Start and Stop.
				await tx.$queryRaw`SELECT id FROM "LiveChannel" WHERE id=${target.run.liveChannelId}::uuid FOR UPDATE`;
				await tx.$queryRaw`SELECT id FROM "LiveChannelRun" WHERE id=${target.run.id}::uuid AND "liveChannelId"=${target.run.liveChannelId}::uuid FOR UPDATE`;
				const current = await ownedTarget(tx, encodingId);
				if (
					!current ||
					current.run.id !== target.run.id ||
					current.run.liveChannelId !== target.run.liveChannelId ||
					!recordedScopeMatches(current.channel, current.selected, access)
				)
					return jsonError(
						409,
						"The Live encoding or provider account changed.",
					);
				const state = stableRunState(current, encodingId);
				if (!state) return changingLiveState();
				try {
					const { api } = provider;
					const { status } = await api.encoding.encodings.status(encodingId);
					if (
						state === "RUNNING"
							? status !== "RUNNING"
							: status !== "CREATED" &&
								classifyProviderStatusWord(status) !== "TERMINAL"
					)
						return jsonError(
							409,
							"The Bitmovin encoder state does not match the selected Live run.",
						);
					if (
						!sameConfirmedResourceIds(
							await readIds(provider, encodingId),
							confirmMappingIds,
						)
					)
						return jsonError(
							409,
							"The DNS mappings changed. Refresh the list before removing them.",
						);
				} catch {
					return unverifiableCollection();
				}
			},
		},
	);
	if (budget.dispatched())
		await writeAuditLog(
			ctx,
			{
				method: "DELETE",
				path,
				bitmovinAccountId,
				statusCode: response.status,
				durationMs: Date.now() - startedAt,
				request: { mode: "collection", encodingId, confirmMappingIds },
				response: { confirmed: response.ok },
			},
			req,
		);
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}
