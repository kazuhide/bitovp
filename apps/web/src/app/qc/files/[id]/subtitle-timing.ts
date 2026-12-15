import { evidenceDurationMs } from "./review-coverage";

type Cue = { from: number; to: number };
export type SyncLimits = { startMs: number; endMs: number };

/** Signed cue minus speech. Neither edge may stand in for the other.
 * Missing or ambiguous speech can never produce a numeric zero offset. */
export function subtitleSpeechDelta(
	cue: Cue,
	speech: Cue | null,
	limits: SyncLimits,
) {
	if (
		!speech ||
		!subtitleActive(cue, cue.from) ||
		!subtitleActive(speech, speech.from) ||
		![limits.startMs, limits.endMs].every(
			(ms) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 10000,
		)
	)
		return null;
	const startMs = cue.from - speech.from;
	const endMs = cue.to - speech.to;
	return {
		startMs,
		endMs,
		startOutside: Math.abs(startMs) > limits.startMs,
		endOutside: Math.abs(endMs) > limits.endMs,
	};
}

type Timing = { overlap: boolean; overrun: boolean | null };

export function subtitleActive(cue: Cue, ms: number): boolean {
	return (
		!!cue &&
		Number.isSafeInteger(cue.from) &&
		Number.isSafeInteger(cue.to) &&
		cue.from >= 0 &&
		Number.isFinite(ms) &&
		cue.from <= ms &&
		ms < cue.to
	);
}

/** Preserve cue order and mark both sides of every overlap, including ties. */
export function subtitleTiming(
	cues: readonly Cue[],
	durationMs: number | null,
): Timing[] | null {
	// Reuse the evidence interval check for safe endpoints and ordered starts.
	if (
		(durationMs !== null &&
			(!Number.isSafeInteger(durationMs) || durationMs <= 0)) ||
		evidenceDurationMs(cues) === null
	)
		return null;

	let furthestEnd = 0;
	return cues.map(({ from, to }, index) => {
		// An earlier cue may span several shorter cues. Among later cues,
		// only the earliest start is needed to decide whether any overlap.
		const next = cues[index + 1];
		const overlap =
			from < furthestEnd || (next !== undefined && next.from < to);
		furthestEnd = Math.max(furthestEnd, to);
		return { overlap, overrun: durationMs === null ? null : to > durationMs };
	});
}
