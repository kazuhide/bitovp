import "server-only";
import {
	hdrMeasurementOf,
	localVmafExecutionOf,
	publicHlsQcEvidenceOf,
	referencePreparationOf,
} from "@bitovp/core";
import {
	type RenditionRef,
	renditionLabel,
	VMAF_STATUSES,
} from "@/app/qc/vmaf-shared";
import { hasBanding, isBandingOnly } from "@/lib/qc-kind";
import {
	bandingAssessmentOf,
	bandingExecutionOf,
	bandingPooledOf,
} from "./banding-public";
import {
	measuredRendition,
	measurementOf,
	publicClock,
	rowReference,
	sampleCheck,
} from "./vmaf-comparison";
import {
	iterateBandingFrames,
	iterateFrames,
	scanVmafFrames,
} from "./vmaf-frames";

import {
	type LiveScoreReader,
	type LiveScoreSummary,
	liveScoreReader,
} from "./vmaf-live-scoring";

type ExportJob = {
	id: string;
	mode?: string;
	status?: string;
	model: string;
	params?: unknown;
	results: {
		id: string;
		renditionRef: unknown;
		provenance?: unknown;
		pooled?: unknown;
	}[];
};
type ReadBlob = (id: string, signal: AbortSignal) => Promise<Uint8Array | null>;

function csvCell(value: string): string {
	const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
	return /[",\n\r]/.test(guarded)
		? `"${guarded.replace(/"/g, '""')}"`
		: guarded;
}

const liveColumns =
	"status,included,reason,diagnosticVmaf,diagnosticPsnr,totalFrames,scoredFrames,includedFrames,sampledOutFrames,missingFrames,stride,commonSeconds,issues";
function liveCells(
	scoring: LiveScoreSummary,
	frame?: ReturnType<LiveScoreReader["diagnostic"]>,
) {
	const count = scoring.version === 1 ? scoring : undefined;
	return (
		"," +
		[
			scoring.status,
			frame?.included ?? "",
			frame?.reason ?? "",
			frame?.vmaf ?? "",
			frame?.psnr ?? "",
			count?.total ?? "",
			count?.scored ?? "",
			count?.included ?? "",
			count?.sampledOut ?? "",
			count?.missing ?? "",
			count?.stride ?? "",
			count?.commonSeconds ?? "",
			csvCell(scoring.issues.join("|")),
		].join(",")
	);
}

const indent = (value: unknown, spaces: number) =>
	JSON.stringify(value, null, 2).replace(/^/gm, " ".repeat(spaces));

async function* fragments(
	job: ExportJob,
	format: "csv" | "json",
	readBlob: ReadBlob,
	signal: AbortSignal,
): AsyncGenerator<string> {
	const bandingOnly = isBandingOnly(job.params);
	const banding = hasBanding(job.params);
	const live = job.mode === "LIVE" && !bandingOnly;
	const jobStatus = VMAF_STATUSES.find((status) => status === job.status);
	const withReference =
		!bandingOnly && job.results.some((row) => measurementOf(row));
	const hdr =
		!bandingOnly &&
		job.results.some((result) => hdrMeasurementOf(result.provenance));
	if (format === "csv")
		yield `rendition,frameNum,vmaf,psnr${banding ? ",timestampSeconds,durationSeconds,cambi,computedCambi,cpu_reference_cambi,metric" : ""}${hdr ? ",hdrMethod,hdrComparison,hdrReferenceTransfer,hdrDistortedTransfer,hlgDisplayPeakNits,modelSha256" : ""}${withReference ? ",referenceWidth,referenceHeight,referenceFps,frameCenterSeconds" : ""}${live ? `,${liveColumns},resultId,jobStatus` : ""}`;
	else
		yield `${JSON.stringify({ vmafJobId: job.id, model: bandingOnly ? null : job.model, ...(live && { jobStatus: jobStatus ?? null }), ...(bandingOnly ? { kind: "BANDING", detector: "CAMBI" } : banding ? { banding: true } : {}) }, null, 2).slice(0, -2)},\n  "renditions": [`;
	for (const [index, result] of job.results.entries()) {
		signal.throwIfAborted();
		const source = await readBlob(result.id, signal);
		signal.throwIfAborted();
		const ref = measuredRendition(result, result.renditionRef as RenditionRef);
		const reference = withReference ? rowReference(job, result) : null;
		const measurement = withReference ? measurementOf(result) : null;
		const check = sampleCheck(measurement);
		const reader = live
			? liveScoreReader(result.pooled, source, jobStatus)
			: undefined;
		if (source && (measurement?.clock || reader)) {
			// Verify every sample before emitting the first timestamp. Keep the
			// same memory bound as chart reads and preserve raw scores on mismatch.
			for await (const frame of scanVmafFrames(source, signal, reader)) {
				check.observe(frame.frameNum);
			}
		}
		reader?.finish();
		const blob = reader?.diagnosticFrameCount === null ? null : source;
		const scoring = reader?.summary();
		const clock = check.valid() ? publicClock(measurement) : null;
		const label = renditionLabel(ref, index);
		const csvLabel = format === "csv" ? csvCell(label) : "";
		const liveSuffix =
			live && format === "csv"
				? `,${csvCell(result.id)},${jobStatus ?? ""}`
				: "";
		const hdrMeasurement = !bandingOnly && hdrMeasurementOf(result.provenance);
		const hlsSource = publicHlsQcEvidenceOf(result.provenance);
		const hdrCells = hdr
			? hdrMeasurement
				? `,${hdrMeasurement.method},${hdrMeasurement.comparison},${hdrMeasurement.reference.transfer},${hdrMeasurement.distorted.transfer},${hdrMeasurement.hlgReferenceDisplay?.peakNits ?? ""},${hdrMeasurement.modelSha256}`
				: ",,,,,,"
			: "";
		if (format === "json") {
			const localExecution =
				!bandingOnly && localVmafExecutionOf(result.provenance);
			const referencePreparation =
				!bandingOnly && referencePreparationOf(result.provenance);
			const bandingExecution = banding && bandingExecutionOf(result.provenance);
			const pooled = banding && bandingPooledOf(result.pooled);
			const assessment = banding && bandingAssessmentOf(result.pooled);
			yield `${index ? ",\n" : "\n"}${indent({ id: result.id, label, renditionRef: ref, ...(reader && { live: reader.alignment, scoring, pooled: reader.pooled, diagnosticPooled: reader.diagnosticPooled, diagnosticFrameCount: reader.diagnosticFrameCount }), ...(withReference ? { reference } : {}), ...(localExecution ? { localExecution } : {}), ...(referencePreparation ? { referencePreparation } : {}), ...(hdrMeasurement ? { hdrMeasurement } : {}), ...(hlsSource ? { hlsSource } : {}), ...(bandingExecution ? { bandingExecution } : {}), ...(pooled ? { banding: pooled } : {}), ...(assessment ? { bandingAssessment: assessment } : {}) }, 4).slice(0, -6)},\n      "${bandingOnly ? "bandingFrames" : "frames"}": [`;
		}
		let first = true;
		if (blob && !bandingOnly)
			for await (const frame of iterateFrames(blob, signal)) {
				const decision = reader?.diagnostic(frame);
				const frameNum = decision ? decision.frameNum : frame.frameNum;
				const frameCenterSeconds =
					clock &&
					frameNum != null &&
					frameNum >= 0 &&
					frameNum < clock.frameCount
						? clock.startSeconds + (frameNum + 0.5) / clock.fps
						: null;
				const accepted = !decision || decision.included === true;
				if (format === "csv") {
					yield `\n${csvLabel},${frameNum ?? ""},${accepted ? frame.vmaf : ""},${accepted && typeof frame.psnr === "number" ? frame.psnr : ""}${banding ? ",,,,,,VMAF" : ""}${hdrCells}${withReference ? `,${reference?.width ?? ""},${reference?.height ?? ""},${reference?.fps ?? ""},${frameCenterSeconds ?? ""}` : ""}${scoring ? liveCells(scoring, decision) : ""}${liveSuffix}`;
				} else if (accepted) {
					const sample = decision ?? frame;
					yield `${first ? "\n" : ",\n"}${indent(withReference ? { ...sample, frameCenterSeconds } : sample, 8)}`;
				} else continue;
				first = false;
			}
		if (reader && scoring) {
			if (format === "json") {
				yield `${first ? "" : "\n      "}],\n      "diagnosticFrames": [`;
				first = true;
				if (blob)
					for await (const frame of iterateFrames(blob, signal)) {
						yield `${first ? "\n" : ",\n"}${indent(reader.diagnostic(frame), 8)}`;
						first = false;
					}
			} else if (first) {
				// An empty Live diagnostic still needs its reason. No frame number
				// or scores are invented for this metadata-only record.
				yield `\n${csvLabel},,,${banding ? ",,,,,,VMAF" : ""}${hdrCells}${withReference ? ",,,," : ""}${liveCells(scoring)}${liveSuffix}`;
			}
		}
		if (banding) {
			if (!bandingOnly && format === "json")
				yield `${first ? "" : "\n      "}],\n      "bandingFrames": [`;
			first = true;
			if (blob)
				for await (const frame of iterateBandingFrames(blob, signal)) {
					if (format === "csv")
						yield `\n${csvLabel},${frame.frameNum},,,${frame.timestampSeconds},${frame.durationSeconds},${frame.cambi},${frame.computedCambi ?? ""},${frame.cpuReferenceCambi ?? ""},CAMBI${hdrCells}${withReference ? ",,,," : ""}${live ? ",".repeat(liveColumns.split(",").length) : ""}${liveSuffix}`;
					else yield `${first ? "\n" : ",\n"}${indent(frame, 8)}`;
					first = false;
				}
		}
		if (format === "json") yield `${first ? "" : "\n      "}]\n    }`;
	}
	if (format === "json") yield `${job.results.length ? "\n  " : ""}]\n}`;
}

async function* encodeChunks(parts: AsyncIterable<string>) {
	const encoder = new TextEncoder();
	let chunk = new Uint8Array(65_536);
	let used = 0;
	for await (const part of parts) {
		const bytes = encoder.encode(part);
		for (let offset = 0; offset < bytes.length; ) {
			const length = Math.min(chunk.length - used, bytes.length - offset);
			chunk.set(bytes.subarray(offset, offset + length), used);
			used += length;
			offset += length;
			if (used === chunk.length) {
				yield chunk;
				chunk = new Uint8Array(65_536);
				used = 0;
			}
		}
	}
	if (used) yield chunk.subarray(0, used);
}

/** No queued output or later result fetches while a download is not being read. */
export function vmafExportStream(
	job: ExportJob,
	format: "csv" | "json",
	readBlob: ReadBlob,
	requestSignal: AbortSignal,
): ReadableStream<Uint8Array> {
	const controller = new AbortController();
	const signal = AbortSignal.any([requestSignal, controller.signal]);
	const iterator = encodeChunks(fragments(job, format, readBlob, signal));
	return new ReadableStream(
		{
			async pull(stream) {
				try {
					signal.throwIfAborted();
					const next = await iterator.next();
					if (next.done) stream.close();
					else stream.enqueue(next.value);
				} catch (error) {
					controller.abort(error);
					stream.error(error);
					await iterator.return(undefined);
				}
			},
			async cancel(reason) {
				controller.abort(reason);
				await iterator.return(undefined);
			},
		},
		{ highWaterMark: 0 },
	);
}
