/** Local video evidence for one playback attempt. The bounded history and
 * the recording have separate retention windows and do not feed this check. */
export const MOQ_FRAME_GAP_MS = 3_000;
export const MOQ_FRAME_FRESH_MS = 1_000;
export const MOQ_CONTINUITY_TARGET_MS = 30 * 60_000;
type Basis = "presented" | "rendered" | "canvas";
export type MoqContinuity = {
	basis: Basis | null;
	currentMs: number | null;
	longestMs: number | null;
	interruptions: number;
};

/** Count only the observed span from the first through the latest advancing
 * image. Both clocks must keep moving normally across device sleep. */
export function createMoqContinuity() {
	let first: number | null = null;
	let last = 0;
	let lastWall = 0;
	let basis: Basis | null = null;
	const observedCounts: Partial<Record<Basis, number>> = {};
	let lastMediaTime = 0;
	let longestMs: number | null = null;
	let interruptions = 0;

	function interrupt() {
		if (first !== null && last > first) interruptions++;
		// Keep the last sample so a repeated timeupdate cannot start a new span.
		first = null;
	}

	// A skipped callback may still expose a newer video counter. Do not
	// count it again when audio advances on return to the foreground.
	function discard(source: Basis, count: number | null) {
		if (count !== null && Number.isSafeInteger(count) && count > 0)
			observedCounts[source] = count;
		interrupt();
	}

	function age(at: number, wall: number) {
		if (
			!Number.isFinite(at) ||
			at < 0 ||
			!Number.isFinite(wall) ||
			wall < 0 ||
			at < last ||
			wall < lastWall
		)
			return Number.POSITIVE_INFINITY;
		return Math.max(at - last, wall - lastWall);
	}

	function frame(
		source: Basis,
		count: number,
		at: number,
		wall: number,
		mediaTime?: number,
	) {
		if (!Number.isSafeInteger(count) || count <= 0) {
			interrupt();
			return;
		}
		// Consume each observed counter change even when the sample cannot
		// extend continuity. A later clock update alone is not a fresh frame.
		const previousCount = observedCounts[source];
		observedCounts[source] = count;
		if (
			(source !== "canvas" &&
				(mediaTime === undefined ||
					!Number.isFinite(mediaTime) ||
					mediaTime < 0)) ||
			!Number.isFinite(at) ||
			at < 0 ||
			!Number.isFinite(wall) ||
			wall < 0
		) {
			interrupt();
			return;
		}
		if (
			basis &&
			(basis !== source ||
				(previousCount !== undefined && count < previousCount) ||
				(mediaTime !== undefined && mediaTime < lastMediaTime) ||
				age(at, wall) >= MOQ_FRAME_GAP_MS)
		)
			interrupt();
		// Both video signals must change, including after a gap or interruption.
		// Canvas counts already require distinct pixels.
		if (
			count === previousCount ||
			(basis === source && (mediaTime === lastMediaTime || at === last))
		)
			return;
		if (first === null) first = at;
		else longestMs = Math.max(longestMs ?? 0, at - first);
		basis = source;
		last = at;
		lastWall = wall;
		lastMediaTime = mediaTime ?? 0;
	}

	function snapshot(at: number, wall: number): MoqContinuity {
		const elapsed = age(at, wall);
		if (elapsed >= MOQ_FRAME_GAP_MS) interrupt();
		const currentMs =
			first !== null && last > first && elapsed < MOQ_FRAME_FRESH_MS
				? last - first
				: null;
		return {
			basis: currentMs === null ? null : basis,
			currentMs,
			longestMs,
			interruptions,
		};
	}
	return { frame, discard, interrupt, snapshot };
}
