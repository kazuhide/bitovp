import type { PooledMetrics } from "@bitovp/core";
import {
	BANDING_DETECTOR_ID,
	BANDING_JOB_SCORING_VERSION,
	bandingPooledSchema,
	enumerateFrameIndexQcTargets,
	HDR_VMAF_SCORING_VERSION,
	historicalEncodingPlanSchema,
	isHdrVmafModel,
	isLocalGpuEnabled,
	qcMirrorOutputCollisions,
	VMAF_FRAME_INDEX_SCORING_VERSION,
	VMAF_SCORING_VERSION,
	type VmafCloudProfile,
	vmafExecutionSchema,
	vmafModelNameSchema,
} from "@bitovp/core";
import { localGpuAllowsMeasurement } from "@bitovp/core/local-gpu";
import type { Prisma } from "@bitovp/db";
import {
	autoTriggerKey,
	labManualTriggerKey,
	labManualTriggerPrefix,
	listVmafCloudProfiles,
} from "@bitovp/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	liveComparableMeans,
	type RenditionRef,
	renditionLabel,
	type VmafJobListItem,
} from "@/app/qc/vmaf-shared";
import { hasBanding, isBandingOnly } from "@/lib/qc-kind";
import { getServerContext } from "@/lib/server/context";
import { requireQcVmafEnabled } from "@/lib/server/feature-flags";
import {
	jsonError,
	localGpuDisabledResponse,
	routeError,
	validationError,
} from "@/lib/server/http";
import { getVmafQueue } from "@/lib/server/queue";
import {
	vmafAccountConflict,
	vmafAccountsMatch,
} from "@/lib/server/vmaf-azure";
import { measuredRendition } from "@/lib/server/vmaf-comparison";
import {
	labMeasurementTargets,
	validHdrLabIntent,
} from "@/lib/server/vmaf-lab-targets";
import { liveScoreReader } from "@/lib/server/vmaf-live-scoring";
import { requiredForQc } from "@/lib/server/vmaf-retention";

import {
	publicVmafTaskSelect,
	publicVmafTasks,
} from "@/lib/server/vmaf-task-progress";
import {
	isWatchJob,
	sameWatchAttempt,
	watchJobFields,
	watchMeasurementParams,
	watchMeasurementProof,
	watchRetryConflict,
	watchRetryMessages,
} from "@/lib/server/watch-upload";

const querySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.uuid().optional(),
	/** Optional: only reports for this encoding job (drives the job-detail link). */
	encodingJobId: z.uuid().optional(),
});

/**
 * Use the same measured height as detail and exports. Keep provenance
 * server-side and leave the per-frame blob out of the index query.
 */
export async function GET(req: Request) {
	// : OFF means this surface does not exist for the deployment.
	// The recovery pair (qc-override, qc-report) is deliberately NOT gated.
	const disabled = await requireQcVmafEnabled();
	if (disabled) {
		return disabled;
	}
	const url = new URL(req.url);
	const parsed = querySchema.safeParse({
		limit: url.searchParams.get("limit") ?? undefined,
		cursor: url.searchParams.get("cursor") ?? undefined,
		encodingJobId: url.searchParams.get("encodingJobId") ?? undefined,
	});
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	const { limit, cursor, encodingJobId } = parsed.data;
	try {
		const ctx = await getServerContext();
		const rows = await ctx.prisma.vmafJob.findMany({
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: limit + 1,
			...(encodingJobId ? { where: { encodingJobId } } : {}),
			...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
			select: {
				id: true,
				encodingJobId: true,
				// The linked encoding's name (plan.name) — the human label for the
				// report. LIVE jobs have no encodingJob, so this resolves to null.
				encodingJob: { select: { name: true, status: true } },
				mode: true,
				model: true,
				scoringVersion: true,
				params: true,
				triggerKey: true,
				status: true,
				error: true,
				createdAt: true,
				results: {
					orderBy: { createdAt: "asc" },
					select: {
						id: true,
						renditionRef: true,
						pooled: true,
						provenance: true,
					},
				},
			},
		});
		const page = rows.slice(0, limit);
		// Fetch checksums only for Live rows carrying the new scoring evidence.
		// The RLS-scoped database client returns no frame bytes to the index.
		const liveIds = page
			.filter(
				(job) =>
					job.mode === "LIVE" &&
					job.results.some(
						(row) =>
							(row.pooled as { live?: { scoring?: unknown } } | null)?.live
								?.scoring,
					),
			)
			.map((job) => job.id);
		const digests = liveIds.length
			? await ctx.prisma.$queryRaw<
					{ id: string; digest: string | null }[]
				>`SELECT id, encode(sha256("framesGzip"), 'hex') AS digest FROM "VmafResult" WHERE "vmafJobId" = ANY(${liveIds}::uuid[])`
			: [];
		const byId = new Map(digests.map((row) => [row.id, row.digest]));
		const cloudIds = page
			.filter((job) => {
				if (job.status !== "PENDING" && job.status !== "RUNNING") return false;
				const params = job.params as { execution?: unknown } | null;
				return (
					vmafExecutionSchema.safeParse(params?.execution).data?.backend ===
					"CLOUD"
				);
			})
			.map((job) => job.id);
		const tasks = cloudIds.length
			? await ctx.prisma.vmafComputeTask.findMany({
					where: { vmafJobId: { in: cloudIds } },
					orderBy: [{ createdAt: "asc" }, { attempt: "asc" }],
					select: publicVmafTaskSelect,
				})
			: [];
		function means(job: (typeof page)[number]) {
			if (isBandingOnly(job.params)) return { renditionMeans: [] };
			const label = (row: (typeof job.results)[number], index: number) =>
				renditionLabel(
					measuredRendition(row, row.renditionRef as RenditionRef),
					index,
				);
			if (job.mode !== "LIVE")
				return {
					renditionMeans: job.results.map((row, index) => ({
						label: label(row, index),
						mean: (row.pooled as PooledMetrics).mean,
					})),
				};
			const liveResults = job.results.map((row, index) => {
				const reader = liveScoreReader(
					row.pooled,
					byId.get(row.id),
					job.status,
				);
				return {
					label: label(row, index),
					mean: reader.pooled?.mean ?? null,
					scoring: reader.summary(),
				};
			});
			return { liveResults, renditionMeans: liveComparableMeans(liveResults) };
		}
		const items: VmafJobListItem[] = page.map((job) => ({
			id: job.id,
			...(requiredForQc(job, job.encodingJob?.status)
				? { requiredForQc: true }
				: {}),
			localRetryAvailable:
				job.mode === "VOD" &&
				job.status === "ERROR" &&
				!!job.encodingJobId &&
				(job.triggerKey === autoTriggerKey(job.encodingJobId) ||
					job.triggerKey?.startsWith(
						labManualTriggerPrefix(job.encodingJobId),
					)) &&
				vmafExecutionSchema.safeParse(
					(job.params as { execution?: unknown } | null)?.execution ?? {
						backend: "LOCAL",
					},
				).data?.backend === "LOCAL",

			...(cloudIds.includes(job.id)
				? {
						computeTasks: publicVmafTasks(
							tasks.filter((task) => task.vmafJobId === job.id),
						).filter((task) => task.current),
					}
				: {}),
			encodingJobId: job.encodingJobId,
			encodingName: job.encodingJob?.name ?? null,
			mode: job.mode,
			model: isBandingOnly(job.params) ? null : job.model,
			...(isBandingOnly(job.params)
				? { kind: "BANDING" as const, detector: BANDING_DETECTOR_ID }
				: {}),
			...(hasBanding(job.params)
				? {
						banding: true,
						renditionBanding: job.results.flatMap((r, i) => {
							const pooled = bandingPooledSchema.safeParse(
								(r.pooled as { banding?: unknown } | null)?.banding,
							);
							return pooled.success
								? [
										{
											label: renditionLabel(
												measuredRendition(r, r.renditionRef as RenditionRef),
												i,
											),
											mean: pooled.data.mean,
											max: pooled.data.max,
										},
									]
								: [];
						}),
					}
				: {}),
			scoringVersion: job.scoringVersion,
			status: job.status,
			error: job.error,
			createdAt: job.createdAt.toISOString(),
			...means(job),
		}));
		return NextResponse.json({
			items,
			nextCursor: rows.length > limit ? page[page.length - 1]?.id : undefined,
		});
	} catch (err) {
		return routeError(err);
	}
}

/** Measure an existing finished VOD job using its QC mirror, or its original
 * clear progressive MP4 outputs when no mirror was requested. Manual reports
 * never alter the original encoding's automatic QC decision.
 */
const measureExistingSchema = z.object({
	encodingJobId: z.uuid(),
	kind: z.literal("BANDING").optional(),
	banding: z.boolean().optional(),
	model: vmafModelNameSchema.optional(),
	execution: vmafExecutionSchema.optional(),
	source: z.enum(["QC_MIRROR", "OUTPUT_MP4", "OUTPUT_HLS"]).optional(),
	hdrReferenceColor: z.literal("P3_D65_PQ_RGB_FULL").optional(),
	psnr: z.boolean().optional(),
	measurementMethod: z.literal("FRAME_INDEX_BT709_10BIT").optional(),
	referencePreparation: z.literal("LOSSLESS_DISPLAY_SCALE_REMUX").optional(),
});

export async function POST(req: Request) {
	// : OFF means this surface does not exist for the deployment.
	// The recovery pair (qc-override, qc-report) is deliberately NOT gated.
	const disabled = await requireQcVmafEnabled();
	if (disabled) {
		return disabled;
	}
	const ctx = await getServerContext();
	if (ctx instanceof NextResponse) {
		return ctx;
	}
	try {
		const parsed = measureExistingSchema.safeParse(await req.json());
		if (!parsed.success) {
			return validationError(parsed.error);
		}
		if (!localGpuAllowsMeasurement(parsed.data.execution, isLocalGpuEnabled()))
			return localGpuDisabledResponse();
		const { encodingJobId } = parsed.data;
		const bandingOnly = parsed.data.kind === "BANDING";
		const banding = bandingOnly || parsed.data.banding === true;
		if (!bandingOnly && parsed.data.model === BANDING_DETECTOR_ID)
			return jsonError(
				400,
				"CAMBI is a detector, not a VMAF model; use kind BANDING for model-free measurement",
			);
		const execution = parsed.data.execution ?? { backend: "LOCAL" as const };
		const hdr = isHdrVmafModel(parsed.data.model ?? "");
		if (!validHdrLabIntent(hdr, execution, parsed.data))
			return jsonError(
				400,
				"HDR QC requires an explicit HDR model, OUTPUT_HLS and local CPU execution; SDR methods, PSNR and Banding-only are not supported in this protocol",
			);
		if (
			parsed.data.referencePreparation &&
			(parsed.data.execution?.backend !== "LOCAL" ||
				parsed.data.execution.localMode !== "AUTO" ||
				bandingOnly ||
				parsed.data.measurementMethod !== undefined)
		)
			return jsonError(
				400,
				"Reference preparation requires explicit local AUTO VMAF without a frame-index measurement method",
			);
		if (banding && execution.backend === "CLOUD")
			return jsonError(
				400,
				"Banding measurement requires local CPU or local AUTO execution; cloud Banding is not supported",
			);
		if (
			bandingOnly &&
			(parsed.data.model !== undefined ||
				parsed.data.psnr !== undefined ||
				parsed.data.measurementMethod !== undefined)
		)
			return jsonError(
				400,
				"Banding-only measurement uses the CAMBI detector and does not accept a VMAF model, PSNR or a reference-based measurement method",
			);
		if (parsed.data.measurementMethod && execution.backend !== "CLOUD")
			return jsonError(
				400,
				"Frame-index measurement requires cloud validation",
			);
		let executionProfile: VmafCloudProfile | undefined;
		if (execution.backend === "CLOUD") {
			let profiles: VmafCloudProfile[];
			try {
				profiles = await listVmafCloudProfiles(
					ctx.prisma,
					process.env.VMAF_COMPUTE_PROFILES,
				);
			} catch {
				return jsonError(503, "Cloud compute profiles are unavailable");
			}
			executionProfile = profiles.find(
				(profile) => profile.id === execution.profileId,
			);
			if (!executionProfile) {
				return jsonError(400, "Unknown cloud compute profile");
			}
		}
		const job = await ctx.prisma.encodingJob.findUnique({
			where: { id: encodingJobId },
			select: { ...watchJobFields, plan: true },
		});
		if (!job) {
			return jsonError(404, "Not found");
		}
		if (job.status !== "FINISHED") {
			return jsonError(
				409,
				`VMAF needs a FINISHED encode (status: ${job.status})`,
			);
		}
		const plan = historicalEncodingPlanSchema.safeParse(job.plan);
		if (!plan.success) {
			return jsonError(409, "The stored plan no longer parses");
		}
		const source =
			parsed.data.source ??
			(plan.data.qc?.vmaf || plan.data.qc?.psnr || plan.data.qc?.banding
				? "QC_MIRROR"
				: "OUTPUT_MP4");
		// Either writer may have won. Selecting a delivery source does not
		// establish the identity of the bytes at a shared key.
		if (qcMirrorOutputCollisions(plan.data).length > 0) {
			return jsonError(
				409,
				"Ambiguous QC mirror output in stored plan. Re-encode with separate mirror paths before measuring.",
			);
		}
		const targets = labMeasurementTargets(plan.data, {
			source,
			banding,
			bandingOnly,
			hdrModel: hdr ? parsed.data.model : undefined,
		});
		if ("error" in targets) return jsonError(targets.status, targets.error);
		if (
			parsed.data.measurementMethod &&
			source === "QC_MIRROR" &&
			enumerateFrameIndexQcTargets(plan.data).length === 0
		)
			return jsonError(
				409,
				"Frame-index measurement requires complete QC mirrors with a direct full-length source",
			);
		const model = bandingOnly
			? BANDING_DETECTOR_ID
			: (parsed.data.model ?? plan.data.qc?.model ?? "vmaf_v0.6.1");
		if (isHdrVmafModel(model) && !hdr)
			return jsonError(
				400,
				"An HDR model must be explicitly selected with OUTPUT_HLS and local CPU execution",
			);
		const proof = await watchMeasurementProof(ctx, job, bandingOnly);
		let created: { id: string };
		try {
			const result = await ctx.prisma.$transaction(
				async (tx) => {
					if (proof !== null) {
						const denied = await watchRetryConflict(tx, job, proof);
						if (denied) return { denied };
					}
					await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${encodingJobId}::uuid FOR UPDATE`;
					const active = await tx.vmafJob.count({
						where: { encodingJobId, status: { in: ["PENDING", "RUNNING"] } },
					});
					if (active) throw new Error("VMAF_ALREADY_ACTIVE");
					const current = await tx.encodingJob.findUnique({
						where: { id: encodingJobId },
						select: watchJobFields,
					});
					if (current?.status !== "FINISHED")
						throw new Error("VMAF_ENCODING_CHANGED");
					if (
						(isWatchJob(job) || isWatchJob(current)) &&
						!sameWatchAttempt(job, current)
					)
						return { denied: "WATCH_UPLOAD_CHANGED" as const };
					if (!(await vmafAccountsMatch(tx, plan.data, targets.accounts)))
						throw new Error("VMAF_AZURE_ACCOUNT_CHANGED");
					const priorLabRuns = await tx.vmafJob.count({
						where: {
							triggerKey: { startsWith: labManualTriggerPrefix(encodingJobId) },
						},
					});
					return tx.vmafJob.create({
						data: {
							encodingJobId,
							mode: "VOD",
							model,
							scoringVersion: hdr
								? HDR_VMAF_SCORING_VERSION
								: bandingOnly
									? BANDING_JOB_SCORING_VERSION
									: parsed.data.measurementMethod
										? VMAF_FRAME_INDEX_SCORING_VERSION
										: VMAF_SCORING_VERSION,
							status: "PENDING",
							params: {
								...watchMeasurementParams(current, false),
								...(bandingOnly ? { kind: "BANDING" } : {}),
								// Manual intent overrides the historical encoding plan,
								// including an explicit/default VMAF-only choice.
								banding,
								execution,
								source,
								...(hdr
									? { psnr: false }
									: parsed.data.psnr !== undefined
										? { psnr: parsed.data.psnr }
										: {}),
								...(parsed.data.hdrReferenceColor
									? { hdrReferenceColor: parsed.data.hdrReferenceColor }
									: {}),
								...(parsed.data.measurementMethod
									? { measurementMethod: parsed.data.measurementMethod }
									: {}),
								...(parsed.data.referencePreparation
									? { referencePreparation: parsed.data.referencePreparation }
									: {}),
								...(executionProfile ? { executionProfile } : {}),
							} as Prisma.InputJsonValue,
							// One row per (job, model, ordinal): a re-measure with the same
							// model is a NEW row, deliberately — model comparisons need both.
							triggerKey: labManualTriggerKey(
								encodingJobId,
								model,
								priorLabRuns + 1,
							),
						},
						select: { id: true },
					});
				},
				{ isolationLevel: proof !== null ? "ReadCommitted" : "Serializable" },
			);
			if ("denied" in result)
				return jsonError(409, watchRetryMessages[result.denied], {
					code: result.denied,
				});
			created = result;
		} catch (err) {
			if (err instanceof Error && err.message === "VMAF_AZURE_ACCOUNT_CHANGED")
				return jsonError(409, vmafAccountConflict);
			if (
				err instanceof Error &&
				["VMAF_ALREADY_ACTIVE", "VMAF_ENCODING_CHANGED"].includes(err.message)
			)
				return jsonError(
					409,
					"A measurement is active or the encoding state has changed; refresh before measuring again",
				);
			if (
				err &&
				typeof err === "object" &&
				"code" in err &&
				err.code === "P2034"
			)
				return jsonError(409, "A measurement for this job is already starting");
			// review-258 122-A1: two concurrent POSTs for the same (job, model)
			// both read N and both write N+1 — the loser's P2002 is a clean
			// "already starting", not a 500 (the auto trigger's sibling pattern).
			if (
				typeof err === "object" &&
				err !== null &&
				(err as { code?: string }).code === "P2002"
			) {
				return jsonError(409, "A measurement for this job is already starting");
			}
			throw err;
		}
		try {
			await getVmafQueue().add(
				"vmaf",
				{ vmafJobId: created.id },
				{ jobId: created.id, removeOnComplete: 1000, removeOnFail: 1000 },
			);
		} catch (enqueueErr) {
			// A rejected Redis call can mean only the acknowledgement was
			// lost. Keep results if the worker already claimed the report.
			await ctx.prisma.vmafJob.updateMany({
				where: { id: created.id, status: "PENDING" },
				data: { status: "ERROR", error: "Enqueue failed — measure again" },
			});
			throw enqueueErr;
		}
		return NextResponse.json(
			{
				id: created.id,
				mode: "VOD",
				status: "PENDING",
				model: bandingOnly ? null : model,
				...(bandingOnly
					? { kind: "BANDING", detector: BANDING_DETECTOR_ID }
					: banding
						? { banding: true }
						: {}),
			},
			{ status: 201 },
		);
	} catch (err) {
		return routeError(err);
	}
}
