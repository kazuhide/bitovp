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
	startedAt: string;
	completedAt: string;
	versionVerified: boolean;
	ptsStartSec?: number;
	ptsEndSec?: number;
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
	for (const frame of frames) {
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
		previous = start;
		end = start + duration;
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
}

/** A manifest can further restrict the contiguous, measured video run. */
export type CaptureCoverage = {
	start?: number;
	end?: number;
	epochs: Map<string, string>;
};

export function sealCaptureTiming(
	results: Map<string, CapturedClip | Error>,
	coverage: Map<string, CaptureCoverage>,
) {
	const reasons = new Set<string>();
	const epochs = new Map<string, string>();
	let start = -Infinity;
	let end = Infinity;
	for (const [key, clip] of results) {
		if (clip instanceof Error) {
			reasons.add("capture-incomplete");
			continue;
		}
		const t = clip.selection.timing;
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
		start = Math.max(start, t.ptsStartSec, bound?.start ?? -Infinity);
		end = Math.min(end, t.ptsEndSec, bound?.end ?? Infinity);
	}
	const disjoint = !reasons.size && end <= start;
	if (disjoint) reasons.add("capture-disjoint");
	for (const clip of results.values()) {
		if (clip instanceof Error) continue;
		const t = clip.selection.timing;
		t.reasons = [...reasons];
		t.disjoint = disjoint;
		if (
			!reasons.size &&
			t.ptsStartSec !== undefined &&
			t.ptsEndSec !== undefined
		) {
			t.commonStartSec = start;
			t.commonEndSec = end;
			t.commonDurationSec = end - start;
			t.retainedShare = (end - start) / (t.ptsEndSec - t.ptsStartSec);
			t.comparable = true;
		}
	}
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
	if (
		t?.comparable &&
		t.ptsStartSec !== undefined &&
		t.ptsEndSec !== undefined &&
		t.commonStartSec !== undefined &&
		t.commonEndSec !== undefined
	) {
		if (
			!Number.isFinite(fps) ||
			fps <= 0 ||
			Math.abs((t.ptsEndSec - t.ptsStartSec) * fps - distortedFrames) > 0.501
		) {
			reasons.push("capture-grid-mismatch");
		} else {
			// Only absorb the six decimal places of ffprobe timestamps.
			const first = Math.max(
				0,
				Math.ceil((t.commonStartSec - t.ptsStartSec - 0.000002) * fps),
			);
			const last = Math.min(
				distortedFrames,
				Math.floor((t.commonEndSec - t.ptsStartSec + 0.000002) * fps),
			);
			if (last > first) include.fill(true, first, last);
			else reasons.push("capture-no-complete-frame");
		}
	}
	const comparable = include.some(Boolean);
	return {
		comparable,
		// A measured interval without a usable grid must not fall through to
		// the diagnostic path which intentionally retains the full window.
		disjoint: t?.disjoint === true || (t?.comparable === true && !comparable),
		include,
		reasons,
	};
}
