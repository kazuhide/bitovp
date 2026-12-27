import type { ObjectVersion } from "@bitovp/storage";
import type { ProcessRunner } from "../feeder/supervisor";
import type { CapturedClip, CaptureSelection } from "./live-capture";

/** Persisted only with the internal provenance, never in the public score. */
export type CapturedObject = ObjectVersion & {
	key: string;
	/** Absent on the fMP4 initialization object. */
	number?: number;
	lastModified?: string;
	bytes: number;
	fetchedAt: string;
	ptsStartSec?: number;
	ptsEndSec?: number;
};

/** All intervals are half-open. Presentation seconds are NOT wall clock time. */
export type CaptureTiming = {
	requestedAt?: string;
	programOriginMs?: number;
	startedAt: string;
	completedAt: string;
	versionVerified: boolean;
	/** Picture count before conforming the decoded clip to the scoring grid. */
	decodedFrames?: number;
	/** A source PTS does not occupy its original ordinal on that grid. */
	cadenceChanged?: boolean;
	/** First retained picture PTS and first excluded successor PTS on the shared clock. */
	completePictures?: { start: number; end: number };
	ptsStartSec?: number;
	ptsEndSec?: number;
	/** Translate raw media PTS into the shared presentation clock. */
	presentationShiftSec?: number;
	commonStartSec?: number;
	commonEndSec?: number;
	commonDurationSec: number;
	retainedShare: number;
	comparable: boolean;
	disjoint: boolean;
	reasons: string[];
};

export type CaptureProbe = {
	runner: Pick<ProcessRunner, "run">;
	ffprobePath: string;
	signatureFps?: number;
};

function numeric(value: unknown) {
	if (typeof value === "number") return value;
	if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value))
		return Number(value);
	return Number.NaN;
}

/**
 * Read presentation timestamps, not decode order, inferred PTS or a frame count
 * divided by a nominal rate. Packet offsets refer to the concatenated file and
 * assign each decoded frame to an actual object, even for reordered B frames.
 */
export async function measurePresentation(
	clip: CapturedClip,
	probe: CaptureProbe,
) {
	const run = await probe.runner.run(probe.ffprobePath, [
		"-v",
		"error",
		"-protocol_whitelist",
		"file",
		"-select_streams",
		"v:0",
		"-show_frames",
		"-show_entries",
		"frame=pts_time,pkt_pos,duration_time,pkt_duration_time",
		"-of",
		"json",
		clip.clipPath,
	]);
	const timing = clip.selection.timing;
	if (run.code !== 0 || run.stderr.trim()) {
		timing.reasons.push("capture-decode-error");
		return;
	}
	let frames: unknown;
	try {
		frames = JSON.parse(run.stdout)?.frames;
	} catch {
		frames = undefined;
	}
	if (!Array.isArray(frames) || !frames.length) {
		timing.reasons.push("capture-pts-unknown");
		return;
	}
	let index = 0;
	let offset = 0;
	let previous: number | undefined;
	let end: number | undefined;
	let first: number | undefined;
	let cadenceChanged = false;
	const intervals = new Float64Array(2 * frames.length);
	for (const [ordinal, frame] of frames.entries()) {
		const start = numeric(frame?.pts_time);
		const duration = numeric(frame?.duration_time ?? frame?.pkt_duration_time);
		const pos = numeric(frame?.pkt_pos);
		if (
			!Number.isFinite(start) ||
			!Number.isFinite(duration) ||
			duration <= 0 ||
			!Number.isSafeInteger(pos) ||
			pos < offset
		) {
			timing.reasons.push("capture-pts-unknown");
			return;
		}
		let part = clip.objects[index];
		while (part && pos >= offset + part.bytes) {
			offset += part.bytes;
			part = clip.objects[++index];
		}
		if (!part || part.number === undefined) {
			timing.reasons.push("capture-pts-unknown");
			return;
		}
		// Allow container timebase quantization (one MPEG-TS tick at 90 kHz)
		// plus six-place ffprobe rounding. Never bridge a dropped video frame.
		if (previous !== undefined && start <= previous) {
			timing.reasons.push("capture-pts-rewind");
			return;
		}
		if (end !== undefined && Math.abs(start - end) > 0.00002) {
			timing.reasons.push("capture-pts-gap");
			return;
		}
		// FFmpeg rebases PTS before rounding to the nearest output slot.
		// A drop and a repeat can cancel out in the total frame count.
		// Treat a tie within ffprobe's decimal precision as uncertain.
		first ??= start;
		const fps = probe.signatureFps;
		if (
			fps !== undefined &&
			Math.abs((start - first) * fps - ordinal) >= 0.5 - 0.000002 * fps
		)
			cadenceChanged = true;
		previous = start;
		end = start + duration;
		intervals[2 * ordinal] = start;
		intervals[2 * ordinal + 1] = end;
		part.ptsStartSec ??= start;
		part.ptsEndSec = end;
	}
	const media = clip.objects.filter((o) => o.number !== undefined);
	if (!media.length || media.some((o) => o.ptsStartSec === undefined)) {
		timing.reasons.push("capture-pts-incomplete");
		return;
	}
	timing.ptsStartSec = media[0]?.ptsStartSec;
	timing.ptsEndSec = end;
	timing.decodedFrames = frames.length;
	clip.decodedIntervals = intervals;
	if (cadenceChanged) timing.cadenceChanged = true;
}

/** A manifest can further restrict the contiguous, measured video run. */
export type CaptureCoverage = {
	/** Wall time of raw PTS zero. Derived from the selected manifest epoch. */
	programOriginMs?: number;
	latestProgramOriginMs?: number;
	empty?: boolean;
	start?: number;
	end?: number;
	presentationShiftSec?: number;
	epochs: Map<string, string>;
};

export function sealCaptureTiming(
	results: Map<string, CapturedClip | Error>,
	coverage: Map<string, CaptureCoverage>,
) {
	const reasons = new Set<string>();
	const epochs = new Map<string, string>();
	// HLS renditions can start their local clocks at different program
	// instants. Use one broadcast origin while preserving the DASH epoch.
	let programEpochMs = Infinity;
	for (const [key, clip] of results) {
		if (clip instanceof Error) continue;
		const origin = clip.selection.timing.programOriginMs;
		if (origin !== undefined)
			programEpochMs = Math.min(
				programEpochMs,
				origin - (coverage.get(key)?.presentationShiftSec ?? 0) * 1000,
			);
	}
	let start = -Infinity;
	let end = Infinity;
	for (const [key, clip] of results) {
		if (clip instanceof Error) {
			reasons.add("capture-incomplete");
			continue;
		}
		const t = clip.selection.timing;
		if (coverage.get(key)?.empty) reasons.add("capture-hls-gap");
		for (const reason of t.reasons) reasons.add(reason);
		if (!t.versionVerified) reasons.add("capture-version-unknown");
		if (clip.selection.mode !== "window") reasons.add("capture-tail-fallback");
		if (!clip.selection.contiguous) reasons.add("capture-sequence-gap");
		if (t.ptsStartSec === undefined || t.ptsEndSec === undefined) {
			reasons.add("capture-pts-unknown");
			continue;
		}
		const bound = coverage.get(key);
		for (const [manifest, epoch] of bound?.epochs ?? []) {
			if (epochs.has(manifest) && epochs.get(manifest) !== epoch)
				reasons.add("capture-epoch-mismatch");
			epochs.set(manifest, epoch);
		}
		const shift =
			t.programOriginMs !== undefined
				? (t.programOriginMs - programEpochMs) / 1000
				: (bound?.presentationShiftSec ?? 0);
		if (shift) t.presentationShiftSec = shift;
		start = Math.max(
			start,
			Math.max(t.ptsStartSec, bound?.start ?? -Infinity) + shift,
		);
		end = Math.min(end, Math.min(t.ptsEndSec, bound?.end ?? Infinity) + shift);
	}
	// Missing version or wall-clock evidence cannot turn non-overlapping
	// presentation intervals back into a usable full-window estimate.
	const disjoint =
		reasons.has("capture-hls-gap") ||
		reasons.has("capture-hls-unmapped") ||
		reasons.has("capture-dash-unmapped") ||
		reasons.has("capture-manifest-unmapped") ||
		end <= start;
	if (disjoint) reasons.add("capture-disjoint");
	for (const clip of results.values()) {
		if (clip instanceof Error) continue;
		const t = clip.selection.timing;
		const intervals = clip.decodedIntervals;
		delete clip.decodedIntervals;
		t.reasons = [...reasons];
		t.disjoint = disjoint;
		if (!disjoint && t.ptsStartSec !== undefined && t.ptsEndSec !== undefined) {
			clip.alignmentWindow = { start, end };
			// After frame-rate conversion a slot inside the admitted interval
			// may still show a picture that began before it (or ends after it).
			// Restrict both alignment and scoring on the original timeline too.
			if (intervals) {
				const shift = t.presentationShiftSec ?? 0;
				let left = 0;
				let right = intervals.length;
				while (
					left < right &&
					(intervals[left] as number) + shift < start - 0.000002
				)
					left += 2;
				while (
					right > left &&
					(intervals[right - 1] as number) + shift > end + 0.000002
				)
					right -= 2;
				if (left > 0 || right < intervals.length)
					t.completePictures =
						left === right
							? { start: end, end }
							: {
									start: (intervals[left] as number) + shift,
									// fps changes pictures at the next input PTS. Its
									// rounded packet duration need not end on that tick.
									end:
										right < intervals.length
											? (intervals[right] as number) + shift
											: t.ptsEndSec + shift,
								};
			}
		}
		if (
			!reasons.size &&
			t.ptsStartSec !== undefined &&
			t.ptsEndSec !== undefined
		) {
			t.commonStartSec = start;
			t.commonEndSec = end;
			t.commonDurationSec = end - start;
			// A translated time origin can round an exact full interval just
			// above one. Preserve the clock in the public, bounded projection.
			t.retainedShare = Math.min(
				1,
				(end - start) / (t.ptsEndSec - t.ptsStartSec),
			);
			t.comparable = true;
		}
	}
}

/** Map a measured presentation interval to complete signature-grid frames. */
function gridRange(
	t: CaptureTiming,
	startSec: number,
	endSec: number,
	fps: number,
	frames: number,
) {
	if (
		t.ptsStartSec === undefined ||
		t.ptsEndSec === undefined ||
		!Number.isFinite(fps) ||
		fps <= 0 ||
		Math.abs((t.ptsEndSec - t.ptsStartSec) * fps - frames) > 0.501
	)
		return null;
	const origin = t.ptsStartSec + (t.presentationShiftSec ?? 0);
	// Whole output slots must fit in the admitted clock interval. Separately
	// project the original pictures using the fps filter's nearest rounding
	// after PTS rebasing. Rounding the original start up (or end down) again
	// can hide a whole picture, e.g. a 40 ms PTS is slot 1 at 30 fps.
	const epsilon = 0.000002;
	const pictures = t.completePictures;
	// At an ambiguous half tick use the later first and earlier last
	// boundary. ffprobe reports only six decimal places.
	const first = pictures
		? Math.floor((pictures.start - origin + epsilon) * fps + 0.5)
		: 0;
	const after = pictures
		? Math.floor((pictures.end - origin - epsilon) * fps + 0.5)
		: frames;
	return {
		start: Math.max(0, first, Math.ceil((startSec - origin - epsilon) * fps)),
		end: Math.min(frames, after, Math.floor((endSec - origin + epsilon) * fps)),
	};
}

/** A frame is eligible only when its entire signature-grid interval is shared. */
export function liveCaptureMask(
	selection: CaptureSelection,
	fps: number,
	distortedFrames: number,
) {
	const t = selection.timing;
	const include = new Array<boolean>(distortedFrames).fill(false);
	const reasons = t ? [...t.reasons] : ["capture-timing-unknown"];
	// Keep the verified media interval. Conforming this particular row
	// can still conceal defects, so it is a reference value only.
	if (
		t?.cadenceChanged ||
		(t?.decodedFrames !== undefined && t.decodedFrames !== distortedFrames)
	)
		reasons.push("capture-frame-rate-conversion");
	if (
		t?.comparable &&
		t.commonStartSec !== undefined &&
		t.commonEndSec !== undefined
	) {
		const range = gridRange(
			t,
			t.commonStartSec,
			t.commonEndSec,
			fps,
			distortedFrames,
		);
		if (!range) reasons.push("capture-grid-mismatch");
		else if (range.end <= range.start)
			reasons.push("capture-no-complete-frame");
		else include.fill(true, range.start, range.end);
	}
	const comparable = include.some(Boolean);
	return {
		comparable,
		// A measured interval without a usable grid must not fall through to
		// the diagnostic path which intentionally retains the full window.
		disjoint:
			t?.disjoint === true ||
			reasons.includes("capture-attempt-clock-unknown") ||
			(t?.comparable === true && !comparable),
		include,
		reasons,
	};
}

/** Match only frames in the retained presentation interval. Preserve original
 * output indices so loop offsets, the reference build and the stored mask agree. */
export function liveAlignmentGrid(
	clip: CapturedClip,
	fps: number,
	frames: number,
) {
	const timing = clip.selection.timing;
	const bounds = clip.alignmentWindow;
	const empty = { activeRange: { start: 0, end: 0 }, boundaries: [] };
	if (timing.disjoint) return empty;
	if (!bounds || timing.ptsStartSec === undefined)
		return { activeRange: { start: 0, end: frames } };
	// Keep proven restrictions even when other evidence blocks comparison.
	const range = gridRange(timing, bounds.start, bounds.end, fps, frames);
	if (!range || range.end <= range.start) return empty;
	const { start, end } = range;
	const origin = timing.ptsStartSec;
	const boundaries = clip.objects.flatMap((object) => {
		if (object.ptsStartSec === undefined) return [];
		const i = Math.round((object.ptsStartSec - origin) * fps);
		return i > start && i < end ? [i] : [];
	});
	return { activeRange: { start, end }, boundaries };
}
