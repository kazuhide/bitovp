/** Observed zero-origin CFR video. The period is num / den seconds per frame. */
export type FrameGrid = { num: number; den: number; count: number };

const US = 1_000_000;

// A serialized integer tick divided by US can multiply back to just above or
// below that tick. Recover it before rounding genuinely fractional timestamps.
function microseconds(seconds: number, round: (value: number) => number) {
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	const scaled = seconds * US;
	const nearest = Math.round(scaled);
	const us = nearest / US === seconds ? nearest : round(scaled);
	return Number.isSafeInteger(us) ? BigInt(us) : null;
}

function locate(grid: FrameGrid, seconds: number) {
	let us = microseconds(seconds, Math.floor);
	if (
		us === null ||
		![grid.num, grid.den, grid.count].every(
			(n) => Number.isSafeInteger(n) && n > 0,
		)
	)
		return null;
	const num = BigInt(grid.num);
	const den = BigInt(grid.den);
	if (den < num || den > 240n * num) return null;
	const period = num * BigInt(US);
	let index = (us * den) / period;
	// A fractional frame edge can lie between the floor tick and the actual
	// playhead. Allow for the rounding of index * (num / den) at that edge.
	if (
		seconds !== Number(us) / US &&
		Number((index + 1n) * num) / grid.den - seconds <= Number.EPSILON * seconds
	) {
		us++;
		index = (us * den) / period;
	}
	return index < grid.count ? { us, index, period, den } : null;
}

export function reviewFrameIndex(
	grid: FrameGrid,
	seconds: number,
): number | null {
	const frame = locate(grid, seconds);
	return frame ? Number(frame.index) : null;
}

export function stepReviewFrame(
	grid: FrameGrid,
	range: { startSeconds: number; endSeconds: number },
	currentSeconds: number,
	direction: -1 | 1,
): { index: number; seconds: number } | null {
	const start = microseconds(range.startSeconds, Math.ceil);
	const end = microseconds(range.endSeconds, Math.ceil);
	const current = locate(grid, currentSeconds);
	if (
		!current ||
		(direction !== -1 && direction !== 1) ||
		start === null ||
		end === null ||
		currentSeconds < range.startSeconds ||
		currentSeconds >= range.endSeconds
	)
		return null;

	// The playhead can start between ticks. Only move its floor up to the
	// first visible tick if that tick still belongs to the same frame.
	const { period, den } = current;
	const at = start > current.us ? start : current.us;
	if (at >= end || (at * den) / period !== current.index) return null;
	const index = current.index + BigInt(direction);
	if (index < 0n || index >= grid.count) return null;
	// Compute absolute edges to avoid accumulating a rounded frame period.
	const firstTick = (frame: bigint) => (frame * period + den - 1n) / den;
	const from = firstTick(index);
	const until = firstTick(index + 1n);
	const lo = from > start ? from : start;
	const hi = until < end ? until : end;
	if (lo >= hi) return null;
	const center = (lo + hi) / 2n;
	const seconds = Number(center) / US;
	if (
		seconds < range.startSeconds ||
		seconds >= range.endSeconds ||
		microseconds(seconds, Math.floor) !== center
	)
		return null;
	return { index: Number(index), seconds };
}
