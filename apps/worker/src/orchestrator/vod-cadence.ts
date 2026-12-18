/**
 * A batch of stages can arrive in a fraction of a second at finalization.
 * Only spaced progress on both clocks earns a longer wait. Subtract the
 * older age so queuing, delay or silence cannot renew the window.
 */
export function vodCadenceMs(
	intervalMs: number,
	observedAgeMs: number,
	receivedAgeMs: number,
	observedGapMs: number,
	receivedGapMs: number,
): number {
	const gap = Math.max(observedGapMs, receivedGapMs);
	if (
		![
			intervalMs,
			observedAgeMs,
			receivedAgeMs,
			observedGapMs,
			receivedGapMs,
		].every(Number.isSafeInteger) ||
		intervalMs <= 0 ||
		Math.min(observedAgeMs, receivedAgeMs) < 0 ||
		Math.min(observedGapMs, receivedGapMs) < 1_000 ||
		gap > 15_000
	)
		return intervalMs;
	const windowMs = gap <= 5_000 ? 30_000 : 20_000;
	return Math.max(
		intervalMs,
		windowMs - Math.max(observedAgeMs, receivedAgeMs),
	);
}
