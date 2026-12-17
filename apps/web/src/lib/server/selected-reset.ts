import {
	completeWatchSync,
	resetWatchRoutes,
} from "@/lib/watch/aws-route-sync";
import "server-only";
import {
	cipherFromEnv,
	FEATURE_FLAGS_KEY,
	type SecretCipher,
	USAGE_BACKFILL_SETTING_PREFIX,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	autoTriggerKey,
	type Prisma,
	retainLibraryInputsBeforeJobDeletion,
} from "@bitovp/db";
import { isJobDeletionBlocked } from "@/lib/job-status";
import {
	RESET_CATALOG,
	RESET_PROTECTED_EDITING_MODELS,
	type ResetCategory,
	type ResetTable,
	requiredResetCategories,
} from "@/lib/reset-selection";
import { WEBHOOK_HISTORY_RESET_KEY } from "@/lib/webhook-delivery";
import { assertStandaloneVodWorkIdleForReset } from "./delete-jobs";
import {
	assertNoJobEvidenceReferences,
	countJobEvidenceReferences,
	isForeignKeyViolation,
} from "./job-evidence-retention";
import {
	cleanupDeletedMoqArchives,
	type MoqArchiveCleanupSnapshot,
	snapshotMoqArchiveCleanup,
} from "./moq-archive-cleanup";
import {
	collectEncoderPointers,
	disarmWatchFoldersForReset,
	type ResetOutcome,
	resetBlockingFeederWhere,
} from "./reset";
import { snapshotResetCleanup } from "./reset-cleanup-snapshot";
import { assertResetLiveAnalyses } from "./reset-live-analyses";
import { VMAF_REQUIRED_PARENT_STATUSES } from "./vmaf-retention";

type ResetClient = AppPrismaClient | AppTransactionClient;
type Count = {
	category: ResetCategory;
	count: number;
	protectedCount?: number;
};
const protectedEditingModels = new Set<string>(RESET_PROTECTED_EDITING_MODELS);

function delegate(prisma: ResetClient, model: ResetTable) {
	return prisma[model] as unknown as {
		count(args?: unknown): Promise<number>;
		deleteMany(args?: unknown): Promise<{ count: number }>;
		updateMany(args?: unknown): Promise<{ count: number }>;
	};
}

export class SelectedResetPublisherActive extends Error {
	constructor() {
		super(
			"Confirm that the pseudo-live publisher has stopped before clearing its operating history",
		);
	}
}

export class SelectedResetFileQcActive extends Error {
	constructor() {
		super("File QC or remediation work is still active");
	}
}

type VmafBlocker =
	| "VMAF_REPORT_REQUIRED"
	| "VMAF_MEASUREMENT_ACTIVE"
	| "WATCH_S3_HANDOFF_PENDING";
export class SelectedResetVmafActive extends Error {
	constructor(readonly code: VmafBlocker) {
		super(
			"Keep the encoding job and its automatic report until measurement and delivery have settled",
		);
	}
}

export class SelectedResetBlocked extends Error {
	constructor() {
		super("Reset selection is missing required categories");
	}
}

export class SelectedResetCmafBlocked extends Error {
	readonly code = "RESET_CMAF_OPERATION_PENDING";
	constructor() {
		super(
			"Review the CMAF operation in Encoding resources before resetting Bitmovin accounts.",
		);
	}
}

async function resetSavedBitmovinAccounts(tx: AppTransactionClient) {
	const [result] = await tx.$queryRaw<
		{ deleted: number; cmaf_blocked: boolean }[]
	>`SELECT * FROM public.bitovp_reset_saved_accounts()`;
	if (!result) throw new Error("Account reset returned no result.");
	if (result.cmaf_blocked) throw new SelectedResetCmafBlocked();
	return result.deleted;
}

export class SelectedResetLibraryEditingBlocked extends Error {
	readonly code = "RESET_LIBRARY_EDITING_REFERENCES";
	constructor(public readonly protectedCount: number) {
		super(
			"Library editing history must be retained; reset cannot delete its referenced Library data or credentials",
		);
	}
}

// These rows still authorize a queued START or a STOP recovery pass. Count
// and delete against the same predicate so the confirmation matches the reset.
const operativeSchedule: Prisma.LiveScheduleWhereInput = {
	status: "FIRED",
	OR: [
		{ action: "STOP", outcome: "PENDING" },
		{
			action: "STOP",
			outcome: "UNKNOWN",
			liveChannel: { status: "STOPPING" },
		},
		{
			action: "START",
			outcome: { in: ["PENDING", "UNKNOWN"] },
			liveChannel: { status: { in: ["CREATED", "PROVISIONING"] } },
		},
	],
};

export async function hasActiveFileQcWork(
	prisma: ResetClient,
	selected: ReadonlySet<ResetCategory>,
) {
	const includesReports = selected.has("fileQcReports");
	if (!includesReports && !selected.has("vodJobs")) return false;
	const where = {
		OR: [
			{ status: { notIn: ["FINISHED", "ERROR", "CANCELED"] } },
			{ leaseUntil: { gt: new Date() } },
		],
	} satisfies Prisma.FileQcJobWhereInput & Prisma.RemediationJobWhereInput;
	const [qcJobs, remediations, promotions] = await Promise.all([
		includesReports ? prisma.fileQcJob.count({ where }) : 0,
		includesReports ? prisma.remediationJob.count({ where }) : 0,
		prisma.encodingJob.count({
			where: {
				fileQcPublicationPhase: {
					in: ["ADMITTED", "AWAITING_FILE_QC", "PROMOTING"],
				},
			},
		}),
	]);
	return qcJobs > 0 || remediations > 0 || promotions > 0;
}

/** A selected reset can transfer ordinary encodes to provider cleanup,
 * but cannot transfer a measurement, a parked gate or a Watch receipt.
 * A failed gate's current report can go with an explicitly deleted parent. */
export async function selectedVmafBlocker(
	prisma: ResetClient,
	selected: ReadonlySet<ResetCategory>,
): Promise<VmafBlocker | null> {
	const jobs = selected.has("vodJobs");
	if (!jobs && !selected.has("vmafMeasurements")) return null;
	const keepReport = VMAF_REQUIRED_PARENT_STATUSES.filter(
		(status) => !jobs || isJobDeletionBlocked(status),
	);
	const [blocked] = await prisma.$queryRaw<{ code: VmafBlocker }[]>`
		SELECT 'VMAF_MEASUREMENT_ACTIVE' AS code FROM "VmafJob" report
		WHERE report.mode='VOD' AND report."encodingJobId" IS NOT NULL
			AND report.status IN ('PENDING','RUNNING')
		UNION ALL
		SELECT 'VMAF_REPORT_REQUIRED' FROM "EncodingJob" job
		WHERE (${jobs}::boolean AND (
			job.status='AWAITING_QC' OR
			(job.status IN ('QUEUED', 'RUNNING') AND job."watchContinuationId" IS NOT NULL)
		)) OR (
			job.status::text = ANY(${keepReport}::text[]) AND EXISTS (
				SELECT 1 FROM "VmafJob" report
				WHERE report."organizationId"=job."organizationId" AND report."encodingJobId"=job.id
					AND report.mode='VOD' AND report."triggerKey" = ${autoTriggerKey("")} || job.id::text
			)
		)
		UNION ALL
		SELECT 'WATCH_S3_HANDOFF_PENDING' FROM "EncodingJob" job
		WHERE ${jobs}::boolean AND job.status IN ('QUEUED', 'RUNNING') AND (
			job."createdBy" IN ('worker:watch-sweep','worker:watch') OR
			job."watchSourceDetached" OR
			job."watchHandoff" IS NOT NULL OR
			EXISTS (SELECT 1 FROM "WatchedObject" upload
				WHERE upload."organizationId"=job."organizationId" AND upload."encodingJobId"=job.id)
		)
		LIMIT 1
	`;
	return blocked?.code ?? null;
}

async function countProtectedEditing(prisma: ResetClient): Promise<number> {
	return (
		await Promise.all(
			RESET_PROTECTED_EDITING_MODELS.map((model) =>
				delegate(prisma, model).count({}),
			),
		)
	).reduce((sum, count) => sum + count, 0);
}

/** All choices are counted, including choices currently left unchecked. */
export async function countResetCategories(
	prisma: ResetClient,
	categories?: ReadonlySet<ResetCategory>,
): Promise<Count[]> {
	return Promise.all(
		RESET_CATALOG.map(async (entry) => {
			const counts = await Promise.all(
				entry.models.map((model) =>
					delegate(prisma, model)
						.count(
							model === "liveSchedule" &&
								categories &&
								!categories.has("liveChannels")
								? { where: { NOT: operativeSchedule } }
								: model === "vmafComputeCredential"
									? { where: { disabledAt: null } }
									: model === "vmafExecutionProfile"
										? { where: { resetAt: null } }
										: "where" in entry
											? { where: entry.where }
											: {},
						)
						.then((count) => ({ model, count })),
				),
			);
			const protectedCount =
				entry.category === "vodJobs"
					? await countJobEvidenceReferences(prisma)
					: counts
							.filter(({ model }) => protectedEditingModels.has(model))
							.reduce((sum, row) => sum + row.count, 0);
			return {
				category: entry.category,
				count: counts.reduce((sum, row) => sum + row.count, 0),
				...(protectedCount > 0 ? { protectedCount } : {}),
			};
		}),
	);
}

export type SelectedResetOutcome = Omit<ResetOutcome, "counts"> & {
	counts: Record<string, number>;
	deletedCounts: Count[];
	requiresSetup: false;
	cleanupTaskId: string | null;
};

export async function deleteSelectedData(
	prisma: AppPrismaClient,
	categories: readonly ResetCategory[],
	cipher: SecretCipher = {
		encrypt: (value, aad) => cipherFromEnv().encrypt(value, aad),
		decrypt: (value, aad) => cipherFromEnv().decrypt(value, aad),
	},
): Promise<SelectedResetOutcome> {
	const selected = new Set(categories);
	if (
		!selected.size ||
		requiredResetCategories(categories).some(
			(category) => !selected.has(category),
		)
	) {
		throw new SelectedResetBlocked();
	}
	if (selected.has("vodJobs")) await assertNoJobEvidenceReferences(prisma);
	for (let attempt = 0; ; attempt++) {
		let moqArchives: MoqArchiveCleanupSnapshot[] = [];
		try {
			const outcome = await prisma.$transaction(
				async (tx) => {
					if (await hasActiveFileQcWork(tx, selected))
						throw new SelectedResetFileQcActive();
					if (selected.has("applicationSettings")) {
						// The collector locks the flag before its Live channel. Take
						// the same first lock order when both will be deleted.
						await tx.$queryRaw`SELECT "key" FROM "AppSetting" WHERE "key" = ${FEATURE_FLAGS_KEY} FOR UPDATE`;
					} else if (selected.has("auditHistory")) {
						// Wait for admitted collectors and invalidate a Serializable
						// reset snapshot that predates a collector's committed insert.
						await tx.appSetting.updateMany({
							where: { key: FEATURE_FLAGS_KEY },
							data: { updatedAt: new Date() },
						});
					}
					const clearsUsage =
						selected.has("usageStatistics") ||
						selected.has("bitmovinAccounts") ||
						selected.has("applicationSettings");
					if (clearsUsage) {
						await tx.$queryRaw`SELECT id FROM "BitmovinAccount" ORDER BY id FOR UPDATE`;
					}
					// Same lock order as capture: job, then source. A late capture cannot
					// resurrect erased library data from retained FINISHED history.
					await tx.$queryRaw`SELECT id FROM "EncodingJob" ORDER BY id FOR UPDATE`;
					const vmafBlocker = await selectedVmafBlocker(tx, selected);
					if (vmafBlocker) throw new SelectedResetVmafActive(vmafBlocker);
					// Publication pins the report and authorizes delivery under this parent lock.
					if (await hasActiveFileQcWork(tx, selected))
						throw new SelectedResetFileQcActive();
					if (
						selected.has("liveChannels") ||
						selected.has("verificationHistory")
					) {
						// Snapshot ownership and delete children under the same channel-first
						// order as owned finalizers, including delayed provider responses.
						await tx.$queryRaw`SELECT id FROM "LiveChannel" ORDER BY id FOR UPDATE`;
						if (selected.has("liveChannels")) await assertResetLiveAnalyses(tx);
					}
					if (selected.has("pseudoLiveFeeds")) {
						await tx.$queryRaw`SELECT id FROM "FeederSession" ORDER BY id FOR UPDATE`;
						if (
							await tx.feederSession.count({
								where: resetBlockingFeederWhere(),
							})
						)
							throw new SelectedResetPublisherActive();
					}
					if (selected.has("contentLibrary")) {
						await tx.$queryRaw`SELECT id FROM "LibrarySource" ORDER BY id FOR UPDATE`;
						const protectedCount = await countProtectedEditing(tx);
						if (protectedCount > 0)
							throw new SelectedResetLibraryEditingBlocked(protectedCount);
					}
					if (selected.has("vodJobs")) {
						await assertNoJobEvidenceReferences(tx);
						await assertStandaloneVodWorkIdleForReset(tx);
					}
					if (selected.has("vodJobs") && !selected.has("contentLibrary"))
						await retainLibraryInputsBeforeJobDeletion(tx);
					if (clearsUsage) {
						await tx.appSetting.deleteMany({
							where: { key: { startsWith: USAGE_BACKFILL_SETTING_PREFIX } },
						});
					}
					if (
						selected.has("webhookRegistrations") ||
						selected.has("applicationSettings")
					) {
						await tx.$queryRaw`SELECT id FROM "WebhookRegistration" ORDER BY id FOR UPDATE`;
					}
					const cleanupTaskId = await snapshotResetCleanup(
						tx,
						selected,
						cipher,
					);
					const encoders = await collectEncoderPointers(
						tx as unknown as AppPrismaClient,
						{
							vodJobs: selected.has("vodJobs"),
							liveChannels: selected.has("liveChannels"),
						},
					);
					if (selected.has("liveChannels"))
						moqArchives = await snapshotMoqArchiveCleanup(tx);
					if (selected.has("contentLibrary") && !selected.has("vodJobs")) {
						await tx.encodingJob.updateMany({
							where: {},
							data: { libraryCaptureSuppressed: true },
						});
					}
					const counts: Record<string, number> = {};
					const watchRoutes = selected.has("watchFolders")
						? await resetWatchRoutes(tx, true)
						: [];
					let disarmed: { id: string; name: string }[] = [];
					if (
						selected.has("watchFolderHistory") &&
						!selected.has("watchFolders")
					) {
						const watchReset = await disarmWatchFoldersForReset(tx);
						watchRoutes.push(...watchReset.watchRoutes);
						counts.watchRuleDisarmed = watchReset.count;
						disarmed = watchReset.disarmed;
					}
					const deletedCounts: Count[] = [];
					for (const entry of RESET_CATALOG) {
						if (!selected.has(entry.category)) continue;
						let count = 0;
						for (const model of entry.models) {
							// Guarded empty above; these immutable dependency chains are never reset-deleted.
							if (protectedEditingModels.has(model)) continue;
							if (model === "bitmovinAccount") {
								const removed = await resetSavedBitmovinAccounts(tx);
								counts[model] = removed;
								count += removed;
								continue;
							}
							// Erase the selectable credential immediately; immutable material
							// remains private so task snapshots can still tear down cloud resources.
							const deleted =
								model === "liveSchedule" && !selected.has("liveChannels")
									? await tx.liveSchedule.deleteMany({
											where: { NOT: operativeSchedule },
										})
									: model === "vmafComputeCredential"
										? await delegate(tx, model).updateMany({
												where: { disabledAt: null },
												data: { disabledAt: new Date() },
											})
										: model === "vmafExecutionProfile"
											? await delegate(tx, model).updateMany({
													where: { resetAt: null },
													data: {
														enabled: false,
														resetAt: new Date(),
														version: { increment: 1 },
													},
												})
											: await delegate(tx, model).deleteMany(
													"where" in entry ? { where: entry.where } : {},
												);
							// Disjoint halves of alertRule must retain separate audit counts.
							counts[model === "alertRule" ? entry.category : model] =
								deleted.count;
							count += deleted.count;
						}
						deletedCounts.push({ category: entry.category, count });
					}
					// Keep the tenant coverage boundary in the same transaction as the purge.
					// Registration rows and completed jobs can survive a history-only reset.
					if (
						selected.has("webhookHistory") &&
						!selected.has("webhookRegistrations")
					) {
						const key = WEBHOOK_HISTORY_RESET_KEY;
						// Registration timestamps are generated by PostgreSQL. Keep
						// coverage conservative even if the web host's clock drifts.
						const [reset] = await tx.$queryRaw<
							{ cutoff: Date }[]
						>`SELECT clock_timestamp()::timestamptz(3) AS cutoff`;
						if (!reset) throw new Error("Missing history cutoff");
						const value = reset.cutoff.toISOString();
						await tx.appSetting.upsert({
							where: { key },
							create: { key, value },
							update: { value },
						});
					}
					return {
						counts,
						cleanupTaskId,
						disarmed,
						encoders,
						deletedCounts,
						requiresSetup: false as const,
						watchRoutes,
					};
				},
				{ isolationLevel: "Serializable", timeout: 120_000, maxWait: 10_000 },
			);
			const { watchRoutes, ...result } = outcome;
			await completeWatchSync(prisma, watchRoutes);
			await cleanupDeletedMoqArchives(moqArchives);
			return result;
		} catch (error) {
			if (selected.has("vodJobs") && isForeignKeyViolation(error))
				await assertNoJobEvidenceReferences(prisma);
			if (
				isForeignKeyViolation(error) &&
				(await hasActiveFileQcWork(prisma, selected))
			) {
				throw new SelectedResetFileQcActive();
			}
			const conflict = error as { code?: string; meta?: { code?: string } };
			if (
				selected.has("contentLibrary") &&
				(conflict.code === "P2003" ||
					(conflict.code === "P2010" && conflict.meta?.code === "23503"))
			) {
				const protectedCount = await countProtectedEditing(prisma);
				if (protectedCount > 0)
					throw new SelectedResetLibraryEditingBlocked(protectedCount);
			}
			if (
				attempt >= 5 ||
				!(
					conflict.code === "P2034" ||
					(conflict.code === "P2010" &&
						["40001", "40P01"].includes(conflict.meta?.code ?? ""))
				)
			)
				throw error;
		}
	}
}
