import type { QueueKey } from "@bitovp/core";
import { DelayedError, type Job, UnrecoverableError } from "bullmq";
import { FeederStartDeferred } from "./feeder/ownership";
import {
	type DeliveryResult,
	NotificationDeliveryError,
} from "./notify/processor";
import type { LiveChannelResult } from "./orchestrator/live-processor";
import { ATTEMPT_LEASE_MS } from "./orchestrator/processor";
import { systemSweeps } from "./system-sweeps";
import { createVmafRunnerHandler } from "./vmaf/job-capacity";
import { VOD_INPUT_PREVIEW_LEASE_MS } from "./vod-input-preview/processor";

export type HandlerResult =
	| {
			acknowledged: true;
			queue: QueueKey;
			delivery?: "DELIVERED" | "NO_DESTINATION";
	  }
	| LiveChannelResult;

type Handler = (job: Job) => Promise<HandlerResult>;

/** Repeatable job name on the live-channel queue (no per-channel payload). */
export const HEARTBEAT_SWEEP_JOB = systemSweeps.liveChannel.name;

export type HandlerDeps = {
	usageStatistics(job: Job): Promise<unknown>;
	/** Runs one orchestrator job to completion (resume-aware). */
	orchestrate(
		jobData: unknown,
		queueJobId?: string,
	): Promise<{ status: string }>;
	/** Provision/action dispatcher for one live channel. */
	liveChannel(
		jobData: unknown,
		queueJobId?: string,
		firstQueueDelivery?: boolean,
		activeTargets?: ReadonlySet<string>,
		queuedAt?: number,
	): Promise<LiveChannelResult>;
	/** Legacy Pull and housekeeping for active Live channels. */
	liveHeartbeatSweep(): Promise<unknown>;
	/**
	 * Feeder session dispatcher (P3-PR3). "start" jobs stay active for the
	 * whole push — the feeder queue runs with concurrency > 1 so "stop"
	 * jobs can reach the in-process supervisor registry meanwhile.
	 */
	feeder(jobData: unknown): Promise<unknown>;
	/** VOD VMAF runner (P4-PR3): scores one VmafJob's qc mirrors. */
	vmaf(jobData: unknown): Promise<unknown>;
	/** Storage inspection (P5): bounded ffprobe over one customer object. */
	storageInspect(jobData: unknown): Promise<unknown>;
	vodInputPreview(jobData: unknown): Promise<{ status: string }>;
	/** Outbound notification delivery : one event, fan-out. */
	notify(jobData: unknown): Promise<Pick<DeliveryResult, "outcome">[]>;
	verifiedWebhook(jobData: unknown): Promise<void>;
	startupProbe: (data: unknown) => Promise<unknown>;
	/**
	 * Slate normalization : the whole job, because the queue carries
	 * two names — one row's preparation, and the repeatable promoter.
	 */
	slateNormalize(job: Job): Promise<unknown>;
};

export function createHandlers(deps: HandlerDeps): Record<QueueKey, Handler> {
	return {
		usageStatistics: async (job: Job) => {
			await deps.usageStatistics(job);
			return { acknowledged: true, queue: "usageStatistics" };
		},
		orchestrator: async (job: Job) => {
			const result = await deps.orchestrate(job.data, job.id);
			if (result.status === "MANIFEST_STOP_PENDING") {
				await job.moveToDelayed(Date.now() + 30_000, job.token);
				throw new DelayedError();
			}
			if (result.status === "LEASE_HELD") {
				// A restarted worker can receive this job before the previous
				// attempt's DB lease expires. Acknowledging would lose its only
				// wake-up. Retain the same queue job without a failed attempt;
				// the margin covers the strict lease-expiry comparison.
				await job.moveToDelayed(
					Date.now() + ATTEMPT_LEASE_MS + 1000,
					job.token,
				);
				throw new DelayedError();
			}
			return { acknowledged: true, queue: "orchestrator" };
		},
		verifiedWebhook: async (job: Job) => {
			await deps.verifiedWebhook(job.data);
			return { acknowledged: true, queue: "verifiedWebhook" };
		},
		notify: async (job: Job) => {
			let destinations: Pick<DeliveryResult, "outcome">[];
			try {
				destinations = await deps.notify(job.data);
			} catch (error) {
				if (error instanceof NotificationDeliveryError)
					throw new Error(error.publicReason);
				throw error;
			}
			if (destinations.some((item) => item.outcome !== "DELIVERED"))
				throw new UnrecoverableError(
					"A notification destination refused delivery",
				);
			return {
				acknowledged: true,
				queue: "notify",
				delivery: destinations.length ? "DELIVERED" : "NO_DESTINATION",
			};
		},
		liveChannel: async (job: Job) => {
			if (job.name === HEARTBEAT_SWEEP_JOB) {
				await deps.liveHeartbeatSweep();
				return { acknowledged: true, queue: "liveChannel" };
			}
			return deps.liveChannel(
				job.data,
				job.id,
				job.attemptsStarted === 1 &&
					job.attemptsMade === 0 &&
					job.stalledCounter === 0,
				undefined,
				job.timestamp,
			);
		},
		storageInspect: async (job: Job) => {
			await deps.storageInspect(job.data);
			return { acknowledged: true, queue: "storageInspect" };
		},
		vodInputPreview: async (job: Job) => {
			const result = await deps.vodInputPreview(job.data);
			if (result.status === "LEASE_HELD") {
				await job.moveToDelayed(
					Date.now() + VOD_INPUT_PREVIEW_LEASE_MS + 1000,
					job.token,
				);
				throw new DelayedError();
			}
			return { acknowledged: true, queue: "vodInputPreview" };
		},
		slateNormalize: async (job: Job) => {
			await deps.slateNormalize(job);
			return { acknowledged: true, queue: "slateNormalize" };
		},
		vmafRunner: createVmafRunnerHandler((data) => deps.vmaf(data)),
		feederManager: async (job: Job) => {
			try {
				await deps.feeder(job.data);
			} catch (error) {
				if (!(error instanceof FeederStartDeferred)) throw error;
				await job.moveToDelayed(Date.now() + 1000, job.token);
				throw new DelayedError();
			}
			return { acknowledged: true, queue: "feederManager" };
		},
		startupProbe: async (job: Job) => {
			await deps.startupProbe(job.data);
			return { acknowledged: true, queue: "startupProbe" };
		},
	};
}
