type Arrival = {
	id: string;
	webhookId: string;
	observedMs: number;
	receivedMs: number;
};

/** A new subscription cannot use samples collected by its predecessor. */
export function progressArrivals(value: unknown, webhookId: string): Arrival[] {
	if (!Array.isArray(value) || value.length > 2) return [];
	for (const entry of value) {
		if (
			entry?.webhookId !== webhookId ||
			typeof entry.id !== "string" ||
			!entry.id.trim() ||
			!Number.isSafeInteger(entry.observedMs) ||
			!Number.isSafeInteger(entry.receivedMs)
		)
			return [];
	}
	if (value.length === 2 && value[0].id === value[1].id) return [];
	return value;
}

/** The stage projection keeps one winner per task. Keep a separate bounded
 * pair by receipt time, including ties, under the same registration lock. */
export function recordProgressArrival(
	value: unknown,
	next: Arrival,
): Arrival[] | null {
	const prior = progressArrivals(value, next.webhookId);
	if (prior.some((item) => item.id === next.id)) return null;
	const pair = [next, ...prior]
		.sort(
			(a, b) =>
				b.receivedMs - a.receivedMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		)
		.slice(0, 2);
	return pair.includes(next) ? pair : null;
}
