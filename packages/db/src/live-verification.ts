import { isDeepStrictEqual } from "node:util";
import {
	type LiveExecution,
	type LiveVerificationOperation,
	type LiveVerificationRequest,
	type LiveVerificationTarget,
	liveVerificationOperationSchema,
	liveVerificationTargetSchema,
} from "@bitovp/core";
import type { AppPrismaClient, AppTransactionClient } from "./client";

export class LiveVerificationConflict extends Error {
	constructor() {
		super("Unknown or changed Live verification target or request");
	}
}
function check(ok: unknown): asserts ok {
	if (!ok) throw new LiveVerificationConflict();
}

const steps = ["LIVE_BOUND", "LIVE_PREPARED", "LIVE_ACCEPTED"];
type Step = { eventType: string; details: unknown };
type State = Pick<LiveExecution, "target" | "feed" | "record">;

/** The per-scenario EV-01 intent UUID is the verification ID. Each operation
 * has exactly one slot. Never treat malformed or duplicate entries as absent. */
export function readExecutionEvents(events: readonly Step[]): State {
	const result: State = {};
	const ids = new Set<string>();
	for (const event of events) {
		if (event.eventType === "LIVE_BOUND") {
			const target = liveVerificationTargetSchema.safeParse(event.details);
			check(target.success && !result.target);
			result.target = target.data;
		} else if (event.eventType === "LIVE_PREPARED") {
			const parsed = liveVerificationOperationSchema.safeParse(event.details);
			check(result.target && parsed.success);
			const op = parsed.data;
			check(!ids.has(op.requestId) && !result[op.operation]);
			ids.add(op.requestId);
			result[op.operation] = op;
		} else if (event.eventType === "LIVE_ACCEPTED") {
			const accepted = event.details as
				| (LiveVerificationOperation & { issuedId: string })
				| null;
			check(
				accepted &&
					typeof accepted.issuedId === "string" &&
					accepted.issuedId.trim(),
			);
			const { issuedId, ...request } = accepted;
			check(isDeepStrictEqual(result[request.operation], request));
			result[request.operation] = { ...request, issuedId };
		}
	}
	return result;
}

const projection = {
	id: true,
	organizationId: true,
	scenario: true,
	verificationRunId: true,
	verificationKey: true,
	requestSha256: true,
	localId: true,
	providerId: true,
	state: true,
	eventSeq: true,
	kind: true,
	recoveryOwner: true,
	events: {
		where: { eventType: { in: steps } },
		select: { eventType: true, details: true },
		orderBy: { sequence: "asc" as const },
	},
} as const;

async function read(
	tx: AppTransactionClient,
	where: { id: string } | { verificationKey: string },
) {
	const row = await tx.verificationResourceIntent.findUnique({
		where,
		select: projection,
	});
	check(row?.kind === "LIVE_CHANNEL");
	const execution: LiveExecution = {
		verificationId: row.id,
		organizationId: row.organizationId,
		scenario: row.scenario,
		...readExecutionEvents(row.events),
	};
	return { row, execution };
}

export function liveJournal(prisma: AppPrismaClient, verificationKey: string) {
	const load = async () => (await read(prisma, { verificationKey })).execution;
	const write = async (
		target: LiveVerificationTarget,
		request?: LiveVerificationOperation,
	) => {
		const { verificationId } = await load();
		return prisma.$transaction(async (tx) => {
			const locked = await lock(tx, verificationId, target, request?.operation);
			const { execution } = locked;
			if (request) check(isDeepStrictEqual(execution.target, target));
			const event = request
				? { eventType: "LIVE_PREPARED", details: request }
				: { eventType: "LIVE_BOUND", details: target };
			await append(tx, locked, event);
		});
	};
	return {
		load,
		bind: (target: LiveVerificationTarget) => write(target),
		prepare: (
			target: LiveVerificationTarget,
			request: LiveVerificationOperation,
		) => write(target, request),
	};
}
export type LiveJournal = ReturnType<typeof liveJournal>;

// Share EV-01's parent -> child lock order with run sealing and recovery.
// The lock serializes request IDs across BOTH operations, including simultaneous
// retries, and is held through the product insert/claim and receipt append.
async function lock(
	tx: AppTransactionClient,
	id: string,
	target: LiveVerificationTarget,
	operation?: LiveVerificationOperation["operation"],
) {
	const parent = await tx.$queryRaw<{ id: string }[]>`
 SELECT r."id" FROM "VerificationRun" r JOIN "VerificationResourceIntent" i
 ON i."verificationRunId"=r."id" AND i."organizationId"=r."organizationId"
 WHERE i."id"=${id}::uuid AND r."status"='RUNNING'
 AND r."recoveryOwner" IS NULL AND r."recoveryLeaseUntil" IS NULL
 FOR UPDATE OF r`;
	check(parent.length === 1);
	await tx.$queryRaw`SELECT "id" FROM "VerificationResourceIntent" WHERE "id"=${id}::uuid FOR UPDATE`;
	const state = await read(tx, { id });
	const { row } = state;
	check(
		row.state === "CONFIRMED" &&
			row.recoveryOwner === null &&
			row.localId === target.channelId &&
			row.providerId === target.encodingId,
	);
	// Recheck after all remote source validation, not against a preflight read.
	const channels = await tx.$queryRaw<{ id: string }[]>`
 SELECT "id" FROM "LiveChannel" WHERE "id"=${target.channelId}::uuid
 AND "organizationId"=${row.organizationId}::uuid AND "verificationKey"=${row.verificationKey}
 AND "verificationRequestSha256"=${row.requestSha256} AND "bitmovinEncodingId"=${target.encodingId} FOR UPDATE`;
	check(channels.length === 1);
	await tx.$queryRaw`SELECT id FROM "LiveChannelRun" WHERE "liveChannelId"=${target.channelId}::uuid ORDER BY seq DESC LIMIT 1 FOR UPDATE`;
	const current = await tx.liveChannel.findUnique({
		where: { id: target.channelId },
		select: {
			status: true,
			liveEffectFenceVersion: true,
			liveToVod: true,
			runs: {
				orderBy: { seq: "desc" },
				take: 1,
				select: { id: true, seq: true, status: true, bitmovinEncodingId: true },
			},
		},
	});
	const run = current?.runs[0];
	check(
		current &&
			run?.id === target.runId &&
			run.seq === 1 &&
			run.bitmovinEncodingId === target.encodingId,
	);
	// Stopping increments the generation. Recording binds to the same stopped
	// run and provider; reusing its pre-stop generation would reject every roll.
	if (operation === "record")
		check(
			current.status === "STOPPED" &&
				run.status === "STOPPED" &&
				(current.liveToVod == null || state.execution.record?.issuedId),
		);
	else {
		check(current.liveEffectFenceVersion === target.generation);
		if (operation === "feed")
			check(current.status === "RUNNING" && run.status === "RUNNING");
	}
	return state;
}

async function append(
	tx: AppTransactionClient,
	{ row }: Awaited<ReturnType<typeof read>>,
	event: {
		eventType: string;
		details: LiveVerificationTarget | LiveVerificationOperation;
	},
) {
	readExecutionEvents([...row.events, event]);
	const won = await tx.verificationResourceIntent.updateMany({
		where: { id: row.id, eventSeq: row.eventSeq },
		data: { eventSeq: { increment: 1 } },
	});
	check(won.count === 1);
	await tx.verificationResourceIntentEvent.create({
		data: {
			verificationResourceIntentId: row.id,
			sequence: row.eventSeq + 1,
			eventType: event.eventType,
			details: event.details,
		},
	});
}

function match(execution: LiveExecution, request: LiveVerificationRequest) {
	const entry = execution[request.request.operation];
	check(entry && isDeepStrictEqual(execution.target, request.target));
	const { issuedId, ...prepared } = entry;
	check(isDeepStrictEqual(prepared, request.request));
	return issuedId;
}

/** A read never issues work. Recovery can read an old attempt after a new
 * airing has started, but the submitted expected target must still match. */
export async function liveVerificationReceipt(
	tx: AppTransactionClient,
	request: LiveVerificationRequest,
) {
	const { execution } = await read(tx, { id: request.verificationId });
	return match(execution, request);
}

export async function acceptLiveVerification<T>(
	prisma: AppPrismaClient,
	request: LiveVerificationRequest,
	issuedId: string,
	issue: (tx: AppTransactionClient) => Promise<T>,
) {
	return prisma.$transaction(async (tx) => {
		const locked = await lock(
			tx,
			request.verificationId,
			request.target,
			request.request.operation,
		);
		const existing = match(locked.execution, request);
		if (existing) return { replayed: true as const, issuedId: existing };
		const value = await issue(tx);
		const receipt = { ...request.request, issuedId };
		await append(tx, locked, { eventType: "LIVE_ACCEPTED", details: receipt });
		return { replayed: false as const, issuedId, value };
	});
}
