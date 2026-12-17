/** The first page has exactly its advertised total. A probe starts at
 * that count, or at offset 1 when the first page was empty. All three
 * counts have already been checked as nonnegative safe integers. */
export function classifyHistoryProbe(
	first: number,
	total: number,
	rows: number,
) {
	if (total === first && rows === 0) return "complete";
	if (total > first && total >= Math.max(1, first) + rows) return "grew";
	return "conflict";
}
