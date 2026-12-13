import {
	addUtcDays,
	type ProviderDailyStatistics,
	summarizeProviderDay,
	USAGE_REREAD_DAYS,
	USAGE_RETENTION_DAYS,
	USAGE_STATISTIC_KINDS,
	type UsageStatisticKind,
	utcDayKey,
	utcDayStart,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import { advanceUsageSweepCursor } from "./cursor";
import { mergeLiveOptionsStatistics } from "./live-options-statistics";
import { createUsageStatisticsFetch } from "./statistics-fetch";
import {
	assertUsageScope,
	lockUsageScope,
	storeUsageDays,
	UsageScopeChanged,
	usageReadTime,
	usageWindowReadTime,
} from "./statistics-store";

/**
 *  — the usage sweep: Bitmovin's daily VOD / live encoding statistics
 * per account, snapshotted into `UsageDailyStatistic`.
 *
 * Why a sweep and not a request-time read: daily aggregates settle late, list endpoints
 * page, and every dashboard render would otherwise cost provider calls and
 * key decrypts. The sweep is idempotent (upsert on account × date × kind),
 * re-reads the trailing `USAGE_REREAD_DAYS` so late aggregation lands, and
 * backfills the routine 90-day window on an empty table. Older aggregate
 * history is imported explicitly by the backfill queue. It reads only —
 * nothing at the provider is created or changed.
 *
 * Where it resumes from is a CURSOR per account × kind (`UsageSweepCursor`),
 * advanced only after a chunk of that kind was stored (rev426 R1). The
 * earlier watermark was the newest stored row per ACCOUNT: a live read that
 * failed after the VOD read had stored today advanced it to today, and the
 * live days in between were never read again. Row presence cannot be the watermark for a second
 * reason: the provider omits days with no activity.
 */

/** Every day-range call is chunked to this many days (the SDK method exposes no paging parameters; a page holds 25 items by default). */
export const USAGE_SWEEP_CHUNK_DAYS = 25;
export const USAGE_SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
export const USAGE_SWEEP_FIRST_DELAY_MS = 30_000;

const USAGE_ADMISSION_INTERVAL_MS = 60_000;
const USAGE_PARTIAL_RETRY_MS = 5 * 60_000;

/** Redis holds the six-hour cadence across restarts. Recheck admission each
 * minute so a worker booting inside the cooldown does not miss the next pass. */
export function scheduleUsageSweep(tick: () => void) {
	const initial = setTimeout(() => {
		tick();
		setInterval(tick, USAGE_ADMISSION_INTERVAL_MS).unref();
	}, USAGE_SWEEP_FIRST_DELAY_MS);
	initial.unref();
}

/** A successful aggregate window proves omitted quiet days, never malformed rows. */
export function completeUsageWindow(
	rows: ProviderDailyStatistics[],
	from: string,
	to: string,
): ProviderDailyStatistics[] {
	const byDay = new Map<string, ProviderDailyStatistics>();
	for (const row of rows) {
		const date = row.date instanceof Date ? row.date : new Date(row.date ?? "");
		if (!Number.isFinite(date.getTime()))
			throw new Error("Statistics date missing or invalid");
		const key = utcDayKey(date);
		if (key < from || key > to || byDay.has(key)) {
			throw new Error(
				"Statistics window contains an out-of-range or duplicate date",
			);
		}
		byDay.set(key, row);
	}
	const result: ProviderDailyStatistics[] = [];
	for (let key = from; key <= to; key = addUtcDays(key, 1)) {
		result.push(byDay.get(key) ?? { date: key });
	}
	return result;
}

export type UsageStatisticsProvider = {
	/** Inclusive `yyyy-mm-dd` day keys (the provider's UTC calendar). */
	listDaily(
		kind: UsageStatisticKind,
		fromKey: string,
		toKey: string,
	): Promise<ProviderDailyStatistics[]>;
};

/**
 * The SDK renders a `Date` path parameter with the process's LOCAL calendar
 * (`getFullYear/getMonth/getDate`), so a UTC midnight would read a day early
 * on any host west of UTC (rev426 R3). Build the local-calendar date whose
 * y/m/d IS the key, whatever the host's zone.
 */
export function localCalendarDay(key: string): Date {
	const [y, m, d] = key.split("-").map(Number);
	return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

export function createUsageStatisticsProvider(deps: {
	revealBitmovinAccount(accountId: string): Promise<{
		apiKey: string;
		tenantOrgId: string | null;
		resourceScopeVersion: string;
	}>;
	/** Test seam: the SDK constructor. */
	makeApi?: (args: { apiKey: string; tenantOrgId?: string }) => BitmovinApi;
}): UsageSweepDeps["providerFor"] {
	const makeApi =
		deps.makeApi ??
		((args) =>
			new BitmovinApi({
				apiKey: args.apiKey,
				...(args.tenantOrgId ? { tenantOrgId: args.tenantOrgId } : {}),
				fetch: createUsageStatisticsFetch(),
			}));
	return async (bitmovinAccountId, resourceScopeVersion) => {
		const account = await deps.revealBitmovinAccount(bitmovinAccountId);
		assertUsageScope(account.resourceScopeVersion, resourceScopeVersion);
		const api = makeApi({
			apiKey: account.apiKey,
			...(account.tenantOrgId ? { tenantOrgId: account.tenantOrgId } : {}),
		});
		return {
			async listDaily(kind, fromKey, toKey) {
				const from = localCalendarDay(fromKey);
				const to = localCalendarDay(toKey);
				const page =
					kind === "VOD"
						? await api.encoding.statistics.encodings.vod.daily.listByDateRange(
								from,
								to,
							)
						: await api.encoding.statistics.encodings.live.daily.listByDateRange(
								from,
								to,
							);
				const items = (page.items ?? []) as ProviderDailyStatistics[];
				// The response IS a page. A window with more records than items
				// would be snapshotted incomplete and never re-read (rev426 O1).
				const total = (page as { totalCount?: number }).totalCount ?? 0;
				if (total > items.length) {
					throw new Error(
						`usage statistics ${kind} ${fromKey}..${toKey}: the provider holds ${total} records but answered ${items.length}; window too wide`,
					);
				}
				const daily = completeUsageWindow(items, fromKey, toKey);
				if (kind === "VOD") return daily;
				const options =
					await api.encoding.statistics.encodings.live.options.listByDateRange({
						// Query Dates serialize as UTC ISO timestamps, unlike daily's
						// local-calendar PATH Dates. Keep the two contracts separate.
						from: utcDayStart(fromKey),
						to: utcDayStart(toKey),
						limit: 100,
						offset: 0,
					});
				return mergeLiveOptionsStatistics(daily, options, fromKey, toKey);
			},
		};
	};
}

export type UsageSweepStats = {
	accounts: number;
	rowsUpserted: number;
	skippedNoDate: number;
	errors: string[];
};

export type UsageSweepDeps = {
	prisma: AppPrismaClient;
	providerFor(
		bitmovinAccountId: string,
		resourceScopeVersion: string,
	): Promise<UsageStatisticsProvider>;
	/** Internal maintenance only: reread all accounts/kinds through the normal
	 * bounded retention-window GET/upsert path, ignoring the cursor start. */
	rereadRetentionWindow?: boolean;
	now?: () => Date;
	log?: (line: string) => void;
};

/** The first day this sweep must read for one account × kind: the retention edge, or a re-read of the trailing days behind the cursor. */
export function usageSweepFrom(
	today: string,
	sweptThrough: string | null,
): string {
	const retentionEdge = addUtcDays(today, -(USAGE_RETENTION_DAYS - 1));
	if (sweptThrough === null) {
		return retentionEdge;
	}
	const reread = addUtcDays(sweptThrough, -USAGE_REREAD_DAYS);
	return reread > retentionEdge ? reread : retentionEdge;
}

function isRateLimit(err: unknown): boolean {
	return (err as { httpStatusCode?: number }).httpStatusCode === 429;
}

const readTime = (deps: UsageSweepDeps) =>
	deps.now?.() ?? usageReadTime(deps.prisma);

// Historical chunks advance the cursor too. Only a chunk covering its own
// UTC observation day earns the per-account, per-kind cooldown.
function completedRefreshDue(
	cursor: { sweptThrough: Date; sweptAt: Date },
	scopeSince: Date | null,
) {
	// Keep the historical watermark, but refresh the trailing days for the new
	// account scope even if the old one was refreshed within the last six hours.
	if (scopeSince && cursor.sweptAt < scopeSince) return null;
	return utcDayKey(cursor.sweptThrough) >= utcDayKey(cursor.sweptAt)
		? cursor.sweptAt.getTime() + USAGE_SWEEP_INTERVAL_MS
		: null;
}

/** Redis gates admission for the organization. A successful pair's durable
 * cursor still owns its six-hour cadence during partial retries and failover. */
export async function runScheduledUsageSweep(deps: UsageSweepDeps) {
	const schedule = { nextDueAt: Infinity };
	const stats = await collectUsageStatistics(deps, schedule);
	const partial = stats.errors.length > 0 || stats.skippedNoDate > 0;
	if (stats.rowsUpserted > 0 || partial) {
		const log = deps.log ?? ((line: string) => console.log(line));
		log(
			`[usage-sweep] accounts=${stats.accounts} rows=${stats.rowsUpserted} skipped=${stats.skippedNoDate} errors=${stats.errors.length}`,
		);
	}
	if (partial) return { retryAfterMs: USAGE_PARTIAL_RETRY_MS };
	if (Number.isFinite(schedule.nextDueAt)) {
		// A later recovery must not postpone a healthy pair's original due time.
		const remaining = schedule.nextDueAt - (await readTime(deps)).getTime();
		if (remaining < USAGE_SWEEP_INTERVAL_MS)
			return { retryAfterMs: Math.max(0, remaining) };
	}
	return true;
}

export function sweepUsageStatistics(deps: UsageSweepDeps) {
	return collectUsageStatistics(deps);
}

async function collectUsageStatistics(
	deps: UsageSweepDeps,
	schedule?: { nextDueAt: number },
): Promise<UsageSweepStats> {
	const now = await readTime(deps);
	const log = deps.log ?? ((line) => console.log(line));
	const today = utcDayKey(now);
	const retentionEdge = usageSweepFrom(today, null);
	const honorCooldown = schedule && !deps.rereadRetentionWindow;
	const stats: UsageSweepStats = {
		accounts: 0,
		rowsUpserted: 0,
		skippedNoDate: 0,
		errors: [],
	};
	const accounts = await deps.prisma.bitmovinAccount.findMany({
		select: { id: true, resourceScopeVersion: true, resourceScopeSince: true },
	});
	accountLoop: for (const account of accounts) {
		stats.accounts += 1;
		let provider: UsageStatisticsProvider | undefined;
		for (const kind of USAGE_STATISTIC_KINDS) {
			try {
				const cursor = await deps.prisma.usageSweepCursor.findUnique({
					where: {
						bitmovinAccountId_kind: { bitmovinAccountId: account.id, kind },
					},
					select: { id: true, sweptThrough: true, sweptAt: true },
				});
				let cursorId = cursor?.id;
				const due =
					cursor && completedRefreshDue(cursor, account.resourceScopeSince);
				if (honorCooldown && due !== null && due > now.getTime()) {
					schedule.nextDueAt = Math.min(schedule.nextDueAt, due);
					continue;
				}
				if (!provider) {
					try {
						provider = await deps.providerFor(
							account.id,
							account.resourceScopeVersion,
						);
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						stats.errors.push(`${account.id}: ${message}`);
						log(`[usage-sweep] account ${account.id}: ${message}`);
						if (isRateLimit(err)) break accountLoop;
						continue accountLoop;
					}
				}
				const from = usageSweepFrom(
					today,
					deps.rereadRetentionWindow === true || !cursor
						? null
						: utcDayKey(cursor.sweptThrough),
				);
				for (
					let start = from;
					start <= today;
					start = addUtcDays(start, USAGE_SWEEP_CHUNK_DAYS)
				) {
					const endCandidate = addUtcDays(start, USAGE_SWEEP_CHUNK_DAYS - 1);
					const end = endCandidate < today ? endCandidate : today;
					// A manual import can update these dates without touching the
					// cursor while we are reading a different account or window.
					const fetchedAt = await usageWindowReadTime(
						deps.prisma,
						account.id,
						account.resourceScopeVersion,
						deps.now,
					);
					const raws = await provider.listDaily(kind, start, end);
					const days = raws
						.map((raw) => summarizeProviderDay(kind, raw))
						.filter((d): d is NonNullable<typeof d> => {
							if (!d) stats.skippedNoDate += 1;
							return d !== null;
						})
						// provider order is not a contract (rev426 O2)
						.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
					if (schedule && days.length !== raws.length)
						throw new Error("Invalid statistics date");
					const outcome = await deps.prisma.$transaction(async (tx) => {
						// Backfills lock this same row. Never hold a transaction over the
						// network, and recheck freshness once other writers have committed.
						const owner = await lockUsageScope(tx, account.id);
						assertUsageScope(
							owner.resourceScopeVersion,
							account.resourceScopeVersion,
						);
						const latest = await tx.usageSweepCursor.findUnique({
							where: {
								bitmovinAccountId_kind: {
									bitmovinAccountId: account.id,
									kind,
								},
							},
							select: { id: true, sweptThrough: true, sweptAt: true },
						});
						// Reset takes the account lock and deletes both snapshots and
						// cursors. Only the first full-window read can start new history.
						if (!latest && (cursorId !== undefined || start !== retentionEdge))
							throw new Error("Usage statistics reset during refresh");
						if (latest) {
							const latestDue = completedRefreshDue(
								latest,
								account.resourceScopeSince,
							);
							if (
								latest.id !== cursorId ||
								latest.sweptAt > fetchedAt ||
								(honorCooldown &&
									latestDue !== null &&
									latestDue > now.getTime())
							)
								return { written: 0, cursorId: latest.id, final: latest };
						}
						const written = await storeUsageDays(
							tx,
							account.id,
							kind,
							days,
							fetchedAt,
						);
						const id = await advanceUsageSweepCursor(
							tx,
							account.id,
							kind,
							end,
							fetchedAt,
						);
						return {
							written,
							cursorId: id,
							final:
								end === today
									? { sweptThrough: utcDayStart(end), sweptAt: fetchedAt }
									: null,
						};
					});
					stats.rowsUpserted += outcome.written;
					if (!outcome.final) {
						// The first chunk of a cold start just established this cursor.
						cursorId = outcome.cursorId;
						continue;
					}
					if (schedule) {
						// A newer automatic import may have stopped after its first
						// chunk. Do not treat supersession as proof of full coverage.
						const next = completedRefreshDue(
							outcome.final,
							account.resourceScopeSince,
						);
						if (next === null)
							throw new Error("Usage refresh coverage incomplete");
						schedule.nextDueAt = Math.min(schedule.nextDueAt, next);
					}
					break;
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				stats.errors.push(`${account.id}/${kind}: ${message}`);
				log(`[usage-sweep] account ${account.id} ${kind}: ${message}`);
				// Never reuse the provider for the other kind after rotation.
				if (err instanceof UsageScopeChanged) continue accountLoop;
				// A rate limit is account-independent: stop this tick, the next
				// one resumes from every cursor exactly where it stood.
				if (isRateLimit(err)) break accountLoop;
			}
		}
	}
	return stats;
}
