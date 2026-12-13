/** Count each millisecond once across half-open intervals sorted by start. */
export function evidenceDurationMs(
	intervals: readonly { from: number; to: number }[],
): number | null {
	if (!Array.isArray(intervals)) return null;
	let previousStart = 0;
	let coveredUntil = 0;
	let total = 0;
	for (const interval of intervals) {
		if (!interval) return null;
		const { from, to } = interval;
		if (
			!Number.isSafeInteger(from) ||
			!Number.isSafeInteger(to) ||
			from < previousStart ||
			to <= from
		)
			return null;
		previousStart = from;
		if (to > coveredUntil) {
			// A gap contributes nothing. An overlap adds only its new suffix.
			total += to - Math.max(from, coveredUntil);
			coveredUntil = to;
		}
	}
	return total;
}
