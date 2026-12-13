import { type AppPrismaClient, attemptLeaseAvailable } from "@bitovp/db";
import { terminalAutomaticReport } from "./delivery";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";

export const INTERRUPTED_WATCH_CONTINUATION =
	"Watch Folder delivery stopped after QC. Inspect manifest output and job history before using Retry.";

/** A Watch continuation may have already dispatched manifest writes. Return
 * an exhausted, abandoned attempt to the operator, without replaying it. */
export async function failStaleWatchContinuation(
	prisma: AppPrismaClient,
	attempt: {
		id: string;
		queueGeneration: number;
		watchContinuationId: string | null;
		attemptClaimedAt: Date | null;
		updatedAt?: Date;
	},
	now: Date,
) {
	const {
		id,
		queueGeneration,
		watchContinuationId,
		attemptClaimedAt,
		updatedAt,
	} = attempt;
	if (!watchContinuationId || !attemptClaimedAt || queueGeneration <= 0) return;
	await prisma.encodingJob.updateMany({
		where: {
			id,
			status: "RUNNING",
			queueGeneration,
			watchContinuationId,
			watchHandoff: null,
			qcOverriddenAt: null,
			fileQcPublicationPhase: null,
			// Equality pins the observed claimant, lease availability checks
			// expiry. Both must hold in the very same write.
			attemptClaimedAt,
			...attemptLeaseAvailable(now),
			...(updatedAt && { updatedAt }),
			...terminalAutomaticReport(id, watchContinuationId),
			NOT: roleManifestStopPendingWhere,
		},
		data: {
			status: "ERROR",
			attemptClaimedAt: null,
			watchContinuationId: null,
			error: INTERRUPTED_WATCH_CONTINUATION,
		},
	});
}
