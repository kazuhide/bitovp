import type { AppTransactionClient } from "./client";

/** Use one database clock for creation and discovery while preserving lease comparisons. */
export async function fileQcDiscoveryClock(prisma: AppTransactionClient) {
	const [clock] = await prisma.$queryRaw<{ now: Date; createdThrough: Date }[]>`
		WITH clock AS MATERIALIZED (
			SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS "now"
		)
		SELECT "now", "now"::timestamp(3) AS "createdThrough" FROM clock
	`;
	if (!clock) throw new Error("File QC database clock unavailable");
	return clock;
}
