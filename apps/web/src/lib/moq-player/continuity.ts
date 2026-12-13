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
	let first = 0;
	let last = 0;
	let lastWall = 0;
	let basis: Basis | null = null;
	let lastCount = 0;
	let lastMediaTime = 0;
	let longestMs: number | null = null;
	let interruptions = 0;

	function interrupt() {
		if (basis && last > first) interruptions++;
		basis = null;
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
		if (
			!Number.isSafeInteger(count) ||
			count <= 0 ||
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
				count < lastCount ||
				(mediaTime !== undefined && mediaTime < lastMediaTime) ||
				age(at, wall) >= MOQ_FRAME_GAP_MS)
		)
			interrupt();
		if (!basis) {
			first = at;
			basis = source;
		} else {
			// A running media clock, a decoded counter or an unchanged surface alone
			// cannot extend the window. Canvas counts already require distinct pixels.
			if (count === lastCount || mediaTime === lastMediaTime || at === last)
				return;
			longestMs = Math.max(longestMs ?? 0, at - first);
		}
		last = at;
		lastWall = wall;
		lastCount = count;
		lastMediaTime = mediaTime ?? 0;
	}

	function snapshot(at: number, wall: number): MoqContinuity {
		const elapsed = age(at, wall);
		if (elapsed >= MOQ_FRAME_GAP_MS) interrupt();
		const fresh =
			basis !== null && last > first && elapsed < MOQ_FRAME_FRESH_MS;
		return {
			basis: fresh ? basis : null,
			currentMs: fresh ? last - first : null,
			longestMs,
			interruptions,
		};
	}
	return { frame, interrupt, snapshot };
}
