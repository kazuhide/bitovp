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
