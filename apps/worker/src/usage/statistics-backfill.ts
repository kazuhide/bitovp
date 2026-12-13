import {
	addUtcDays,
	summarizeProviderDay,
	USAGE_BACKFILL_SETTING_PREFIX,
	USAGE_STATISTIC_KINDS,
	type UsageBackfillProgress,
	usageBackfillJobSchema,
	usageBackfillProgressSchema,
	utcDayStart,
} from "@bitovp/core";
import type { AppPrismaClient, AppTransactionClient } from "@bitovp/db";
import { advanceUsageSweepCursor } from "./cursor";
import {
	assertUsageScope,
	lockUsageScope,
	storeUsageDays,
	usageWindowReadTime,
} from "./statistics-store";
import {
	completeUsageWindow,
	USAGE_SWEEP_CHUNK_DAYS,
	type UsageSweepDeps,
} from "./statistics-sweep";

type BackfillJob = {
	timestamp?: number;
	data: unknown;
	progress: unknown;
	updateProgress(progress: UsageBackfillProgress): Promise<unknown>;
};

/** Provider reads and idempotent snapshots only. No application-job filter. */
export function createUsageBackfillProcessor(deps: {
	prisma: AppPrismaClient;
	providerFor: UsageSweepDeps["providerFor"];
}) {
	return async (job: BackfillJob) => {
		const data = usageBackfillJobSchema.parse(job.data);
		const days =
			(utcDayStart(data.to).getTime() - utcDayStart(data.from).getTime()) /
				86_400_000 +
			1;
		const totalChunks = Math.ceil(days / USAGE_SWEEP_CHUNK_DAYS) * 2;
		const previous = usageBackfillProgressSchema.safeParse(job.progress);
		const progress: UsageBackfillProgress = previous.success
			? previous.data
			: {
					completedChunks: 0,
					totalChunks,
					rowsUpserted: 0,
					through: {},
				};
		let expectedChunks = 0;
		let expectedRows = 0;
		for (const through of Object.values(progress.through)) {
			const processedDays =
				(utcDayStart(through).getTime() - utcDayStart(data.from).getTime()) /
					86_400_000 +
				1;
			if (
				processedDays < 1 ||
				through > data.to ||
				(through !== data.to && processedDays % USAGE_SWEEP_CHUNK_DAYS !== 0)
			) {
				throw new Error("Invalid statistics import checkpoint");
			}
			expectedChunks += Math.ceil(processedDays / USAGE_SWEEP_CHUNK_DAYS);
			expectedRows += processedDays;
		}
		if (
			progress.totalChunks !== totalChunks ||
			progress.completedChunks !== expectedChunks ||
			progress.rowsUpserted !== expectedRows
		) {
			throw new Error("Invalid statistics import checkpoint");
		}
		const assertOwner = async (tx: AppTransactionClient) => {
			// Wait for the POST transaction to commit its marker before reading it.
			const owner = await lockUsageScope(tx, data.accountId);
			if (data.resourceScopeVersion)
				assertUsageScope(owner.resourceScopeVersion, data.resourceScopeVersion);
			if (progress.resourceScopeVersion)
				assertUsageScope(
					owner.resourceScopeVersion,
					progress.resourceScopeVersion,
				);
			// Legacy jobs have neither pin. Never bind an old checkpoint to an
			// account scope that appeared after BullMQ enqueued the job.
			if (
				!data.resourceScopeVersion &&
				!progress.resourceScopeVersion &&
				owner.resourceScopeSince &&
				(!Number.isFinite(job.timestamp) ||
					(job.timestamp ?? 0) <= owner.resourceScopeSince.getTime())
			)
				throw new Error("Statistics import predates the account scope");
			const markers = await tx.$queryRaw<{ value: unknown }[]>`
				SELECT value FROM "AppSetting" WHERE key = ${`${USAGE_BACKFILL_SETTING_PREFIX}${data.accountId}`} FOR UPDATE
			`;
			if (markers[0]?.value !== data.generation)
				throw new Error("Statistics import canceled by reset");
			return owner.resourceScopeVersion;
		};
		try {
			const resourceScopeVersion = await deps.prisma.$transaction(assertOwner);
			progress.resourceScopeVersion = resourceScopeVersion;
			await job.updateProgress(progress);
			const provider = await deps.providerFor(
				data.accountId,
				resourceScopeVersion,
			);
			for (const kind of USAGE_STATISTIC_KINDS) {
				const through = progress.through[kind];
				for (
					let start = through ? addUtcDays(through, 1) : data.from;
					start <= data.to;
					start = addUtcDays(start, USAGE_SWEEP_CHUNK_DAYS)
				) {
					const endCandidate = addUtcDays(start, USAGE_SWEEP_CHUNK_DAYS - 1);
					const end = endCandidate < data.to ? endCandidate : data.to;
					const fetchedAt = await usageWindowReadTime(
						deps.prisma,
						data.accountId,
						resourceScopeVersion,
					);
					const rows = completeUsageWindow(
						await provider.listDaily(kind, start, end),
						start,
						end,
					);
					await deps.prisma.$transaction(async (tx) => {
						// Reset removes this row before deleting statistics. Holding its
						// lock through the writes closes the check/delete/write race.
						await assertOwner(tx);
						const days = rows.map((raw) => {
							const day = summarizeProviderDay(kind, raw);
							if (!day) throw new Error("Invalid statistics date");
							return day;
						});
						await storeUsageDays(tx, data.accountId, kind, days, fetchedAt);
						if (data.automatic)
							await advanceUsageSweepCursor(
								tx,
								data.accountId,
								kind,
								end,
								fetchedAt,
							);
					});
					progress.through[kind] = end;
					progress.completedChunks += 1;
					// The checkpoint counts covered dates, including dates for which a
					// newer snapshot was already committed during the provider read.
					progress.rowsUpserted += rows.length;
					await job.updateProgress(progress);
				}
			}
			return progress;
		} catch {
			// Provider errors may contain request credentials. Queue status is public.
			throw new Error("Statistics import failed; retry the request.");
		}
	};
}
