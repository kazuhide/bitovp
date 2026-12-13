import { evidenceDurationMs } from "./review-coverage";

type Cue = { from: number; to: number };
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
