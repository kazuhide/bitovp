import { orchestratorJobSchema, redactSecrets } from "@bitovp/core";
import { recordAbandonedFileQcStagingFailure } from "@bitovp/db";
import type { Job } from "bullmq";
import { deliveryFields, resolveDelivery } from "./delivery";
import { failStaleWatchContinuation } from "./failed-continuation";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";
import { claimableWhere } from "./processor";
import {
	type StopRemoteDeps,
	stopRemoteEncodingsFor,
} from "./stop-remote-encodings";

/** A stalled delivery can fail without entering the processor. A delayed
 * callback must never fail an intervening retry or a live lease holder. */
export async function failOrchestratorDelivery(
	deps: StopRemoteDeps,
	job: Pick<Job, "id" | "data">,
	failureMessage: string,
) {
	if (!job.id) return;
	const payload = orchestratorJobSchema.parse(job.data);
	const { encodingJobId } = payload;
	const { prisma } = deps;
	const row = await prisma.encodingJob.findUnique({
		where: { id: encodingJobId },
		select: deliveryFields,
	});
	if (!row) return;
	const delivery = resolveDelivery(row, payload, job.id);
	if (!delivery || delivery.recovery === "MANIFEST_STOP") return;
	if (delivery.recovery === "POST_QC") {
		// Parked jobs are still owned by the wake sweep. A RUNNING
		// continuation has a durable measurement and a separate lease.
		if (row.status === "RUNNING") {
			await failStaleWatchContinuation(
				prisma,
				{ id: encodingJobId, ...row },
				new Date(),
			);
		}
		return;
	}
	// An ordinary post-QC wake carries its report ID but no attempt
	// marker. A later manual Retry can still refer to that same report.
	// Without proof that this wake owns the retry, do not fail it.
	if (
		delivery.recovery === "VOD_POST_QC" &&
		(row.status !== "RUNNING" || row.queueGeneration >= 2)
	)
		return;
	const fallbackError = redactSecrets(failureMessage);
	const { count } = await prisma.encodingJob.updateMany({
		where: {
			...claimableWhere(encodingJobId, ["QUEUED", "RUNNING"], new Date()),
			...delivery.where,
			// The tenant recovery sweep owns durable manifest stops.
			NOT: roleManifestStopPendingWhere,
			fileQcPublicationPhase: null,
		},
		data: {
			status: "ERROR",
			error: fallbackError,
			attemptClaimedAt: null,
			...delivery.consume,
			...(delivery.rollbackOverride && {
				status: "QC_FAILED" as const,
				qcOverriddenAt: null,
			}),
		},
	});
	// File QC has its own database fence and is never a Watch submission.
	if (
		count === 0 &&
		(delivery.generation !== undefined ||
			!row.fileQcPublicationPhase ||
			!(await recordAbandonedFileQcStagingFailure(
				prisma,
				encodingJobId,
				fallbackError,
				row.queueGeneration,
			)))
	)
		return;
	if (delivery.rollbackOverride) return;
	// Interactive encodes keep their retry window. Only the writer that
	// actually marked an unattended attempt failed can request a remote STOP.
	await stopRemoteEncodingsFor(deps, encodingJobId, {
		unattendedOnly: true,
		queueGeneration: row.queueGeneration,
	});
}
