/** Clocks are milliseconds since the epoch. A whole-second storage timestamp
 * cannot rule out an overwrite later in the admission second. */
export function beforeLiveAdmission(modified: number, admittedAt: number) {
	return (
		Number.isFinite(modified) &&
		Number.isFinite(admittedAt) &&
		modified <
			(modified % 1000 === 0
				? Math.floor(admittedAt / 1000) * 1000
				: admittedAt)
	);
}

/** Shared by admission and capture. A segment's write can finish after
 * connection even if its media began before the confirmed push. The worker
 * also verifies actual media timing after fetching the selected version. */
export function eligibleLiveSegment(
	modified: number,
	window: {
		now: number;
		windowSeconds: number;
		connectedAt: number;
		segmentLengthSec: number;
	},
) {
	return (
		beforeLiveAdmission(modified, window.now) &&
		modified >= window.now - window.windowSeconds * 1000 &&
		modified - window.segmentLengthSec * 1000 >= window.connectedAt
	);
}

/** Longest consecutive suffix of the eligible media, sorted by segment number.
 * Earlier runs before a gap cannot contribute to the selected capture. */
export function newestContiguousRun<T extends { number: number }>(
	sorted: readonly T[],
): T[] {
	for (let i = sorted.length - 1; i > 0; i--) {
		const current = sorted[i];
		const previous = sorted[i - 1];
		if (!current || !previous || current.number !== previous.number + 1)
			return sorted.slice(i);
	}
	return sorted.slice();
}
