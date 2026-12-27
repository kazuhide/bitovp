import {
	BANDING_JOB_SCORING_VERSION,
	DEFAULT_VMAF_MODEL,
	HDR_LIBVMAF_REVISION,
	HDR_VMAF_MODELS,
	HDR_VMAF_SCORING_VERSION,
	hdrMeasurementSchema,
	isHdrVmafModel,
	publicLiveScoring,
	scoreLiveFrames,
	VMAF_FRAME_INDEX_SCORING_VERSION,
	vmafExecutionSchema,
	vmafModelNameSchema,
} from "@bitovp/core";
import { z } from "zod";
import type {
	QcJobDetail,
	VmafJobDetail,
	VmafJobListItem,
	VmafResultDetail,
} from "@/app/qc/vmaf-shared";
import { DEMO_VMAF_JOB_ID, DEMO_VOD_JOB_ID, demoVmafReport } from "./fixtures";

export const computeProfile = {
	id: "demo-cloud",
	label: "Demo cloud",
	provider: "AWS_BATCH",
	region: "ap-northeast-1",
	maxCostUsdPerHour: 1,
	timeoutSeconds: 3600,
	queueTimeoutSeconds: 1800,
	overheadUsd: 0,
	transferUsdPerGiB: 0,
};

export const measurement = z
	.strictObject({
		encodingJobId: z.uuid(),
		kind: z.literal("BANDING").optional(),
		banding: z.boolean().optional(),
		model: vmafModelNameSchema
			.max(80)
			.refine((name) => name.startsWith("vmaf_") || isHdrVmafModel(name))
			.optional(),
		execution: vmafExecutionSchema.default({
			backend: "LOCAL",
			localMode: "CPU",
		}),
		source: z.enum(["QC_MIRROR", "OUTPUT_MP4", "OUTPUT_HLS"]).optional(),
		psnr: z.boolean().optional(),
		hdrReferenceColor: z.literal("P3_D65_PQ_RGB_FULL").optional(),
		measurementMethod: z.literal("FRAME_INDEX_BT709_10BIT").optional(),
	})
	.refine((m) => {
		const cloud = m.execution.backend === "CLOUD";
		const hdr = isHdrVmafModel(m.model ?? "");
		if (m.kind && (m.model || m.psnr !== undefined)) return false;
		if (hdr)
			return (
				m.source === "OUTPUT_HLS" &&
				m.execution.backend === "LOCAL" &&
				m.execution.localMode === "CPU" &&
				!m.psnr &&
				!m.measurementMethod
			);
		if (m.source === "OUTPUT_HLS" || m.hdrReferenceColor) return false;
		if (
			m.execution.backend === "CLOUD" &&
			(m.kind || m.banding || m.execution.profileId !== computeProfile.id)
		)
			return false;
		return !m.measurementMethod || (cloud && m.source === "OUTPUT_MP4");
	});

// Persist requests only. Derive scores, distributions and plots on demand.
export const reportJob = z.strictObject({
	id: z.uuid(),
	createdAt: z.number(),
	canceledAt: z.number().optional(),
	variation: z.number().min(0).max(4),
	request: z.union([measurement, z.strictObject({ channelId: z.uuid() })]),
});
export type ReportJob = z.infer<typeof reportJob>;
export function initialReports(now: number): ReportJob[] {
	return [DEMO_VMAF_JOB_ID, "de000002-0000-4000-8000-000000000702"].map(
		(id, i) => ({
			id,
			createdAt: now - (12 + i) * 60000,
			variation: i * 2,
			request: measurement.parse({
				encodingJobId: DEMO_VOD_JOB_ID,
				model: "vmaf_v0.6.1",
				banding: true,
			}),
		}),
	);
}

function hdrEvidence(
	model: (typeof HDR_VMAF_MODELS)[number],
	fps: number,
	height: number,
	p3: boolean,
) {
	const input = {
		width: 1920,
		height: 1080,
		pixelFormat: "yuv420p10le",
		bitDepth: 10,
		range: "limited",
		primaries: "bt2020",
		transfer: "smpte2084",
		matrix: "bt2020nc",
		frameRate: `${fps}/1`,
		attributeSource: "STREAM_METADATA",
	};
	return hdrMeasurementSchema.parse({
		version: 1,
		method: "HDR_VMAF_PQ_ICTCP_16",
		scope: "HDR_BASE_LAYER",
		dolbyRpuApplied: false,
		model: model.id,
		modelSha256: model.sha256,
		libvmafRevision: HDR_LIBVMAF_REVISION,
		normalization: "ZIMG_BT2020_PQ_YUV444_16",
		comparison: "LIMITED_BT2020_PQ_ICTCP420_16_DISPLAY2160",
		reference: p3
			? {
					...input,
					pixelFormat: "rgb48le",
					bitDepth: 16,
					range: "full",
					primaries: "smpte432",
					matrix: "gbr",
					attributeSource: "P3_D65_PQ_RGB_FULL",
				}
			: input,
		distorted: { ...input, height, width: (height * 16) / 9 },
		frameCount: 10 * fps,
	});
}

export function reportStatus(job: ReportJob, stage: 0 | 1 | 2) {
	return job.canceledAt !== undefined
		? "ERROR"
		: (["PENDING", "RUNNING", "FINISHED"] as const)[stage];
}

export function reportDetail(job: ReportJob, stage: 0 | 1 | 2): QcJobDetail {
	const { id, createdAt, request } = job;
	const vod = "encodingJobId" in request ? request : null;
	const model = vod?.model ?? DEFAULT_VMAF_MODEL;
	const execution = vod?.execution ?? { backend: "LOCAL", localMode: "AUTO" };
	const hdr = HDR_VMAF_MODELS.find((entry) => entry.id === model);
	const fps = model.includes("_hfr_") ? 60 : 24;
	const { results, ...sample } = demoVmafReport(createdAt, job.variation, fps);
	const status = reportStatus(job, stage);
	const ready = status === "FINISHED" ? results : [];
	const base = {
		...sample,
		id,
		status,
		execution,
		model,
		mode: vod ? ("VOD" as const) : ("LIVE" as const),
		encodingJobId: vod?.encodingJobId ?? null,
		encodingName: !vod
			? null
			: id === DEMO_VMAF_JOB_ID
				? sample.encodingName
				: `Illustrative quality report · ${id.slice(0, 8)}`,
		error: status === "ERROR" ? "Canceled" : null,
		createdAt: new Date(createdAt).toISOString(),
		updatedAt: new Date(
			job.canceledAt ?? createdAt + ([0, 800, 1800] as const)[stage],
		).toISOString(),
		doneUnits:
			status === "FINISHED" ? results.length : status === "RUNNING" ? 1 : 0,
	} as const;
	if (vod?.kind === "BANDING")
		return {
			...base,
			kind: "BANDING",
			detector: "CAMBI",
			model: null,
			reference: null,
			scoringVersion: BANDING_JOB_SCORING_VERSION,
			results: ready.map(
				({
					id,
					renditionRef,
					pooled,
					bandingPreview,
					bandingExecution,
					bandingAssessment,
					bandingFrames,
					bandingFrameCount,
				}) => ({
					id,
					renditionRef,
					pooled: { banding: pooled.banding },
					bandingPreview,
					bandingExecution,
					bandingAssessment,
					bandingFrames,
					bandingFrameCount,
				}),
			),
		};
	const auto = execution.backend === "LOCAL" && execution.localMode === "AUTO";
	const psnr = !hdr && vod?.psnr !== false;
	const banding = vod?.banding === true;
	const detail: VmafJobDetail = {
		...base,
		banding,
		scoringVersion: hdr
			? HDR_VMAF_SCORING_VERSION
			: vod?.measurementMethod
				? VMAF_FRAME_INDEX_SCORING_VERSION
				: sample.scoringVersion,
		results: ready.map((row): VmafResultDetail => {
			const {
				localExecution,
				pooled,
				frames,
				bandingPreview,
				bandingExecution,
				bandingAssessment,
				bandingFrames,
				bandingFrameCount,
				...result
			} = row;
			const { psnr: psnrScores, banding: bandingScores, ...scores } = pooled;
			return {
				...result,
				...(execution.backend === "LOCAL"
					? {
							localExecution: {
								...localExecution,
								...(auto
									? {
											selection: { requested: "AUTO" as const },
											requestedDecode: "auto" as const,
											decode: {
												reference: { backend: "cuda" as const },
												distorted: { backend: "cuda" as const },
											},
										}
									: {}),
								scoring: { ...localExecution.scoring, model },
							},
						}
					: {}),
				...(hdr
					? {
							hdrMeasurement: hdrEvidence(
								hdr,
								fps,
								row.renditionRef.height,
								!!vod?.hdrReferenceColor,
							),
						}
					: {}),
				...(vod
					? {}
					: {
							comparison: { ...row.comparison, pairs: {} },
							live: {
								offset: 0,
								confidence: 1,
								lowConfidence: false,
								fps,
								sourceFrames: row.frameCount,
								distortedFrames: row.frameCount,
								coarseOffset: 0,
								drift: {
									detected: false,
									maxDriftFrames: 0,
									perSegmentOffsets: [0],
								},
								loopMap: [
									{ outputFrameStart: 0, sourceFrameStart: 0, loopIndex: 0 },
								],
							},
						}),
				...(banding
					? {
							bandingPreview,
							bandingExecution,
							bandingAssessment,
							bandingFrames,
							bandingFrameCount,
						}
					: {}),
				pooled: {
					...scores,
					...(psnr ? { psnr: psnrScores } : {}),
					...(banding ? { banding: bandingScores } : {}),
				},
				frames: psnr ? frames : frames.map(({ psnr: _, ...frame }) => frame),
			};
		}),
	};
	// Illustrative captures have one aligned sample for each position.
	if (!vod)
		detail.liveResults = detail.results.map((row) => {
			const all = row.frames.map(() => true);
			const { scoring } = scoreLiveFrames({
				frames: row.frames,
				stride: 1,
				masked: row.frames.map(() => false),
				aligned: all,
				window: {
					comparable: true,
					disjoint: false,
					include: all,
					commonSeconds: row.frameCount / fps,
					reasons: [],
				},
			});
			return {
				...row,
				scoring: publicLiveScoring(scoring),
				diagnosticFrameCount: row.frameCount,
				diagnosticFrames: row.frames.map((frame) => ({
					...frame,
					included: true,
					reason: "included" as const,
				})),
			};
		});
	return detail;
}

export function reportSummary(report: QcJobDetail): VmafJobListItem {
	const { results, kind, liveResults, ...summary } = report;
	return {
		...summary,
		...(liveResults
			? {
					liveResults: liveResults.map(({ renditionRef, pooled, scoring }) => ({
						label: renditionRef.label ?? "",
						mean: pooled?.mean ?? null,
						scoring,
					})),
				}
			: {}),
		...(kind === "BANDING" ? { kind, detector: "CAMBI" } : {}),
		renditionMeans: results.flatMap(({ pooled, renditionRef }) =>
			"mean" in pooled
				? [{ label: renditionRef.label ?? "", mean: pooled.mean }]
				: [],
		),
		renditionBanding: results.flatMap(({ pooled, renditionRef }) =>
			pooled.banding
				? [
						{
							label: renditionRef.label ?? "",
							mean: pooled.banding.mean,
							max: pooled.banding.max,
						},
					]
				: [],
		),
	};
}

export function reportCsv(report: QcJobDetail) {
	const csv = [
		"Illustrative demo scores; not measured results",
		"height,bitrate,frame,vmaf,psnr,cambi",
	];
	for (const result of report.results) {
		const { height, bitrate } = result.renditionRef;
		const scores = "frames" in result ? result.frames : [];
		for (
			let index = 0;
			index < Math.max(scores.length, result.bandingFrames?.length ?? 0);
			index++
		) {
			const frame = scores[index];
			csv.push(
				[
					height,
					bitrate,
					index,
					frame?.vmaf,
					frame?.psnr,
					result.bandingFrames?.[index]?.cambi,
				].join(","),
			);
		}
	}
	return new Response(`${csv.join("\n")}\n`, {
		headers: { "content-type": "text/csv" },
	});
}
