import type { AppPrismaClient, Prisma } from "@bitovp/db";
import type { WatchQueueState } from "./queue-state";

export const manualWatchHandoff = {
	state: { in: ["ERROR", "SUBMITTED"] },
	encodingJob: {
		is: {
			status: "QUEUED",
			attemptClaimedAt: null,
			queueGeneration: { gt: 0 },
			watchHandoff: { in: ["RETRY", "QC_OVERRIDE"] },
		},
	},
} satisfies Prisma.WatchedObjectWhereInput;

type CommittedAttempt = {
	id: string;
	watchRuleId: string;
	state: "ERROR" | "SUBMITTED";
	encodingJobId: string;
	updatedAt: Date;
};

type HandoffSnapshot = {
	updatedAt: Date;
	queueGeneration: number;
	watchHandoff: string | null;
};

// A retry or QC override carries a separate operator authorization. Never
// recreate that queue delivery from the periodic sweep. A missing or terminal
// attempt becomes actionable only after a grace period and an exact CAS.
export async function recoverManualHandoff(
	prisma: AppPrismaClient,
	receipt: CommittedAttempt,
	job: HandoffSnapshot,
	cutoff: Date,
	read: (id: string, generation: number) => Promise<WatchQueueState>,
): Promise<string | null> {
	const { queueGeneration, watchHandoff, updatedAt } = job;
	if (
		queueGeneration <= 0 ||
		(watchHandoff !== "RETRY" && watchHandoff !== "QC_OVERRIDE") ||
		updatedAt > cutoff
	)
		return null;
	const state = await read(receipt.encodingJobId, queueGeneration);
	if (state !== "MISSING" && state !== "TERMINAL") return null;
	const override = watchHandoff === "QC_OVERRIDE";
	const error = override
		? "QC override delivery was interrupted. Inspect this job before authorizing another override."
		: "Watch Folder retry delivery was interrupted. Inspect this job before using Retry again.";
	const linked = {
		id: receipt.id,
		watchRuleId: receipt.watchRuleId,
		state: receipt.state,
	};
	return prisma.$transaction(async (tx) => {
		const result = await tx.encodingJob.updateMany({
			where: {
				id: receipt.encodingJobId,
				status: "QUEUED",
				attemptClaimedAt: null,
				queueGeneration,
				watchHandoff,
				updatedAt,
				watchedObjects: { some: linked, every: linked },
			},
			data: {
				status: override ? "QC_FAILED" : "ERROR",
				error,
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
