import {
	fileQcVideoTimelineSchema,
	standardFileQcProfileSchema,
	standardFileQcStageChecks,
} from "@bitovp/core";
import { z } from "zod";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import { isLowLevelAudio } from "./review-label";

// Never infer the relationship from matching object names or frame counts.
const provenance = z.object({
	target: z.object({
		orgId: z.uuid(),
		bucket: z.string().min(1),
		key: z.string().min(1),
		sha256: z.string().regex(/^[a-f0-9]{64}$/u),
	}),
});
export function matchReport(
	job: FileQcDetail,
	org: string,
	id: string,
	direction: FileQcDetail["direction"],
) {
	const target = provenance.safeParse(job?.provenance).data?.target;
	return (
		!!target &&
		z.uuid().safeParse(id).success &&
		target.orgId === org &&
		job.id === id &&
		job.direction === direction &&
		job.status === "FINISHED" &&
		job.mode !== "FAST_STRUCTURAL" &&
		job.bucket === target.bucket &&
		job.objectKey === target.key &&
		Array.isArray(job.findings)
	);
}
export function fileProof(job: FileQcDetail) {
	const sha256 = provenance.safeParse(job.provenance).data?.target.sha256;
	const size = Number(job.targetBytes);
	return sha256 &&
		Number.isSafeInteger(size) &&
		size > 0 &&
		String(size) === job.targetBytes
		? { size, sha256 }
		: null;
}

// Keep memory bounded for long-form masters. Never create an object URL until
// the last chunk has been verified against this side of this exact pair.
export async function verifiedLocalFile(
	file: Blob,
	expected: string,
	size: number,
	signal: AbortSignal,
	progress: (n: number) => void,
) {
	signal.throwIfAborted();
	if (file.size !== size || !Number.isSafeInteger(size) || size <= 0)
		return false;
	const { sha256 } = await import("@noble/hashes/sha2.js");
	const hash = sha256.create();
	try {
		const chunk = 1024 * 1024;
		let percent = 0;
		for (let from = 0; from < size; from += chunk) {
			signal.throwIfAborted();
			const bytes = await file.slice(from, from + chunk).arrayBuffer();
			signal.throwIfAborted();
			if (bytes.byteLength !== Math.min(chunk, size - from)) return false;
			hash.update(new Uint8Array(bytes));
			const n = Math.floor((100 * (from + bytes.byteLength)) / size);
			if (n > percent) {
				progress(n);
				percent = n;
			}
		}
		return (
			Array.from(hash.digest(), (b) => b.toString(16).padStart(2, "0")).join(
				"",
			) === expected
		);
	} finally {
		hash.destroy();
	}
}

const profile = z.object({
	rules: z.object({ standardProfile: standardFileQcProfileSchema }),
});
const interval = z
	.object({ startMs: z.int().nonnegative(), endMs: z.int().positive() })
	.refine((x) => x.startMs < x.endMs);
const counts = z.object({
	completed: z.literal(true),
	progress: z.object({ ended: z.literal(true) }),
	processErrors: z.object({ count: z.literal(0) }),
	decodeErrors: z.object({ count: z.literal(0) }),
	truncated: z
		.object({ intervals: z.literal(0), intervalEdges: z.literal(0) })
		.catchall(z.literal(0)),
});
const index = z.int().nonnegative();
const video = z.object({
	video: z
		.array(
			z.object({
				stream: index,
				black: z.array(interval),
				freeze: z.array(interval),
				openFreezeAtMs: z.null(),
				activeArea: z
					.object({
						version: z.literal(1),
						observations: z.int().nonnegative(),
					})
					.optional(),
				cropSampleCount: z.int().nonnegative().optional(),
			}),
		)
		.length(1),
});
const videoProbe = z.object({
	video: z.array(z.object({ index, attachedPicture: z.boolean() })),
});
const audioProbe = z.object({
	audio: z
		.array(
			z.object({
				index,
				skipAudioAnalysis: z.literal(false),
				isDolbyE: z.literal(false).nullable(),
			}),
		)
		.min(1),
});
const audio = z.object({
	audio: z
		.array(
			z.object({
				track: z.object({ stream: index, isDolbyE: z.literal(false) }),
				observedEndMs: z.int().positive(),
				openSilenceAtMs: z.null(),
				silence: z.array(interval),
			}),
		)
		.min(1),
});
type Check = number | null | "excluded";

// Historic full scans recorded crop samples before active-area receipts
// existed. An empty placeholder has neither, even if the scan exited cleanly.
export function videoIntervals(job: FileQcDetail) {
	const picture = videoProbe
		.safeParse(job.structuralProbe)
		.data?.video.filter((v) => !v.attachedPicture);
	const measured = video.safeParse(job.signalSummary).data?.video[0];
	return picture?.length === 1 && measured?.stream === picture[0]?.index
		? measured
		: undefined;
}

// The summary spans the entire scan even when findings are paginated.
// A jump needs a playable start, not the end of the whole black interval.
export function blackStarts(job: FileQcDetail, endMs: number): number[] {
	if (
		job.direction !== "INTAKE" ||
		!counts.safeParse(job.signalSummary).success ||
		!profile.safeParse(job.profileSnapshot).success
	)
		return [];
	const track = localTrack(job, endMs);
	const measured = videoIntervals(job);
	if (!track || !measured || track.index !== measured.stream) return [];
	return [
		...new Set(
			measured.black.map((x) => x.startMs).filter((x) => x < track.endMs),
		),
	].sort((a, b) => a - b);
}

const inputTracks = z.object({ audio: z.array(z.unknown()) });
const meter = z.object({
	audio: z
		.array(
			z.object({
				track: z.object({ stream: index, isDolbyE: z.literal(false) }),
				loudness: z
					.object({
						integratedCentiLufs: z.int().nullish(),
						truePeakCentiDbTp: z.int().nullish(),
						truePeakIsNegativeInfinity: z.boolean().optional(),
					})
					.nullish(),
			}),
		)
		.length(1),
});

// Short audio can have a true-peak measurement without any series samples.
// Count the original tracks before selecting a single track for display.
export function audioLevels(job: FileQcDetail) {
	if (
		(inputTracks.safeParse(job.structuralProbe).data?.audio.length ?? 0) > 1 ||
		(inputTracks.safeParse(job.signalSummary).data?.audio.length ?? 0) > 1
	)
		return "multiple";
	const source = audioProbe.safeParse(job.structuralProbe).data?.audio[0];
	const measured = meter.safeParse(job.signalSummary).data?.audio[0];
	return source && measured?.track.stream === source.index
		? measured.loudness
		: null;
}

export function fullPictureScan(job: FileQcDetail) {
	const standard = profile.safeParse(job.profileSnapshot).data?.rules
		.standardProfile;
	return (
		!!standard &&
		((job.direction === "OUTPUT" && !!job.fullRemediationScan) ||
			standardFileQcStageChecks(standard, job.direction).signalScan === "FULL")
	);
}

// "Excluded" describes the configured profile, never a clean measurement.
// A remediation scan can explicitly extend that policy, even on OUTPUT.
export function intervalCounts(job: FileQcDetail): [Check, Check, Check] {
	const standard = profile.safeParse(job.profileSnapshot).data?.rules
		.standardProfile;
	if (!standard || !job.signalSummary) return [null, null, null];
	const full = fullPictureScan(job);
	const summary = job.signalSummary;
	// Empty arrays are also emitted for a track whose presentation could not
	// be measured. Require the actual stream inventory and measurement receipts.
	const recorded = videoIntervals(job);
	const sources = audioProbe.safeParse(job.structuralProbe).data?.audio;
	const signals = audio.safeParse(summary).data?.audio;
	const indices = new Set(sources?.map((x) => x.index));
	const tracks =
		signals &&
		sources &&
		indices.size === sources.length &&
		signals.length === sources.length &&
		signals.every((s) => indices.delete(s.track.stream))
			? signals
			: undefined;
	const normal = counts.safeParse(summary).success;
	const value = (amount?: number): Check => {
		if (!full && !amount) return "excluded";
		return normal && amount !== undefined ? amount : null;
	};
	// Positive intervals stand on their own. An empty array only establishes
	// absence when there is independent evidence that the picture was scanned.
	const measuredPicture =
		(recorded?.activeArea?.observations ?? 0) > 0 ||
		(recorded?.cropSampleCount ?? 0) > 0;
	const videoCount = (n?: number) =>
		value(n || measuredPicture ? n : undefined);
	return [
		videoCount(recorded?.black.length),
		videoCount(recorded?.freeze.length),
		value(tracks?.reduce((n, a) => n + a.silence.length, 0)),
	];
}
const observed = z.object({
	observedVideoTimeline: z.object({
		frameCount: z.int().positive(),
		timeBase: z.object({ num: z.int().positive(), den: z.int().positive() }),
	}),
});
export function videoObservations(job: FileQcDetail) {
	return observed.safeParse(job.structuralProbe).data?.observedVideoTimeline;
}

const localVideo = z.object({
	container: z.object({ startMs: z.int().nullish() }),
	observedVideoTimeline: z.unknown().optional(),
	video: z
		.array(
			z.object({
				attachedPicture: z.literal(false),
				index: z.int().nonnegative(),
				startMs: z.int().nullish(),
				durationMs: z.int().positive().nullish(),
			}),
		)
		.length(1),
});
// Browser playback is relative to the first presented frame. QC findings use
// the container clock. Only map timed findings when both origins are known.
export function localTrack(job: FileQcDetail, durationMs: number | null) {
	const media = localVideo.safeParse(job.structuralProbe).data;
	const video = media?.video[0];
	if (!media || !video || !durationMs) return null;
	// An MKV may only declare container duration, including a longer audio tail.
	// The span through the last observed video timestamp is a conservative
	// playback bound. Never guess the unmeasured length of the final frame.
	let end = video.durationMs;
	if (end == null) {
		const clock = fileQcVideoTimelineSchema.safeParse(
			media.observedVideoTimeline,
		).data;
		if (!clock || clock.streamIndex !== video.index) return null;
		const span =
			((BigInt(clock.lastPts) - BigInt(clock.firstPts)) *
				BigInt(clock.timeBase.num) *
				1000n) /
			BigInt(clock.timeBase.den);
		if (span <= 0n || span > BigInt(Number.MAX_SAFE_INTEGER)) return null;
		end = Number(span);
	}
	return {
		endMs: Math.min(durationMs, end),
		index:
			media.container.startMs === 0 && video.startMs === 0 ? video.index : null,
	};
}

type Hint = "edges" | "middle" | "inside" | "still" | "quiet";
function timed(x: FileQcFindingItem): x is FileQcFindingItem & {
	startSec: number;
	endSec: number;
	streamIndex: number;
} {
	return (
		x.startSec !== null &&
		x.endSec !== null &&
		Number.isFinite(x.startSec) &&
		Number.isFinite(x.endSec) &&
		x.startSec >= 0 &&
		x.endSec > x.startSec &&
		x.streamIndex !== null &&
		Number.isSafeInteger(x.streamIndex) &&
		x.streamIndex >= 0
	);
}
/** Context for a human review only. Do not infer a fade, suppress a partial
 * overlap, or transfer an operator's waiver to the other side. */
export function blackContext(
	item: FileQcFindingItem,
	items: FileQcFindingItem[],
	durationMs: number | null,
): Hint[] {
	if (item.category !== "VIDEO_DEFECT" || !timed(item)) return [];
	const same = items
		.filter(timed)
		.filter(
			(row) =>
				row.category === "VIDEO_DEFECT" && row.streamIndex === item.streamIndex,
		);
	if (item.ruleId === "VIDEO_FREEZE") {
		return same.some(
			(row) =>
				row.ruleId === "VIDEO_BLACK" &&
				row.startSec <= item.startSec &&
				row.endSec >= item.endSec,
		)
			? ["inside"]
			: [];
	}
	if (item.ruleId !== "VIDEO_BLACK") return [];
	const hints: Hint[] = [
		item.startSec === 0 ||
		(durationMs !== null && Math.abs(item.endSec * 1000 - durationMs) <= 0.5)
			? "edges"
			: "middle",
	];
	if (
		same.some(
			(row) =>
				row.ruleId === "VIDEO_FREEZE" &&
				row.startSec >= item.startSec &&
				row.endSec <= item.endSec,
		)
	)
		hints.push("still");
	if (
		items.some(
			(row) =>
				timed(row) &&
				row.category === "AUDIO_DEFECT" &&
				row.ruleId === "AUDIO_SILENCE" &&
				!isLowLevelAudio(row) &&
				row.startSec < item.endSec &&
				row.endSec > item.startSec,
		)
	)
		hints.push("quiet");
	return hints;
}
