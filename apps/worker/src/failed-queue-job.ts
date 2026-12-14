import { type QueueKey, redactSecrets } from "@bitovp/core";
import type { Job } from "bullmq";
import { HEARTBEAT_SWEEP_JOB } from "./handlers";
import {
	isFinalStopFailure,
	isRunBoundStopJob,
	recordDeadFeederJob,
	recordDeadJobScheduleOutcomes,
	recordFinalProvisionFailure,
	recordFinalRestartFailure,
	recordFinalStopFailure,
	releaseDeadStageClaim,
} from "./live/dead-job-outcome";
import { releaseDeadLiveToVodIfFinal } from "./live/live-to-vod-release";
import { failOrchestratorDelivery } from "./orchestrator/failed-delivery";
import type { LiveChannelDeps } from "./orchestrator/live-processor";

/** Run inside consumeTenantJob after ownership and payload resolution.
 * The caller tracks this promise until all failure writes have drained. */
export async function handleFailedQueueJob(
	processorDeps: LiveChannelDeps,
	key: QueueKey,
	job: Job,
	failureMessage: string,
) {
	const { prisma, emitEvent } = processorDeps;
	console.error(`[worker:${key}] job ${job?.id} failed:`, failureMessage);
	// A job can die outside the processor (stalled twice, lock lost).
	// Without this, the row wedges in QUEUED/RUNNING and /retry 409s.
	if (key === "orchestrator") {
		await failOrchestratorDelivery(processorDeps, job, failureMessage).catch(
			(updateErr) =>
				console.error(
					"[worker:orchestrator] failed to mark job ERROR or stop its encodings:",
					updateErr,
				),
		);
	}
	// Same wedge prevention for live channels stuck mid-transition.
	// Scoped twice: heartbeat sweeps never flip status, and neither do
	// parameter actions (reset-timeshift/scte35/heartbeat) — only the
	// status-owning actions (provision/stop/restart) can strand a
	// transitional state, so only their dead jobs may reset one.
	const liveJob = job?.data as
		| {
				liveChannelId?: string;
				action?: string;
				attemptId?: string;
				liveChannelRunId?: string;
				encodingId?: string;
		  }
		| undefined;
	const liveAction = liveJob?.action ?? "provision";
	const boundStopJob = key === "liveChannel" && isRunBoundStopJob(job);
	const finalStopFailure = boundStopJob && isFinalStopFailure(job);
	if (
		key === "liveChannel" &&
		job?.name !== HEARTBEAT_SWEEP_JOB &&
		liveAction === "provision"
	) {
		await recordFinalProvisionFailure(
			prisma,
			job,
			failureMessage,
			new Date(),
			emitEvent,
		).catch((updateErr) =>
			console.error(
				"[worker:liveChannel] failed to record exhausted startup:",
				updateErr,
			),
		);
	}
	if (
		key === "liveChannel" &&
		job?.name !== HEARTBEAT_SWEEP_JOB &&
		liveAction === "restart"
	) {
		await recordFinalRestartFailure(
			prisma,
			job,
			failureMessage,
			new Date(),
			emitEvent,
		).catch((updateErr) =>
			console.error(
				"[worker:liveChannel] failed to project exhausted restart:",
				updateErr,
			),
		);
	}
	if (key === "liveChannel" && finalStopFailure) {
		await recordFinalStopFailure(prisma, job, failureMessage, emitEvent).catch(
			(updateErr) =>
				console.error(
					"[worker:liveChannel] failed to project exhausted manual stop:",
					updateErr,
				),
		);
	}
	//  / review-226 I1: a dead feeder-start/switch job left its
	// SCHEDULE row FIRED — success-green on the timeline, no error, no
	// note — for a feed that never started (and after a switch's stops,
	// dead air). The row is the operator's view; flip it to ERROR with
	// the reason. Guarded on FIRED so a row that already progressed
	// (note written by a successful retry racing this handler) is left
	// alone. The row's DELIVERY outcome is a separate, weaker claim and is
	// written by `recordDeadJobScheduleOutcomes` below — UNKNOWN, not
	// FAILED, because the audit's CRITICAL-2 shows this job can leave an
	// orphaned ffmpeg still pushing.
	// : a dead pre-stage releases its claim instead — the row has
	// not fired, and the next tick can stage it again while the lead lasts.
	if (key === "liveChannel" && liveAction === "feeder-stage") {
		await releaseDeadStageClaim(prisma, job);
	}
	if (
		key === "liveChannel" &&
		(liveAction === "feeder-start" ||
			liveAction === "feeder-switch" ||
			liveAction === "feeder-commit")
	) {
		const scheduleId = (liveJob as { params?: { scheduleId?: string } })?.params
			?.scheduleId;
		if (scheduleId) {
			await prisma.liveSchedule
				.updateMany({
					where: { id: scheduleId, status: "FIRED" },
					data: {
						status: "ERROR",
						error: redactSecrets(
							`scheduled feeder job died: ${failureMessage}`,
						),
					},
				})
				.catch((updateErr) =>
					console.error(
						"[worker:liveChannel] failed to mark feeder schedule row ERROR:",
						updateErr,
					),
				);
		}
	}
	/**
	 * , review-350 HIGH-1: EVERY dead liveChannel job closes the
	 * schedule row it fired.
	 *
	 * ONE call, and the decision lives in a module `index.ts` cannot hide —
	 * nothing imports this file, so the four branches this replaces were
	 * unreachable by every test in the repo, and the provision/stop one
	 * wrote nothing at all: a scheduled STOP whose job died stayed
	 * FIRED/PENDING ("outcome not confirmed yet") next to a channel the
	 * arm above had just marked ERROR, and the dangling row was resolved
	 * later by an unrelated stop. `live/dead-job-outcome.ts` carries the
	 * per-action verdicts and why each is UNKNOWN.
	 *
	 * The queue key is the ONLY condition here on purpose: the heartbeat
	 * sweep's exemption and every per-action rule live in the module, so
	 * they are stated once and tested, rather than half here and half
	 * there where the two copies can drift.
	 */
	if (key === "liveChannel" && (!boundStopJob || finalStopFailure)) {
		await recordDeadJobScheduleOutcomes(
			prisma,
			job,
			failureMessage,
			new Date(),
		);
	}
	// live-to-VOD needs the SAME wedge prevention, but on its OWN record —
	// never on `status` (a failed publish is not a channel failure). The
	// in-processor catch handles ordinary failures; an out-of-processor
	// death (stalled twice, lock lost, worker killed) writes nothing, and
	// the route hard-409s while the record says RUNNING, so the channel
	// could never publish again. Status-guarded so only a genuinely
	// in-flight record is released (review catch M1) — and a MERGE, not a
	// stamp : the blank `{ status: ERROR, manifests: [] }` this
	// used to write erased every family the worker had delivered before it
	// died. `live/live-to-vod-release.ts` keeps them.
	if (key === "liveChannel" && liveAction === "live-to-vod") {
		const { liveChannelId, liveChannelRunId, encodingId, attemptId } =
			liveJob ?? {};
		if (liveChannelId && liveChannelRunId && encodingId && attemptId && job) {
			await releaseDeadLiveToVodIfFinal(
				prisma,
				{ liveChannelId, liveChannelRunId, encodingId, attemptId },
				failureMessage,
				new Date(),
				() => job.getState(),
			).catch((updateErr) =>
				console.error(
					"[worker:liveChannel] failed to release live-to-VOD:",
					updateErr,
				),
			);
		}
	}
	// Feeder wedge prevention, scoped to dead START jobs only — moved into
	// `live/dead-job-outcome.ts` (review-351): it kept the forensic pid and
	// landed the session ERROR, but NOTIFIED nobody on the most common
	// trigger of the orphan-ffmpeg case, and 's emit instrument
	// could not see that because its population never included this file.
	if (key === "feederManager") {
		await recordDeadFeederJob({ prisma, emitEvent }, job, failureMessage);
	}
}
