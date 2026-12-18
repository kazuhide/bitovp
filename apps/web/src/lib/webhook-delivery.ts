export const WEBHOOK_HISTORY_RESET_KEY = "webhooks.historyResetAt";

export type LatencySummary = {
	n: number;
	p50: number;
	p95: number;
	p99: number;
};
export function latencySummary(input: number[]): LatencySummary | null {
	const times = input
		.filter((v) => Number.isSafeInteger(v) && v >= 0)
		.sort((a, b) => a - b);
	if (!times.length) return null;
	const q = (p: number) =>
		times[Math.ceil((times.length * p) / 100) - 1] as number;
	return { n: times.length, p50: q(50), p95: q(95), p99: q(99) };
}
export type DirectManifest = {
	id: string;
	format: "HLS" | "DASH" | "SMOOTH" | null;
	expected: boolean;
	receivedAt: string | null;
	processedAt: string | null;
};
export type DirectDelivery = {
	// Both the start request and the signed inbox window are attributable.
	complete: boolean;
	manifests: DirectManifest[];
};
export type DeliveryOverview = {
	asOf: string;
	// Latest 500 verified events in 24h, including heartbeat
	truncated: boolean;
	verified: number;
	processed: number;
	delivery: LatencySummary | null;
	processing: LatencySummary | null;
	// Tenant-bound counters only, best effort since UTC hour start. Unattributed preflight rejections are logged globally.
	counters: null | {
		since: string;
		accepted: number;
		duplicates: number;
		signatureRejected: number;
		limited: number;
		invalid: number;
		failed: number;
		processingFailures: number;
	};
	// Latest 50, across all registration types
	recent: {
		id: string;
		eventType: string;
		triggeredAt: string | null;
		receivedAt: string;
		processedAt: string | null;
	}[];
	// Last 50 registrations touched in 24h. Only complete observations are comparable, unknown counts are null.
	registrations: {
		id: string;
		kind: string;
		encodingId: string;
		fired: number | null;
		muted: number | null;
		verified: number | null;
		capturedAt: string | null;
		history: "complete" | "partial" | "unavailable";
		// VOD terminal wait finished with no corresponding receipt at finish, null when inconclusive/not applicable.
		pollOnly: boolean | null;
		// The encoder sends LIVE_MANIFEST_READY outside notification state history.
		direct?: DirectDelivery;
	}[];
};

// Rows survive re-registration. Only the current subscription can cover a wait.
export function coversCompletion(
	created: number,
	purged: number,
	registered: number | null,
	finish: number | null,
	through: number,
): boolean {
	return (
		registered !== null &&
		finish !== null &&
		created > purged &&
		finish >= created &&
		finish >= registered &&
		finish <= through
	);
}

// A retired or legacy subscription can have an unobserved DELETE.
// An attempted removal is an exclusive bound, even when it times out.
export function coversRemoval(
	tracked: boolean,
	retired: boolean,
	finish: number | null,
	firstAttempt: number | null,
): boolean {
	return (
		tracked &&
		finish !== null &&
		(firstAttempt === null ? !retired : finish < firstAttempt)
	);
}

// The subscription must cover START and the subsequent readiness
// window. Recovery only affirms an earlier start at an unknown time.
export function coversLiveWindow(window: {
	dispatched: boolean;
	start: number;
	confirmed: number;
	through: number;
	until: number;
	retired: boolean;
	removal: number | null;
}): boolean {
	return (
		window.dispatched &&
		window.start <= window.confirmed &&
		window.confirmed <= window.through &&
		window.through <= window.until &&
		coversRemoval(true, window.retired, window.through, window.removal)
	);
}

// Completion is always decided by a provider read. This flag identifies
// successful waits with no matching receipt at that time, never causality.
export function pollWithoutReceipt(
	complete: boolean,
	finished: number | null,
	first: number | null,
): boolean | null {
	if (!complete || finished === null) return null;
	return first === null || first > finished;
}

/** A state-count delta cannot establish an HTTP attempt or a lost delivery. */
export function deliveryDifference({
	kind,
	history,
	capturedAt,
	fired,
	muted,
	verified,
}: Pick<
	DeliveryOverview["registrations"][number],
	"kind" | "history" | "capturedAt" | "fired" | "muted" | "verified"
>) {
	if (
		kind === "liveManifestReady" ||
		history !== "complete" ||
		!capturedAt ||
		!Number.isFinite(Date.parse(capturedAt)) ||
		fired === null ||
		muted === null ||
		verified === null ||
		!Number.isSafeInteger(fired) ||
		!Number.isSafeInteger(muted) ||
		!Number.isSafeInteger(verified) ||
		muted < 0 ||
		verified < 0 ||
		muted > fired
	)
		return null;
	return fired - muted - verified;
}
