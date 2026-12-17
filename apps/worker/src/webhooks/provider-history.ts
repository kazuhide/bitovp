import type { AppPrismaClient } from "@bitovp/db";

/** A bounded snapshot of notification state history, not HTTP delivery results.
 * Only a complete page can supply a denominator (fired minus muted).
 * Scope and state IDs stay out of both the snapshot and the response audit.
 */
export type HistorySummary = {
	status: "complete" | "partial" | "unavailable";
	total: number | null;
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
	return {
		status: total === items.length && !page.next ? "complete" : "partial",
		total: total ?? null,
		fired,
		muted,
		firstFiredAt: dated ? new Date(Math.min(...times)).toISOString() : null,
		lastFiredAt: dated ? new Date(Math.max(...times)).toISOString() : null,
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
	history: HistorySummary & { capturedAt: string },
) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const [row] = await prisma.webhookRegistration.findMany({
			where,
			select: { configuration: true },
			take: 1,
		});
		if (!row) throw new Error("Notification history claim lost");
		const config = row.configuration;
		// Unversioned legacy registrations may have no configuration.
		if (!config || typeof config !== "object" || Array.isArray(config)) return;
		if (config.providerHistory && history.status === "unavailable") return;
		const result = await prisma.webhookRegistration.updateMany({
			where: { ...where, configuration: { equals: config } },
			data: { configuration: { ...config, providerHistory: history } },
		});
		if (result.count) return;
	}
	// No room for a lost update. Reconcile a busy row on a later sweep.
	throw new Error("Notification history write conflicted");
}
