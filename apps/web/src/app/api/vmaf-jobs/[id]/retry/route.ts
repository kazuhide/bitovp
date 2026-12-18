import {
	BANDING_JOB_SCORING_VERSION,
	HDR_VMAF_SCORING_VERSION,
	historicalEncodingPlanSchema,
	isHdrVmafModel,
	isLocalGpuEnabled,
	qcMirrorOutputCollisions,
	recoveryGenerationIncrement,
	stepLogSchema,
	VMAF_SCORING_VERSION,
	vmafExecutionSchema,
} from "@bitovp/core";
import { localGpuAllowsMeasurement } from "@bitovp/core/local-gpu";
import {
	autoTriggerKey,
	DB_NULL,
	labManualTriggerPrefix,
	type Prisma,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { isBandingOnly } from "@/lib/qc-kind";
import { getServerContext } from "@/lib/server/context";
import { requireQcVmafEnabled } from "@/lib/server/feature-flags";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { getVmafQueue } from "@/lib/server/queue";
import {
	vmafAccountConflict,
	vmafAccountsMatch,
} from "@/lib/server/vmaf-azure";
import {
	labMeasurementTargets,
	validHdrLabIntent,
} from "@/lib/server/vmaf-lab-targets";
import {
	isWatchJob,
	sameWatchAttempt,
	watchJobFields,
	watchMeasurementParams,
	watchMeasurementProof,
	watchRetryConflict,
	watchRetryMessages,
} from "@/lib/server/watch-upload";

type RouteParams = { params: Promise<{ id: string }> };
class RetryConflict extends Error {
	constructor(
		readonly publicMessage: string,
		readonly code?: keyof typeof watchRetryMessages | "LOCAL_GPU_DISABLED",
	) {
		super(publicMessage);
	}
}

function gateChanged(watch: boolean) {
	return watch
		? new RetryConflict(
				watchRetryMessages.WATCH_UPLOAD_CHANGED,
				"WATCH_UPLOAD_CHANGED",
			)
		: new RetryConflict(
				"The encoding job changed. Check its current QC status before retrying.",
			);
}

/** A new local measurement over existing outputs, never an encoding retry.
 * Keep failed evidence; transfer automatic gate ownership atomically so only
 * the replacement can release deferred manifests. */
export async function POST(_req: Request, { params }: RouteParams) {
	const disabled = await requireQcVmafEnabled();
	if (disabled) return disabled;
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const ctx = await getServerContext();
		const { prisma } = ctx;
		const pointer = await prisma.vmafJob.findUnique({
			where: { id },
			select: {
				encodingJobId: true,
				params: true,
				encodingJob: { select: watchJobFields },
			},
		});
		if (!pointer) return jsonError(404, "Not found");
		if (!pointer.encodingJobId || !pointer.encodingJob)
			return jsonError(409, "The encoding job is no longer available");
		const encodingJobId = pointer.encodingJobId;
		const expected = pointer.encodingJob;
		const outputOnly = isBandingOnly(pointer.params);
		const proof = await watchMeasurementProof(ctx, expected, outputOnly);
		const queue = getVmafQueue();
		const created = await prisma.$transaction(
			async (tx) => {
				// WatchRule precedes EncodingJob for every reactivation. The
				// following reads must see admissions committed while we waited.
				if (proof !== null) {
					const denied = await watchRetryConflict(tx, expected, proof);
					if (denied)
						throw new RetryConflict(watchRetryMessages[denied], denied);
				}
				await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${encodingJobId}::uuid FOR UPDATE`;
				const row = await tx.vmafJob.findUnique({
					where: { id },
					include: {
						encodingJob: {
							include: { watchedObjects: watchJobFields.watchedObjects },
						},
					},
				});
				if (!row || row.encodingJobId !== encodingJobId || !row.encodingJob)
					throw new RetryConflict("The encoding job is no longer available");
				if (
					((expected.status === "QC_FAILED" ||
						row.encodingJob.status === "QC_FAILED" ||
						isWatchJob(expected) ||
						isWatchJob(row.encodingJob)) &&
						!sameWatchAttempt(expected, row.encodingJob)) ||
					(isWatchJob(expected) && outputOnly !== isBandingOnly(row.params))
				) {
					throw gateChanged(
						isWatchJob(expected) || isWatchJob(row.encodingJob),
					);
				}
				if (row.mode !== "VOD" || row.status !== "ERROR")
					throw new RetryConflict(
						"Only failed VOD measurements can be retried",
					);
				const stored = (row.params ?? {}) as Record<string, unknown>;
				const bandingOnly = isBandingOnly(stored);
				const execution = vmafExecutionSchema.safeParse(
					stored.execution ?? { backend: "LOCAL" },
				);
				if (!execution.success || execution.data.backend !== "LOCAL")
					throw new RetryConflict(
						"Retry cloud measurements from VMAF Lab with an explicit compute budget",
					);
				if (!localGpuAllowsMeasurement(execution.data, isLocalGpuEnabled()))
					throw new RetryConflict("LOCAL_GPU_DISABLED", "LOCAL_GPU_DISABLED");
				if (
					execution.data.deadlineAt &&
					Date.parse(execution.data.deadlineAt) <= Date.now()
				)
					throw new RetryConflict(
						"The measurement deadline has expired; submit a new measurement with an explicit deadline",
					);
				const automatic = row.triggerKey === autoTriggerKey(encodingJobId);
				const referencePreparation = stored.referencePreparation;
				if (
					referencePreparation !== undefined &&
					(referencePreparation !== "LOSSLESS_DISPLAY_SCALE_REMUX" ||
						automatic ||
						bandingOnly ||
						execution.data.localMode !== "AUTO" ||
						stored.measurementMethod !== undefined)
				)
					throw new RetryConflict(
						"Reference preparation requires a supported manual local AUTO measurement",
					);
				if (
					!automatic &&
					!row.triggerKey?.startsWith(labManualTriggerPrefix(encodingJobId))
				)
					throw new RetryConflict(
						"This measurement has already been retried or has unknown provenance",
					);
				const job = row.encodingJob;
				const plan = historicalEncodingPlanSchema.safeParse(job.plan);
				if (!plan.success)
					throw new RetryConflict("The stored plan no longer parses");
				if (qcMirrorOutputCollisions(plan.data).length > 0)
					throw new RetryConflict(
						"Ambiguous QC mirror output in stored plan. Re-encode with separate mirror paths before measuring.",
					);
				const blocked = job.status === "QC_FAILED";
				if (job.status !== "FINISHED" && !blocked)
					throw new RetryConflict(
						"Wait for the encoding and its QC recovery to settle before retrying",
					);
				if (
					blocked &&
					(!automatic ||
						plan.data.qc?.gate?.onFail !== "BLOCK_MANIFESTS" ||
						job.qcOverriddenAt)
				)
					throw new RetryConflict(
						"Only the failed automatic measurement can retry a blocked QC gate",
					);
				// A continuation may only resume already-completed encoding steps.
				const steps = stepLogSchema.safeParse(job.stepLog);
				if (
					blocked &&
					(!steps.success ||
						!steps.data.some((e) => e.phase === "post-qc") ||
						steps.data.some(
							(e) => e.phase !== "post-qc" && e.status !== "DONE",
						))
				)
					throw new RetryConflict(
						"The encoding steps are not complete; VMAF-only retry cannot resume them",
					);
				const hdr = isHdrVmafModel(row.model);
				const source = stored.source;
				if (
					source !== undefined &&
					source !== "OUTPUT_MP4" &&
					source !== "OUTPUT_HLS" &&
					source !== "QC_MIRROR"
				)
					throw new RetryConflict(
						"The stored measurement source is no longer supported",
					);
				if (
					(hdr && automatic) ||
					!validHdrLabIntent(hdr, execution.data, stored)
				)
					throw new RetryConflict(
						"The stored HDR measurement requires a manual HLS source and local CPU execution",
					);
				// Lab retries read the original target set. Automatic retries can
				// also publish deferred manifests, so keep their full plan check.
				const targets = automatic
					? undefined
					: labMeasurementTargets(plan.data, {
							source: source ?? "QC_MIRROR",
							bandingOnly,
							banding: bandingOnly || stored.banding === true,
							hdrModel: hdr ? row.model : undefined,
						});
				if (targets && "error" in targets)
					throw new RetryConflict(targets.error);
				if (!(await vmafAccountsMatch(tx, plan.data, targets?.accounts)))
					throw new RetryConflict(vmafAccountConflict);
				if (
					await tx.vmafJob.count({
						where: { encodingJobId, status: { in: ["PENDING", "RUNNING"] } },
					})
				)
					throw new RetryConflict(
						"A measurement for this encoding is already active",
					);
				const queued = await queue.getJob(id);
				if (
					queued &&
					!["completed", "failed", "unknown"].includes(await queued.getState())
				)
					throw new RetryConflict(
						"The previous measurement worker has not stopped yet",
					);
				const claimed = await tx.vmafJob.updateMany({
					where: { id, status: "ERROR", triggerKey: row.triggerKey },
					data: { triggerKey: `retry-history:${id}` },
				});
				if (claimed.count !== 1)
					throw new RetryConflict("This measurement is already being retried");
				const next = await tx.vmafJob.create({
					data: {
						encodingJobId,
						mode: "VOD",
						model: row.model,
						scoringVersion: hdr
							? HDR_VMAF_SCORING_VERSION
							: bandingOnly
								? BANDING_JOB_SCORING_VERSION
								: VMAF_SCORING_VERSION,
						status: "PENDING",
						triggerKey: automatic
							? autoTriggerKey(encodingJobId)
							: `${labManualTriggerPrefix(encodingJobId)}${row.model}:retry-${id}`,
						params: {
							...watchMeasurementParams(job, blocked),
							...(bandingOnly ? { kind: "BANDING" } : {}),
							...(typeof stored.banding === "boolean"
								? { banding: stored.banding }
								: {}),
							execution: execution.data,
							...(referencePreparation ? { referencePreparation } : {}),
							retryOf: id,
							...(source ? { source } : {}),
							...(hdr && stored.hdrReferenceColor === "P3_D65_PQ_RGB_FULL"
								? { hdrReferenceColor: stored.hdrReferenceColor }
								: {}),
							...(!bandingOnly && typeof stored.psnr === "boolean"
								? { psnr: stored.psnr }
								: {}),
						} as Prisma.InputJsonValue,
					},
					select: { id: true },
				});
				if (!blocked) return { ...next, gateGeneration: null };
				// Only the new measurement may release deferred manifests.
				// Carry ownership across ordinary and Watch VOD alike, including
				// a lost Redis acknowledgement and delayed failure callbacks.
				const watch = isWatchJob(job);
				const increment = recoveryGenerationIncrement(
					job.queueGeneration,
					watch,
				);
				const admitted = await tx.encodingJob.updateMany({
					where: {
						id: encodingJobId,
						status: "QC_FAILED",
						queueGeneration: job.queueGeneration,
						watchSourceDetached: false,
						watchHandoff: null,
						attemptClaimedAt: null,
					},
					data: {
						status: "AWAITING_QC",
						error: null,
						qcVerdict: DB_NULL,
						queueGeneration: { increment },
						watchContinuationId: null,
					},
				});
				if (admitted.count !== 1) throw gateChanged(watch);
				return { ...next, gateGeneration: job.queueGeneration + increment };
			},
			{ isolationLevel: proof !== null ? "ReadCommitted" : "Serializable" },
		);
		try {
			await queue.add(
				"vmaf",
				{ vmafJobId: created.id },
				{ jobId: created.id, removeOnComplete: 1000, removeOnFail: 1000 },
			);
		} catch (error) {
			// Leave an actionable failed replacement, preserving its gate ownership.
			await prisma.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${encodingJobId}::uuid FOR UPDATE`;
				const failed = await tx.vmafJob.updateMany({
					where: { id: created.id, status: "PENDING" },
					data: {
						status: "ERROR",
						error: "Enqueue failed — retry this VMAF measurement",
					},
				});
				if (created.gateGeneration !== null && failed.count)
					await tx.encodingJob.updateMany({
						where: {
							id: encodingJobId,
							status: "AWAITING_QC",
							queueGeneration: created.gateGeneration,
							watchHandoff: null,
							watchContinuationId: null,
							attemptClaimedAt: null,
						},
						data: { status: "QC_FAILED", error: "VMAF enqueue failed" },
					});
			});
			throw error;
		}
		return NextResponse.json(
			{ id: created.id, encodingJobId, status: "PENDING" },
			{ status: 201 },
		);
	} catch (error) {
		if (error instanceof RetryConflict)
			return jsonError(
				409,
				error.publicMessage,
				error.code ? { code: error.code } : undefined,
			);
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			["P2002", "P2034"].includes(String(error.code))
		)
			return jsonError(
				409,
				"A measurement for this encoding is already starting; refresh and try again",
			);
		return routeError(error);
	}
}
