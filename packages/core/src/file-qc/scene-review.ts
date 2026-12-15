import {
	type FileQcInterval,
	isPositiveFileQcInterval,
} from "./ignore-regions";

export function sceneOverlap({
	aStart,
	aEnd,
	bStart,
	bEnd,
}: {
	aStart: number;
	aEnd: number;
	bStart: number;
	bEnd: number;
}) {
	if (
		!isPositiveFileQcInterval({ startMs: aStart, endMs: aEnd }) ||
		!isPositiveFileQcInterval({ startMs: bStart, endMs: bEnd })
	)
		return null;
	const common = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
	return {
		common,
		onlyA: aEnd - aStart - common,
		onlyB: bEnd - bStart - common,
	};
}

export function coversFileQcScene(a: FileQcInterval, b: FileQcInterval) {
	return (
		sceneOverlap({
			aStart: a.startMs,
			aEnd: a.endMs,
			bStart: b.startMs,
			bEnd: b.endMs,
		})?.onlyB === 0
	);
}

/** Two finite rules for the voluntary full signal profile. A short, sounded
 * blackout requires a review. Neither detection is dropped or auto-approved. */
export function intakeBlackReview(input: {
	window: FileQcInterval;
	durationMs: number | null;
	cleanScan: boolean;
	audio: readonly {
		observedEndMs?: number;
		openSilenceAtMs: number | null;
		silence: readonly FileQcInterval[];
		loudnessSamples: readonly {
			atMs: number;
			momentaryCentiLufs: number | null;
		}[];
	}[];
}) {
	const { window: w, durationMs, cleanScan, audio } = input;
	if (
		!cleanScan ||
		!isPositiveFileQcInterval(w) ||
		durationMs === null ||
		!Number.isSafeInteger(durationMs) ||
		w.startMs === 0 ||
		w.endMs >= durationMs ||
		w.endMs - w.startMs > 5000 ||
		!audio.length
	)
		return false;
	return audio.every((track) => {
		if (
			track.openSilenceAtMs !== null ||
			!Number.isSafeInteger(track.observedEndMs) ||
			(track.observedEndMs ?? 0) < w.endMs ||
			track.silence.some(
				(s) =>
					!isPositiveFileQcInterval(s) ||
					(s.startMs < w.endMs && s.endMs > w.startMs),
			)
		)
			return false;
		// The momentary meter integrates the preceding 400 ms. Require at least
		// one internal observation, coverage throughout, and no silent observations.
		let last = w.startMs,
			seen = false;
		for (const sample of track.loudnessSamples) {
			if (sample.atMs < w.startMs + 400 || sample.atMs > w.endMs) continue;
			if (
				!Number.isSafeInteger(sample.atMs) ||
				sample.atMs <= last ||
				sample.atMs - last > 1400 ||
				sample.momentaryCentiLufs === null ||
				!Number.isSafeInteger(sample.momentaryCentiLufs) ||
				sample.momentaryCentiLufs <= -5000
			)
				return false;
			last = sample.atMs;
			seen = true;
		}
		return seen && w.endMs - last <= 1000;
	});
}
