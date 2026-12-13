import {
	type AppPrismaClient,
	ENCODING_ATTEMPT_LEASE_MS,
	type Prisma,
} from "@bitovp/db";
import { roleManifestStopPendingWhere } from "../orchestrator/manifest-stop-recovery";
import type { WatchQueueState } from "./queue-state";

function expiredBefore(now: Date) {
	return new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS);
}

// A consumer can die immediately before or after entering RUNNING. The
// failure callback will correctly skip the fresh lease. Only the original
// delivery may be recovered here, never a continuation or a durable stop.
function interruptedJob(now: Date, includeRunning: boolean) {
	return {
		remoteStopRequestedAt: null,
		// Negating a JSON array_contains filter through Prisma also excludes
		// non-array logs. Empty legacy logs have no pending manifest stop.
		AND: [
			{
				OR: [
					{ NOT: roleManifestStopPendingWhere },
					{ stepLog: { equals: {} }, cancelRequested: false },
				],
			},
		],
		watchContinuationId: null,
		fileQcPublicationPhase: null,
		OR: [
			{
				status: "QUEUED",
				attemptClaimedAt: null,
				queueGeneration: { gt: 0 },
				watchHandoff: { in: ["RETRY", "QC_OVERRIDE"] },
			},
			{
				status: includeRunning ? { in: ["QUEUED", "RUNNING"] } : "QUEUED",
				attemptClaimedAt: { lt: expiredBefore(now) },
				queueGeneration: { gte: 0 },
				watchHandoff: null,
			},
		],
	} satisfies Prisma.EncodingJobWhereInput;
}

export function interruptedWatchHandoff(now: Date, includeRunning: boolean) {
	return {
		state: { in: ["ERROR", "SUBMITTED"] },
		encodingJob: { is: interruptedJob(now, includeRunning) },
	} satisfies Prisma.WatchedObjectWhereInput;
}

type CommittedAttempt = {
	id: string;
	watchRuleId: string;
	state: "ERROR" | "SUBMITTED";
	encodingJobId: string;
	updatedAt: Date;
};

// Select only the fields needed to fence this queue lookup. Re-use the
// same values in the receipt rotation and the final transaction.
export const handoffSnapshot = {
	status: true,
	cancelRequested: true,
	updatedAt: true,
	queueGeneration: true,
	watchHandoff: true,
	attemptClaimedAt: true,
	qcOverriddenAt: true,
} satisfies Prisma.EncodingJobSelect;
type HandoffSnapshot = Prisma.EncodingJobGetPayload<{
	select: typeof handoffSnapshot;
}>;

// Never auto-replay a manual authorization or an attempt already claimed.
// Missing and terminal attempts become actionable only after the grace
// period (and lease expiry for claims) under an exact compare-and-swap.
export async function recoverInterruptedHandoff(
	prisma: AppPrismaClient,
	receipt: CommittedAttempt,
	job: HandoffSnapshot,
	cutoff: Date,
	read: (id: string, generation: number) => Promise<WatchQueueState>,
): Promise<string | null> {
	const { queueGeneration, watchHandoff, updatedAt, attemptClaimedAt } = job;
	if (
		updatedAt > cutoff ||
		(job.status !== "QUEUED" && job.status !== "RUNNING")
	)
		return null;
	const running = job.status === "RUNNING";
	if (attemptClaimedAt) {
		if (
			watchHandoff !== null ||
			attemptClaimedAt >= expiredBefore(receipt.updatedAt)
		)
			return null;
	} else if (
		running ||
		queueGeneration <= 0 ||
		(watchHandoff !== "RETRY" && watchHandoff !== "QC_OVERRIDE")
	)
		return null;
	const state = await read(receipt.encodingJobId, queueGeneration);
	if (state !== "MISSING" && state !== "TERMINAL") return null;
	// The claim consumes watchHandoff. A remaining override stamp would
	// bypass the gate on Retry, so require fresh operator approval instead.
	// Once RUNNING, even an override can have contacted the provider.
	// Keep that authorization on record and use the ordinary ERROR cleanup.
	const override =
		!running &&
		(watchHandoff === "QC_OVERRIDE" ||
			(queueGeneration > 0 && !!attemptClaimedAt && !!job.qcOverriddenAt));
	const error = running
		? job.cancelRequested
			? "Watch Folder processing was interrupted during cancellation. Check the encoder and output before creating another job."
			: "Watch Folder processing was interrupted. Check the encoder and output before retrying. If a stop was requested, confirm it before creating another job."
		: override
			? "QC override delivery was interrupted. Inspect this job before authorizing another override."
			: "Watch Folder delivery was interrupted. Inspect this job before using Retry.";
	const linked = {
		id: receipt.id,
		watchRuleId: receipt.watchRuleId,
		state: receipt.state,
	};
	return prisma.$transaction(async (tx) => {
		const result = await tx.encodingJob.updateMany({
			where: {
				id: receipt.encodingJobId,
				...interruptedJob(receipt.updatedAt, running),
				...job,
				watchedObjects: { some: linked, every: linked },
			},
			data: {
				status: override ? "QC_FAILED" : "ERROR",
				error,
				attemptClaimedAt: null,
				watchHandoff: null,
				...(override ? { qcOverriddenAt: null } : {}),
			},
		});
		if (result.count !== 1) return null;
		const affected = await tx.watchedObject.updateMany({
			where: receipt,
			data: { state: "ERROR", error },
		});
		if (affected.count !== 1)
			throw new Error("Watch Folder recovery lost the original receipt");
		return error;
	});
}
