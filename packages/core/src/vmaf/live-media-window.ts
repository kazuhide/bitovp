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
