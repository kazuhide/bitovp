import {
	type EncodingPlan,
	isLocalGpuEnabled,
	planLocalGpuDisabledIssue,
	VMAF_FRAME_INDEX_SCORING_VERSION,
	VMAF_SCORING_VERSION,
	type VmafCloudProfile,
} from "@bitovp/core";
import { BANDING_JOB_SCORING_VERSION } from "@bitovp/core/banding";
import type { AppPrismaClient, Prisma } from "@bitovp/db";
import { autoTriggerKey, listVmafCloudProfiles } from "@bitovp/db";
import { qcVmafEnabled } from "../settings/feature-flags";
import { createMeasurement, type MeasurementOwner } from "./measurement";

/**
 * VOD → VMAF trigger (P4-PR3). The orchestrator calls this once a VOD
 * encoding reaches FINISHED (its onVodFinished hook). When the plan asked
 * for VMAF, it creates a VmafJob row (mode VOD, model from plan.qc.model)
 * and enqueues `{ vmafJobId }` on the vmaf-runner queue.
 *
 * IDEMPOTENT — this is the riskiest part, so it guards three ways:
 *  1. A pre-check: if a VmafJob already exists for the encodingJob, do
 *     nothing (a retried/duplicated FINISHED must not spawn a second run).
 *  2. The create carries `triggerKey = "vod-auto:<encodingJobId>"`, which is
 *     UNIQUE in the DB  — two FINISHED deliveries racing past the
 *     pre-check on different workers cannot both insert; the loser sees the
 *     unique violation and returns. Manual captures / future re-runs leave
 *     triggerKey null (Postgres unique ignores nulls), so only the AUTO
 *     trigger is deduped.
 *  3. The enqueue uses jobId = vmafJobId, so a redelivered enqueue of the
 *     same row dedupes at the queue.
 *
 * The create + enqueue are intentionally NOT a single transaction: a
 * created-but-not-enqueued row is recoverable. The owner
 * reconciler can retire an interrupted PENDING delivery after a grace period.
 * A repeated gate or Watch trigger must not resubmit a possibly billable report.
 */

/**
 * Prisma unique-constraint violation (P2002) ON THE triggerKey CONSTRAINT,
 * matched structurally so this file keeps its type-only dependency on
 * @bitovp/db (no runtime error-class import; `code`/`meta` are public fields
 * of PrismaClientKnownRequestError). The constraint is named so a future
 * second unique on VmafJob can never be silently swallowed as "lost the
 * race" — an unrecognized P2002 rethrows like any other error.
 */
function isTriggerKeyUniqueViolation(err: unknown): boolean {
	if (typeof err !== "object" || err === null) {
		return false;
	}
	const e = err as { code?: unknown; meta?: { target?: unknown } };
	if (e.code !== "P2002") {
		return false;
	}
	// Postgres reports meta.target as string[]; String flattens both that
	// and the plain-string shape some adapters use.
	return String(e.meta?.target ?? "").includes("triggerKey");
}

/** Structural vmaf queue surface — bullmq's Queue satisfies it. */
export type VmafQueueLike = {
	add(
		name: string,
		data: { vmafJobId: string },
		opts: { jobId: string; removeOnComplete: number; removeOnFail: number },
	): Promise<unknown>;
};

export type VmafTriggerDeps = {
	prisma: AppPrismaClient;
	queue: VmafQueueLike;
	allowNewWork?: () => Promise<boolean>;
};

export function createVmafTrigger(deps: VmafTriggerDeps) {
	return async function onVodFinished(args: {
		encodingJobId: string;
		plan: EncodingPlan;
		owner?: MeasurementOwner;
	}): Promise<void> {
		const { owner } = args;
		if (planLocalGpuDisabledIssue(args.plan, isLocalGpuEnabled()))
			throw new Error("LOCAL_GPU_DISABLED");
		const parked = owner?.status === "AWAITING_QC";
		// A parked encoding depends on this hook. A refusal must reach the
		// fenced failure write, even if a flag changed after the boundary.
		if (deps.allowNewWork && !(await deps.allowNewWork())) {
			if (parked)
				throw new Error("Automatic QC is unavailable for this organization.");
			return;
		}
		// Gate in lockstep with the compiler/enumerateQcTargets QC-mirror gate:
		// PSNR rides the same libvmaf pass, so a psnr-only plan must enqueue too
		// (the runner computes VMAF unconditionally and adds PSNR when asked).
		if (!(args.plan.qc?.vmaf || args.plan.qc?.psnr || args.plan.qc?.banding)) {
			if (parked)
				throw new Error("The parked gate has no configured measurement.");
			return;
		}
		// Read at fire time. Already accepted work can drain with the flag off.
		const enabled = await qcVmafEnabled(deps.prisma);
		if (enabled !== true) {
			const reason =
				enabled === false
					? "QC/VMAF is disabled."
					: "QC/VMAF settings could not be read.";
			if (parked) throw new Error(reason);
			console.info(
				`[vmaf-trigger] ${args.encodingJobId}: ${reason} No measurement created.`,
			);
			return;
		}
		// Idempotency guard: never create a second VMAF job for an encoding
		// that already has one (a re-delivered FINISHED, a manual re-run).
		const existing =
			(await deps.prisma.vmafJob.findFirst({
				where: {
					encodingJobId: args.encodingJobId,
					triggerKey: autoTriggerKey(args.encodingJobId),
				},
				select: { id: true, status: true },
			})) ??
			(parked
				? null
				: await deps.prisma.vmafJob.findFirst({
						where: { encodingJobId: args.encodingJobId },
						select: { id: true, status: true },
					}));
		if (existing) {
			// Keep legacy FINISHED redeliveries idempotent. Parked and
			// Watch submissions now have an owner sweep for this gap.
			if (existing.status === "PENDING" && !owner) {
				await deps.queue.add(
					"vmaf",
					{ vmafJobId: existing.id },
					{ jobId: existing.id, removeOnComplete: 1000, removeOnFail: 1000 },
				);
			}
			return;
		}
		// Existing reports own their execution snapshot; only NEW reports resolve
		// current tenant profiles. Profile changes never mutate a queued retry.
		const execution = args.plan.qc.execution ?? { backend: "LOCAL" as const };
		const banding = args.plan.qc.banding === true;
		const bandingOnly = banding && !(args.plan.qc.vmaf || args.plan.qc.psnr);
		if (banding && execution.backend === "CLOUD")
			throw new Error("BANDING_CLOUD_UNSUPPORTED");
		let executionProfile: VmafCloudProfile | undefined;
		let profileError: string | undefined;
		if (execution.backend === "CLOUD") {
			try {
				executionProfile = (
					await listVmafCloudProfiles(
						deps.prisma,
						process.env.VMAF_COMPUTE_PROFILES,
					)
				).find((profile) => profile.id === execution.profileId);
				if (!executionProfile)
					profileError = "Unknown or disabled cloud compute profile";
			} catch {
				// Never persist raw configuration/database errors or silently use Local.
				profileError = "Cloud compute profiles are unavailable";
			}
		}
		let created: { id: string } | null;
		try {
			const data = {
				encodingJobId: args.encodingJobId,
				mode: "VOD",
				model: bandingOnly ? "CAMBI" : args.plan.qc.model,
				// Explicit, not the column default: the default is 1 so the
				// migration labels historical rows correctly, which means a new
				// row that relied on it would claim to be pre-fix.
				scoringVersion: bandingOnly
					? BANDING_JOB_SCORING_VERSION
					: args.plan.qc.measurementMethod
						? VMAF_FRAME_INDEX_SCORING_VERSION
						: VMAF_SCORING_VERSION,
				status: profileError ? "ERROR" : "PENDING",
				...(profileError ? { error: profileError } : {}),
				params: {
					...(owner?.watch && {
						watchQueueGeneration: owner.queueGeneration,
						watchParentStatus: owner.status,
					}),
					execution,
					...(banding ? { banding: true } : {}),
					...(bandingOnly ? { kind: "BANDING" } : {}),
					...(args.plan.qc.measurementMethod
						? {
								source: "QC_MIRROR",
								measurementMethod: args.plan.qc.measurementMethod,
							}
						: {}),
					...(executionProfile ? { executionProfile } : {}),
				} as Prisma.InputJsonValue,
				triggerKey: autoTriggerKey(args.encodingJobId),
			} satisfies Prisma.VmafJobUncheckedCreateInput;
			created = owner
				? await createMeasurement(deps.prisma, args.encodingJobId, owner, data)
				: await deps.prisma.vmafJob.create({ data, select: { id: true } });
		} catch (err) {
			if (isTriggerKeyUniqueViolation(err)) {
				// Lost the cross-worker race — the winner owns create + enqueue.
				console.info(
					`[vmaf-trigger] lost auto-create race for encoding ${args.encodingJobId} — another worker enqueues`,
				);
				return;
			}
			throw err;
		}
		if (!created) return;
		// A failed gate or Watch profile leaves a terminal report. Its verdict will
		// reach the normal blocking gate via the continuation sweep.
		if (profileError) {
			if (owner) return;
			throw new Error(profileError);
		}
		// jobId = vmafJobId dedupes any retry/redelivery at the queue too.
		try {
			await deps.queue.add(
				"vmaf",
				{ vmafJobId: created.id },
				{ jobId: created.id, removeOnComplete: 1000, removeOnFail: 1000 },
			);
		} catch (error) {
			if (!owner) throw error;
			// A lost enqueue receipt cannot tell us whether scoring started.
			// Keep the gate parked until the owner reconciles this exact ID.
			console.warn(
				"[vmaf-trigger] VOD measurement enqueue unconfirmed; awaiting reconciliation",
			);
		}
	};
}

export type VmafTrigger = ReturnType<typeof createVmafTrigger>;
