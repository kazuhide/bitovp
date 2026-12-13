import {
	type summarizeProviderDay,
	type UsageStatisticKind,
	utcDayStart,
} from "@bitovp/core";
import type { AppPrismaClient, AppTransactionClient } from "@bitovp/db";

/** Use one clock across workers. Sample before contacting the provider, so
 * a slowly returning request cannot present itself as a newer snapshot. */
export async function usageReadTime(prisma: AppPrismaClient) {
	const [row] = await prisma.$queryRaw<
		{ now: Date }[]
	>`SELECT clock_timestamp() AS "now"`;
	if (!row) throw new Error("Usage statistics clock unavailable");
	return row.now;
}

export class UsageScopeChanged extends Error {
	constructor() {
		super("Usage account scope changed or no longer exists");
	}
}

export function assertUsageScope(actual: string | undefined, expected: string) {
	if (!actual || actual !== expected) throw new UsageScopeChanged();
}

/** Validate cached provider ownership before each new window. Read the clock
 * in the same statement, without holding a database lock over an SDK call. */
export async function usageWindowReadTime(
	prisma: AppPrismaClient,
	accountId: string,
	resourceScopeVersion: string,
	now?: () => Date,
) {
	const [row] = await prisma.$queryRaw<
		{ now: Date; resourceScopeVersion: string }[]
	>`
		SELECT clock_timestamp() AS "now", "resourceScopeVersion"
		FROM "BitmovinAccount" WHERE id = ${accountId}::uuid
	`;
	if (!row) throw new UsageScopeChanged();
	assertUsageScope(row.resourceScopeVersion, resourceScopeVersion);
	return now?.() ?? row.now;
}

/** Serialize with reset, rotation and all writers, then compare the current
 * revision against the one that supplied the SDK key and tenant together. */
export async function lockUsageScope(
	tx: AppTransactionClient,
	accountId: string,
) {
	const [owner] = await tx.$queryRaw<
		{ resourceScopeVersion: string; resourceScopeSince: Date | null }[]
	>`
		SELECT "resourceScopeVersion", "resourceScopeSince"
		FROM "BitmovinAccount" WHERE id = ${accountId}::uuid FOR UPDATE
	`;
	if (!owner?.resourceScopeVersion) throw new UsageScopeChanged();
	return owner;
}

/** All usage writers hold the same account row lock in their transaction.
 * A manual backfill can overlap the routine sweep without updating a cursor,
 * so compare each day's observation time as well. Ties keep committed data. */
export async function storeUsageDays(
	tx: AppTransactionClient,
	accountId: string,
	kind: UsageStatisticKind,
	days: NonNullable<ReturnType<typeof summarizeProviderDay>>[],
	fetchedAt: Date,
) {
	if (!days.length) return 0;
	const newer = await tx.usageDailyStatistic.findMany({
		where: {
			bitmovinAccountId: accountId,
			kind,
			date: { in: days.map((day) => utcDayStart(day.date)) },
			fetchedAt: { gte: fetchedAt },
		},
		select: { date: true },
	});
	const protectedDays = new Set(newer.map((row) => row.date.getTime()));
	let written = 0;
	for (const day of days) {
		const date = utcDayStart(day.date);
		if (protectedDays.has(date.getTime())) continue;
		const snapshot = {
			bytesEncoded: day.bytesEncoded,
			timeEncodedS: day.timeEncodedS,
			bytesEgress: day.bytesEgress,
			billableMinutes: day.billableMinutes,
			breakdown: day.breakdown,
			fetchedAt,
		};
		const key = { bitmovinAccountId: accountId, date, kind };
		await tx.usageDailyStatistic.upsert({
			where: { bitmovinAccountId_date_kind: key },
			create: { ...key, ...snapshot },
			update: snapshot,
		});
		written++;
	}
	return written;
}
