import { type AppPrismaClient, DB_NULL } from "@bitovp/db";

/** A bounded snapshot of notification state history, not HTTP delivery results.
 * Only a complete page can supply a denominator (fired minus muted).
 * Scope and state IDs stay out of both the snapshot and the response audit.
 */
export type HistorySummary = {
	status: "complete" | "partial" | "unavailable";
	total: number | null;
	/** A partial page can prove a minimum number of RESOLVED states.
	 * The full count only follows from total minus fired on a complete page. */
	resolvedOnPage?: number;
	fired: number | null;
	muted: number | null;
	firstFiredAt: string | null;
	lastFiredAt: string | null;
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
		(page.offset != null && page.offset !== 0) ||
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
		firstFiredAt: dated ? new Date(Math.min(...times)).toISOString() : null,
		lastFiredAt: dated ? new Date(Math.max(...times)).toISOString() : null,
	};
}

type Snapshot = HistorySummary & { capturedAt: string; conflicted?: true };
type Observation = Snapshot & { fired: number; muted: number };

function observed(value: unknown): value is Observation {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<Snapshot>;
	return (
		(row.status === "complete" || row.status === "partial") &&
		typeof row.fired === "number" &&
		typeof row.muted === "number" &&
		(typeof row.total === "number" ||
			(row.status === "partial" && row.total === null))
	);
}

function resolvedFloor(page: Observation) {
	return page.status === "complete" && page.total !== null
		? page.total - page.fired
		: (page.resolvedOnPage ?? 0);
}

// A complete retry can add states. It cannot lose muted, unmuted or resolved
// states, or remove a known timestamp from the eligible FIRED interval.
function contains(all: Observation, part: Observation): boolean {
	const extra = all.fired - all.muted - (part.fired - part.muted);
	if (
		(part.total !== null && (all.total === null || all.total < part.total)) ||
		all.muted < part.muted ||
		extra < 0 ||
		resolvedFloor(all) < resolvedFloor(part)
	)
		return false;
	if (
		!all.firstFiredAt ||
		!all.lastFiredAt ||
		!part.firstFiredAt ||
		!part.lastFiredAt
	)
		return true;
	if (
		all.firstFiredAt > part.firstFiredAt ||
		all.lastFiredAt < part.lastFiredAt
	)
		return false;
	const expanded =
		Number(all.firstFiredAt < part.firstFiredAt) +
		Number(all.lastFiredAt > part.lastFiredAt);
	return expanded <= extra;
}

// A lost DELETE may leave no history on retry. Retain our evidence and
// permanently withhold comparisons on conflict until the hook ID changes.
function reconcileHistory(previous: unknown, next: Snapshot): Snapshot {
	if (!observed(previous)) return next;
	if (previous.conflicted || !observed(next)) return previous;
	if (next.status === "partial" && previous.status === "complete") {
		return (next.total === null || next.total === previous.total) &&
			contains(previous, next)
			? previous
			: { ...previous, conflicted: true };
	}
	// A partial page may be an unrelated subset. Only advance a known
	// bound when the new observation is at least as informative.
	if (!contains(next, previous)) {
		if (next.status === "partial" && contains(previous, next)) return previous;
		return { ...previous, conflicted: true };
	}
	if (previous.firstFiredAt && !next.firstFiredAt) {
		// The old interval remains exact only if the number of eligible
		// states is unchanged. Never erase a bound on an undated retry.
		if (previous.fired - previous.muted !== next.fired - next.muted)
			return { ...previous, conflicted: true };
		return {
			...next,
			firstFiredAt: previous.firstFiredAt,
			lastFiredAt: previous.lastFiredAt,
		};
	}
	return next;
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
