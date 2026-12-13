import { type AppPrismaClient, ENCODING_ATTEMPT_LEASE_MS } from "@bitovp/db";
import { qcContinuationJobId } from "../orchestrator/delivery-identity";
import { failStaleWatchContinuation } from "../orchestrator/failed-continuation";
import { roleManifestStopPendingWhere } from "../orchestrator/manifest-stop-recovery";
import type { RecoveryLookup } from "../tenant/queue";

const PAGE_SIZE = 100;

/** A failed event may arrive before the lease expires or be lost altogether.
 * A parked parent is safe to wake. Once its continuation took RUNNING we
 * must prove the exact queue attempt has ended and leave recovery to Retry. */
export function createWatchContinuationRecovery(
	prisma: AppPrismaClient,
	queue: RecoveryLookup,
) {
	let cursor: string | undefined;
	return async (now: Date) => {
		const rows = await prisma.encodingJob.findMany({
			where: {
				status: "RUNNING",
				watchContinuationId: { not: null },
				queueGeneration: { gt: 0 },
				watchHandoff: null,
				qcOverriddenAt: null,
				fileQcPublicationPhase: null,
				NOT: roleManifestStopPendingWhere,
				attemptClaimedAt: {
					lt: new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS),
				},
				updatedAt: { lt: new Date(now.getTime() - 60_000) },
				...(cursor && { id: { gt: cursor } }),
			},
			select: {
				id: true,
				queueGeneration: true,
				watchContinuationId: true,
				attemptClaimedAt: true,
				updatedAt: true,
			},
			orderBy: { id: "asc" },
			take: PAGE_SIZE,
		});
		cursor = rows.length === PAGE_SIZE ? rows.at(-1)?.id : undefined;
		for (const row of rows) {
			if (!row.watchContinuationId) continue;
			const jobId = qcContinuationJobId(
				row.id,
				row.watchContinuationId,
				row.queueGeneration,
			);
			try {
				// Never treat a different tenant's hidden job as an empty slot.
				const job = await queue.getJobForRecovery(jobId);
				if (job) {
					if (
						job.id !== jobId ||
						job.name !== "orchestrate" ||
						job.data?.encodingJobId !== row.id ||
						job.data.queueGeneration !== row.queueGeneration
					)
						continue;
					const state = await job.getState();
					if (state !== "completed" && state !== "failed") continue;
				}
				await failStaleWatchContinuation(prisma, row, now);
			} catch {
				console.warn(
					"[vmaf] Watch continuation recovery unavailable; next sweep will retry",
				);
			}
		}
	};
}
