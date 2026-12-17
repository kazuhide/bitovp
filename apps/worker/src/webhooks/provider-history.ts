import { type AppPrismaClient, DB_NULL } from "@bitovp/db";

/** A bounded snapshot of notification state history, not HTTP delivery results.
 * Only a complete page can supply a denominator (fired minus muted).
 * Scope and state IDs stay out of both the snapshot and the response audit.
 */
export type HistorySummary = {
	status: "complete" | "partial" | "unavailable";
	total: number | null;
	/** Carry the first total through a growing confirmation until the prior
	 * snapshot has been checked against both reads. */
	firstPageTotal?: number;
	conflicted?: true;
	/** A partial page can prove a minimum number of RESOLVED states.
	 * The full count only follows from total minus fired on a complete page. */
	resolvedOnPage?: number;
	/** The greatest prior total if the current page omits its denominator. */
	totalFloor?: number;
	/** Older observations only retained endpoints, not interior times. */
	legacySpan?: { first: number; last: number; count: number };
	fired: number | null;
	muted: number | null;
	firstFiredAt: string | null;
	lastFiredAt: string | null;
	/** Known unmuted timestamps, including duplicates and dates from
	 * partially dated pages. Bounded by HISTORY_LIMIT, no provider IDs. */
	firedTimesMs?: number[];
};

export const HISTORY_LIMIT = 100;
export const unavailableHistory: HistorySummary = {
	status: "unavailable",
	total: null,
	fired: null,
	muted: null,
	firstFiredAt: null,
	lastFiredAt: null,
};

type HistoryPage = {
	offset?: number;
	limit?: number;
	next?: string;
	totalCount?: number;
	items?: {
		id?: string;
		resourceId?: string;
		notificationId?: string;
		state?: string;
		// Some API responses encode this flag as a string despite the SDK type.
		muted?: unknown;
		triggeredAt?: Date;
	}[];
};

export function summarizeHistory(
	resourceId: string,
	notificationId: string,
	page: HistoryPage,
): HistorySummary {
	const { items, totalCount: total } = page;
	if (
		!Array.isArray(items) ||
		items.length > HISTORY_LIMIT ||
		(page.offset !== undefined && page.offset !== 0) ||
		(page.limit !== undefined &&
			(!Number.isSafeInteger(page.limit) ||
				page.limit < Math.max(1, items.length))) ||
		(total != null && (!Number.isSafeInteger(total) || total < items.length))
	)
		return unavailableHistory;

	const ids = new Set<string>();
	const times: number[] = [];
	let fired = 0;
	let muted = 0;
	for (const entry of items) {
		if (
			entry?.resourceId !== resourceId ||
			entry.notificationId !== notificationId ||
			typeof entry.id !== "string" ||
			!entry.id.trim() ||
			ids.has(entry.id)
		)
			return unavailableHistory;
		ids.add(entry.id);
		if (entry.state === "RESOLVED") continue;
		if (entry.state !== "FIRED") return unavailableHistory;
		fired++;
		if (entry.muted === true || entry.muted === "true") {
			muted++;
		} else if (entry.muted === false || entry.muted === "false") {
			if (
				entry.triggeredAt instanceof Date &&
				Number.isFinite(+entry.triggeredAt)
			)
				times.push(+entry.triggeredAt);
		} else {
			return unavailableHistory;
		}
	}
	const dated = times.length > 0 && times.length === fired - muted;
	const complete = total === items.length && !page.next;
	return {
		status: complete ? "complete" : "partial",
		...(!complete ? { resolvedOnPage: items.length - fired } : {}),
		total: total ?? null,
		fired,
		muted,
		...(times.length ? { firedTimesMs: times.sort((a, b) => a - b) } : {}),
		firstFiredAt: dated ? new Date(Math.min(...times)).toISOString() : null,
		lastFiredAt: dated ? new Date(Math.max(...times)).toISOString() : null,
	};
}

type Snapshot = HistorySummary & { capturedAt: string };
type Observation = Snapshot & { fired: number; muted: number };

const validCount = (x: unknown): x is number =>
	typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

function observed(value: unknown): value is Observation {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<Snapshot>;
	return (
		(row.status === "complete" || row.status === "partial") &&
		validCount(row.fired) &&
		validCount(row.muted) &&
		row.muted <= row.fired &&
		validCount(row.resolvedOnPage ?? 0) &&
		validCount(row.totalFloor ?? 0) &&
		(row.firstPageTotal === undefined ||
			(row.status === "partial" &&
				validCount(row.firstPageTotal) &&
				validCount(row.total) &&
				row.firstPageTotal < row.total)) &&
		(row.legacySpan === undefined ||
			(row.legacySpan != null &&
				validCount(row.legacySpan.count) &&
				Number.isSafeInteger(row.legacySpan.first) &&
				Number.isSafeInteger(row.legacySpan.last) &&
				row.legacySpan.first <= row.legacySpan.last)) &&
		((validCount(row.total) &&
			row.total >= row.fired + (row.resolvedOnPage ?? 0)) ||
			(row.status === "partial" && row.total === null)) &&
		(row.firedTimesMs === undefined ||
			(Array.isArray(row.firedTimesMs) &&
				row.firedTimesMs.length <=
					Math.min(row.fired - row.muted, HISTORY_LIMIT) &&
				row.firedTimesMs.every(
					(t) => Number.isSafeInteger(t) && Number.isFinite(+new Date(t)),
				))) &&
		[row.firstFiredAt, row.lastFiredAt].every(
			(t) =>
				t == null || (typeof t === "string" && Number.isFinite(Date.parse(t))),
		)
	);
}

function resolvedFloor(page: Observation) {
	return page.status === "complete" && page.total !== null
		? page.total - page.fired
		: (page.resolvedOnPage ?? 0);
}

// Use the maximum observed multiplicity of each time, not the sum:
// two partially overlapping pages can contain the very same events.
function knownTimes(page: Observation): number[] {
	if (Array.isArray(page.firedTimesMs)) return page.firedTimesMs;
	if (!page.firstFiredAt || !page.lastFiredAt) return [];
	const first = Date.parse(page.firstFiredAt),
		last = Date.parse(page.lastFiredAt);
	if (first !== last) return [first, last];
	// An older snapshot with equal endpoints had every event dated.
	return Array<number>(Math.min(HISTORY_LIMIT, page.fired - page.muted)).fill(
		first,
	);
}

// A legacy interval with N dated occurrences proves that N events
// lie inside that interval, even if only its two endpoints are known.
function legacyInterval(previous: Observation) {
	if (previous.legacySpan) return previous.legacySpan;
	if (previous.firedTimesMs || !previous.firstFiredAt || !previous.lastFiredAt)
		return;
	return {
		first: Date.parse(previous.firstFiredAt),
		last: Date.parse(previous.lastFiredAt),
		count: previous.fired - previous.muted,
	};
}

function mergeTimes(a: number[], b: number[]) {
	const remaining = [...a];
	const merged = [...a];
	for (const t of b) {
		const i = remaining.indexOf(t);
		if (i < 0) merged.push(t);
		else remaining.splice(i, 1);
	}
	return merged.sort((x, y) => x - y);
}

// A lost DELETE may leave no history on retry. A complete page must
// contain every prior lower bound. Complementary partial pages can add
// evidence without ever establishing completeness by themselves.
function reconcileHistory(previous: unknown, next: Snapshot): Snapshot {
	if (!observed(previous)) return next;
	if (previous.conflicted || !observed(next)) return previous;
	const conflict = { ...previous, conflicted: true } as const;
	const priorTotal = previous.total ?? previous.totalFloor ?? 0;
	const total = next.total;
	// 2 → 1 → 2 is still a regression, even if the last total recovered.
	const firstTotal = next.firstPageTotal ?? total;
	if (next.conflicted || (firstTotal !== null && firstTotal < priorTotal))
		return conflict;
	const times = mergeTimes(knownTimes(previous), knownTimes(next));
	const span = legacyInterval(previous);
	const outside = span
		? times.filter((t) => t < span.first || t > span.last).length
		: 0;
	const unresolvedSpan = span && times.length - outside < span.count;
	const eligible = Math.max(
		times.length,
		(span?.count ?? 0) + outside,
		previous.fired - previous.muted,
		next.fired - next.muted,
	);
	const muted = Math.max(previous.muted, next.muted);
	const resolved = Math.max(resolvedFloor(previous), resolvedFloor(next));
	const fired = eligible + muted;
	// No page large enough to settle this comparison can be read.
	if (
		times.length > HISTORY_LIMIT ||
		(firstTotal !== null && fired + resolved > firstTotal)
	)
		return conflict;
	const complete =
		next.status === "complete"
			? next
			: previous.status === "complete" && total === previous.total
				? previous
				: null;
	// A complete page already accounts for its entire total. A lower
	// bound larger in any category would have failed the sum above.
	// Never shrink an earlier interval on an undated observation.
	if (complete === previous && times.length === knownTimes(previous).length)
		return previous;
	const interval =
		unresolvedSpan && span && span.count + outside === eligible
			? [span.first, span.last, ...times]
			: times;
	const dated =
		interval.length > 0 && (interval !== times || times.length === eligible);
	return {
		...(complete ?? next),
		...(total === null && priorTotal > 0 ? { totalFloor: priorTotal } : {}),
		...(unresolvedSpan ? { legacySpan: span } : {}),
		total,
		fired,
		muted,
		...(!complete ? { resolvedOnPage: resolved } : {}),
		// Include occurrences reconstructed from legacy endpoints even
		// when the new total grows and no exact new interval is known.
		...(times.length ? { firedTimesMs: times } : {}),
		firstFiredAt: dated ? new Date(Math.min(...interval)).toISOString() : null,
		lastFiredAt: dated ? new Date(Math.max(...interval)).toISOString() : null,
	};
}

/** Receipts can update the observation while a GET is in flight. Compare
 * the full JSON so a concurrent writer in the same millisecond also wins.
 * Never replace prior evidence with an unavailable lookup after a lost DELETE.
 */
export async function recordHistory(
	prisma: AppPrismaClient,
	where: {
		id: string;
		kind: string;
		encodingId: string;
		bitmovinAccountId: string;
		encodingJobId: string | null;
		liveChannelRunId: string | null;
		scope: "j";
		claimedUntil: Date;
		providerWebhookId: string;
	},
	history: Snapshot,
) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const [row] = await prisma.webhookRegistration.findMany({
			where,
			select: { configuration: true },
			take: 1,
		});
		if (!row) throw new Error("Notification history claim lost");
		const config = row.configuration;
		if (
			config !== null &&
			(typeof config !== "object" || Array.isArray(config))
		)
			return;
		const providerHistory = reconcileHistory(config?.providerHistory, history);
		if (providerHistory === config?.providerHistory) return;
		const result = await prisma.webhookRegistration.updateMany({
			where: { ...where, configuration: { equals: config ?? DB_NULL } },
			data: { configuration: { ...config, providerHistory } },
		});
		if (result.count) return;
	}
	// No room for a lost update. Reconcile a busy row on a later sweep.
	throw new Error("Notification history write conflicted");
}
