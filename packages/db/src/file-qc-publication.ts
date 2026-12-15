import {
	allowsFileQcPublication,
	checkDeliveryCommitment,
	compareFileQcVideoTimelines,
	compileFileQcStagingOperations,
	deliverySpecMetaSchema,
	type EncodingPlan,
	encodingPlanSchema,
	FILE_QC_ALGORITHM_VERSION,
	type FileQcDeliveredReceipt,
	type FileQcPublicationAdmission,
	type FileQcPublicationIntent,
	type FileQcTargetIdentity,
	fileQcDeliveredReceiptSchema,
	fileQcPromotionReadiness,
	fileQcPublicationAdmissionSchema,
	fileQcPublicationIntentSchema,
	fileQcTargetIdentitySchema,
	fileQcVideoTimelineSchema,
	historicalEncodingPlanSchema,
	initStepLog,
	isNamedFileQcConflictVersion,
	isPublicationStagingKey,
	matchesFileQcTargetIdentity,
	mayBeginFileQcPromotion,
	mayCompleteFileQcPublication,
	mayRejectFirstFileQcPublicationConflict,
	outputFilePath,
	qcProfileRulesSchema,
	type StoredDeliveryPreset,
	standardFileQcStageChecks,
	stepLogSchema,
	storedDeliveryPresetId,
	verificationRequestSha256,
} from "@bitovp/core";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import type {
	EncodingJob,
	FileQcFinding,
	FileQcJob,
	FileQcStatus,
	Prisma,
} from "../generated/client";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	dbSql,
} from "./client";
import { matchesFileQcAac } from "./file-qc-aac";
import {
	createFileQcJobInTransaction,
	currentFileQcTransfer,
	FileQcInvalidRequest,
	type FileQcSourceIdentity,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	requireFileQcOrganization,
} from "./file-qc-admission";
import { FILE_QC_GATE_FINDING_SELECT, fileQcReportGate } from "./file-qc-gate";
import { fileQcDatabaseTime } from "./file-qc-jobs";

export const ENCODING_ATTEMPT_LEASE_MS = 10 * 60 * 1_000;

export function attemptLeaseAvailable(now: Date): {
	OR: [{ attemptClaimedAt: null }, { attemptClaimedAt: { lt: Date } }];
} {
	return {
		OR: [
			{ attemptClaimedAt: null },
			{
				attemptClaimedAt: {
					lt: new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS),
				},
			},
		],
	};
}

function publicationAttemptLeaseAvailable(now: Date) {
	return {
		// A claim written by a fast Worker before the database clock fence cannot hold the lease.
		OR: [...attemptLeaseAvailable(now).OR, { attemptClaimedAt: { gt: now } }],
	} satisfies Prisma.EncodingJobWhereInput;
}

const terminalReportStatuses: FileQcStatus[] = [
	"FINISHED",
	"ERROR",
	"CANCELED",
];

const completedStagingWhere = {
	fileQcPublicationPhase: "ADMITTED",
	bitmovinEncodingId: { not: null },
	AND: [
		{ stepLog: { path: ["-1", "kind"], equals: "AWAIT_ENCODING" } },
		{ stepLog: { path: ["-1", "status"], equals: "DONE" } },
		{ stepLog: { path: ["-1", "response", "status"], equals: "FINISHED" } },
	],
} satisfies Prisma.EncodingJobWhereInput;

const cancelingStagingWhere = {
	fileQcPublicationPhase: "ADMITTED",
	cancelRequested: true,
} satisfies Prisma.EncodingJobWhereInput;

const pristineStagingWhere = {
	fileQcPublicationPhase: "ADMITTED",
	cancelRequested: false,
	bitmovinEncodingId: null,
	doneSteps: 0,
	qcOverriddenAt: null,
} satisfies Prisma.EncodingJobWhereInput;

const FILE_QC_PUBLICATION_RECOVERY_BATCH = 20;

/**
 * Classify the retained journal before limiting recovery candidates. The
 * processor still verifies the compiled plan, provider IDs and its live claim.
 */
async function findResumableFileQcStagingIds(
	tx: AppTransactionClient,
	organizationId: string,
	scope: Prisma.Sql,
	allowUnstarted: boolean,
) {
	const jobs = await tx.$queryRaw<{ id: string }[]>`
		SELECT job.id FROM "EncodingJob" AS job
		CROSS JOIN LATERAL (
			SELECT CASE jsonb_typeof(job."stepLog")
				WHEN 'array' THEN job."stepLog" ELSE '[]'::jsonb
			END AS entries
		) AS journal
		CROSS JOIN LATERAL (
			SELECT jsonb_array_length(journal.entries) AS total
		) AS journal_length
		WHERE job."organizationId" = ${organizationId}::uuid
			AND job.status = 'RUNNING' AND job."fileQcPublicationPhase" = 'ADMITTED'
			AND job."qcOverriddenAt" IS NULL AND NOT job."cancelRequested"
			AND (${scope})
			AND journal.entries -> -2 ->> 'kind' = 'START_ENCODING'
			AND journal.entries -> -1 ->> 'kind' = 'AWAIT_ENCODING'
			AND (
				(${allowUnstarted} AND job."doneSteps" BETWEEN 0 AND journal_length.total - 2)
				OR (job."doneSteps" = journal_length.total - 1 AND job."bitmovinEncodingId" IS NOT NULL)
			)
			AND NOT EXISTS (
				SELECT 1 FROM jsonb_array_elements(journal.entries)
					WITH ORDINALITY AS step(entry, ordinal)
				WHERE (CASE
					WHEN jsonb_typeof(step.entry) <> 'object' THEN false
					WHEN step.ordinal <= job."doneSteps" THEN
						step.entry ->> 'status' = 'DONE' AND (
							(step.ordinal = journal_length.total - 1
								AND step.entry -> 'response' -> 'started' = 'true'::jsonb)
							OR (
								step.ordinal < journal_length.total - 1
								AND left(step.entry ->> 'kind', 7) = 'CREATE_'
								AND jsonb_typeof(step.entry -> 'resourceId') = 'string'
								AND btrim(step.entry ->> 'resourceId') <> ''
								AND NOT (step.entry ?| ARRAY['error', 'adoptExistingOnly',
									'childCreateDispatch', 'roleDeliveryBlocked', 'roleStorageCreate'])
								AND (NOT (step.entry ? 'resourceAccount')
									OR step.entry -> 'resourceAccount' ->> 'id' = job."bitmovinAccountId"::text)
							)
						)
					WHEN step.ordinal = journal_length.total
						AND job."doneSteps" = journal_length.total - 1 THEN
						step.entry ->> 'status' IN ('PENDING', 'RUNNING')
					ELSE
						(step.ordinal >= journal_length.total - 1
							OR left(step.entry ->> 'kind', 7) = 'CREATE_')
						AND step.entry ->> 'status' = 'PENDING'
						AND step.entry - ARRAY['step', 'kind', 'payload', 'refs', 'status'] = '{}'::jsonb
				END) IS NOT TRUE
			)
			AND EXISTS (
				SELECT 1 FROM jsonb_array_elements(journal.entries) AS encoding(entry)
				WHERE encoding.entry ->> 'kind' = 'CREATE_ENCODING'
					AND encoding.entry ->> 'step' = journal.entries -> -2 -> 'refs' ->> 'encodingId'
					AND encoding.entry ->> 'step' = journal.entries -> -1 -> 'refs' ->> 'encodingId'
					AND job."bitmovinEncodingId" IS NOT DISTINCT FROM encoding.entry ->> 'resourceId'
			)
		ORDER BY job."updatedAt" ASC, job.id ASC
		LIMIT ${FILE_QC_PUBLICATION_RECOVERY_BATCH}
	`;
	return jobs.map(({ id }) => id);
}

async function hasResumableFileQcStaging(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
	allowUnstarted: boolean,
) {
	const matches = await findResumableFileQcStagingIds(
		tx,
		organizationId,
		dbSql`job.id = ${id}::uuid`,
		allowUnstarted,
	);
	return matches.length > 0;
}

const awaitingPromotionWhere = {
	fileQcPublicationPhase: "AWAITING_FILE_QC",
	qcOverriddenAt: null,
	OR: [
		{ fileQcPublicationReportId: null },
		{
			fileQcPublicationReport: {
				is: {
					status: { in: terminalReportStatuses },
					finishedAt: { not: null },
				},
			},
		},
	],
} satisfies Prisma.EncodingJobWhereInput;

/** This bounded read schedules work. The processor must still acquire the attempt. */
export async function findRecoverableFileQcPublications(
	prisma: AppPrismaClient,
	{ recoverStaging = false, allowNewPromotion = true } = {},
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const now = await fileQcDatabaseTime(tx);
		const staleBefore = new Date(now.getTime() - 30_000);
		const expiredBefore = new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS);
		const resumable = recoverStaging
			? await findResumableFileQcStagingIds(
					tx,
					organizationId,
					dbSql`
						(job."updatedAt" < ${staleBefore} OR job."updatedAt" > ${now})
						AND (job."attemptClaimedAt" IS NULL OR
							job."attemptClaimedAt" < ${expiredBefore} OR job."attemptClaimedAt" > ${now})
					`,
					allowNewPromotion,
				)
			: [];
		const jobs = await tx.encodingJob.findMany({
			where: {
				organizationId,
				AND: [
					publicationAttemptLeaseAvailable(now),
					{
						OR: [
							{ updatedAt: { lt: staleBefore } },
							{ updatedAt: { gt: now } },
							{ cancelRequested: true },
						],
					},
					{
						OR: [
							{ status: "QUEUED", ...cancelingStagingWhere },
							...(recoverStaging
								? [{ status: "QUEUED", ...pristineStagingWhere } as const]
								: []),
							{
								status: "RUNNING",
								OR: [
									cancelingStagingWhere,
									{ ...completedStagingWhere, qcOverriddenAt: null },
									...(resumable.length > 0 ? [{ id: { in: resumable } }] : []),
									{ fileQcPublicationPhase: "PROMOTING" },
									{
										fileQcPublicationPhase: "AWAITING_FILE_QC",
										cancelRequested: true,
									},
									...(allowNewPromotion ? [awaitingPromotionWhere] : []),
								],
							},
						],
					},
				],
			},
			select: {
				id: true,
				organizationId: true,
				status: true,
				cancelRequested: true,
			},
			orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
			take: FILE_QC_PUBLICATION_RECOVERY_BATCH,
		});
		return jobs.map(({ id, organizationId, status, cancelRequested }) => ({
			id,
			organizationId,
			...(status === "QUEUED" && !cancelRequested
				? { initialDelivery: true as const }
				: {}),
		}));
	});
}

/** Positive authorization for reclaiming a known local publication spool. */
export async function findTerminalFileQcPublicationIds(
	prisma: AppPrismaClient,
	ids: string[],
) {
	const organizationId = requireFileQcOrganization(prisma);
	const terminal = await prisma.encodingJob.findMany({
		where: {
			organizationId,
			id: { in: ids },
			attemptClaimedAt: null,
			OR: [
				{ status: "FINISHED", fileQcPublicationPhase: "PUBLISHED" },
				{ status: "CANCELED", fileQcPublicationPhase: "CANCELED" },
				{
					status: { in: ["QC_FAILED", "ERROR"] },
					fileQcPublicationPhase: "BLOCKED",
				},
			],
		},
		select: { id: true },
	});
	return terminal.map(({ id }) => id);
}

export type FileQcPublicationLease = {
	id: string;
	attemptClaimedAt: Date;
};

type PublicationAddress = FileQcPublicationAdmission["staging"];
type VersionedObject = FileQcSourceIdentity & {
	versionId: string;
	etag: string;
};

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseVersionedObject(value: unknown): VersionedObject {
	const identity = parseFileQcSourceIdentity(value);
	if (
		!identity.versionId ||
		identity.versionId === "null" ||
		!identity.etag ||
		identity.generation ||
		identity.size < 1
	)
		throw new FileQcInvalidRequest(
			"File QC publication requires a versioned S3 object",
		);
	return {
		size: identity.size,
		versionId: identity.versionId,
		etag: identity.etag,
	};
}

function readContext(value: unknown, organizationId: string) {
	const parsed = fileQcPublicationAdmissionSchema.safeParse(value);
	if (!parsed.success)
		throw new FileQcInvalidRequest("Invalid File QC publication context");
	const context = parsed.data;
	const { staging, destination, referenceTarget } = context;
	const profileSnapshot = parseFileQcProfileSnapshot(context.profileSnapshot);
	if (
		![staging.orgId, destination.orgId, referenceTarget.orgId].every(
			(id) => id === organizationId,
		) ||
		staging.object.namespaceId !== "s3:aws" ||
		destination.object.namespaceId !== "s3:aws" ||
		referenceTarget.namespaceId !== "s3:aws" ||
		(staging.object.bucket === destination.object.bucket &&
			staging.object.key === destination.object.key) ||
		(destination.object.bucket === referenceTarget.bucket &&
			destination.object.key === referenceTarget.key)
	)
		throw new FileQcInvalidRequest("Invalid File QC publication storage scope");
	return { ...context, profileSnapshot };
}

async function lockEncodingJob(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
) {
	const [locked] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "EncodingJob"
		WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
		FOR UPDATE
	`;
	return locked
		? tx.encodingJob.findUnique({ where: { id: locked.id, organizationId } })
		: null;
}

async function lockReport(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
) {
	const [locked] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "FileQcJob"
		WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
		FOR SHARE
	`;
	return locked
		? tx.fileQcJob.findUnique({ where: { id: locked.id, organizationId } })
		: null;
}

function hasLiveAttemptToken(
	job: Pick<EncodingJob, "attemptClaimedAt">,
	lease: FileQcPublicationLease,
	now: Date,
) {
	const claimedAt = job.attemptClaimedAt?.getTime();
	return (
		claimedAt !== undefined &&
		claimedAt === lease.attemptClaimedAt.getTime() &&
		attemptTimestampIsLive(claimedAt, now)
	);
}

function attemptTimestampIsLive(claimedAt: number, now: Date) {
	const current = now.getTime();
	return (
		claimedAt <= current && claimedAt > current - ENCODING_ATTEMPT_LEASE_MS
	);
}

function holdsLiveAttempt(
	job: Pick<EncodingJob, "status" | "attemptClaimedAt">,
	lease: FileQcPublicationLease,
	now: Date,
) {
	return job.status === "RUNNING" && hasLiveAttemptToken(job, lease, now);
}

function canRunStaging(job: EncodingJob) {
	return (
		job.fileQcPublicationPhase === "ADMITTED" &&
		(job.status === "QUEUED" || job.status === "RUNNING")
	);
}

/** Claim a publication attempt using the same database clock that validates it. */
export async function claimFileQcPublicationAttempt(
	prisma: AppPrismaClient,
	id: string,
) {
	const claim = await claimFileQcPublicationAttemptForDelivery(prisma, id);
	return claim === "STAGING_HOLD" ? null : claim;
}

/** Distinguish a stale staging delivery from another Worker's live lease. */
export async function claimFileQcPublicationAttemptForDelivery(
	prisma: AppPrismaClient,
	id: string,
): Promise<Date | "STAGING_HOLD" | null> {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, id);
		if (
			!job ||
			(!canRunStaging(job) &&
				!(
					job.status === "RUNNING" &&
					(job.fileQcPublicationPhase === "AWAITING_FILE_QC" ||
						job.fileQcPublicationPhase === "PROMOTING")
				))
		)
			return null;
		const now = await fileQcDatabaseTime(tx);
		if (
			job.attemptClaimedAt &&
			job.attemptClaimedAt <= now &&
			job.attemptClaimedAt.getTime() >=
				now.getTime() - ENCODING_ATTEMPT_LEASE_MS
		)
			return null;
		if (
			job.fileQcPublicationPhase === "ADMITTED" &&
			job.status === "RUNNING" &&
			!job.cancelRequested
		) {
			if (job.qcOverriddenAt) return "STAGING_HOLD";
			const completed = await tx.encodingJob.findFirst({
				where: { id, organizationId, ...completedStagingWhere },
				select: { id: true },
			});
			// Discovery may have seen an older, safe journal. Check the retained
			// evidence under the same row lock before granting a new lease.
			if (
				!completed &&
				!(await hasResumableFileQcStaging(
					tx,
					organizationId,
					id,
					await lockActivePublicationOrganization(tx),
				))
			)
				return "STAGING_HOLD";
		}
		await tx.encodingJob.update({
			where: { id, organizationId },
			data: { attemptClaimedAt: now, updatedAt: now },
		});
		return now;
	});
}

/** Order an immediate provider START against cancellation and organization deactivation. */
export async function authorizeFileQcStageStart(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
): Promise<
	"AUTHORIZED" | "CANCELED" | "INACTIVE" | "LEASE_LOST" | "QC_FAILED"
> {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, lease.id);
		if (
			job?.fileQcPublicationPhase !== "ADMITTED" ||
			job.qcOverriddenAt ||
			!holdsLiveAttempt(job, lease, await fileQcDatabaseTime(tx))
		)
			return "LEASE_LOST";
		if (job.cancelRequested) return "CANCELED";
		// A review can be revoked after admission, including during SDK backoff.
		const context = readContext(job.fileQcPublicationContext, organizationId);
		const report = await lockReport(
			tx,
			organizationId,
			context.referenceReportId,
		);
		if (
			!report ||
			!(await passedReference(tx, organizationId, report, context))
		)
			return "QC_FAILED";
		const active = await lockActivePublicationOrganization(tx);
		if (!holdsLiveAttempt(job, lease, await fileQcDatabaseTime(tx)))
			return "LEASE_LOST";
		return active ? "AUTHORIZED" : "INACTIVE";
	});
}

/** Update the staging journal or release it while the exact owner is live. */
export async function updateFileQcStagingAttempt(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: {
		data: Omit<
			Prisma.EncodingJobUncheckedUpdateManyInput,
			"attemptClaimedAt" | "updatedAt"
		>;
		guard: Prisma.EncodingJobWhereInput;
		release: boolean;
	},
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, lease.id);
		if (!job || !canRunStaging(job) || job.qcOverriddenAt) return null;
		const now = await fileQcDatabaseTime(tx);
		if (!hasLiveAttemptToken(job, lease, now)) return null;
		const attemptClaimedAt = input.release ? null : now;
		const { count } = await tx.encodingJob.updateMany({
			where: { id: lease.id, organizationId, AND: [input.guard] },
			data: { ...input.data, attemptClaimedAt, updatedAt: now },
		});
		return count ? { attemptClaimedAt } : null;
	});
}

/** A failed queue delivery cannot abandon a staging journal that can resume safely. */
export async function recordAbandonedFileQcStagingFailure(
	prisma: AppPrismaClient,
	id: string,
	error: string,
	expectedGeneration = 0,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, id);
		// Resolve the delivery again under the row lock. A newer retry can
		// take ownership while the failed callback waits to enter this transaction.
		if (
			!job ||
			job.queueGeneration !== expectedGeneration ||
			!canRunStaging(job) ||
			job.cancelRequested
		)
			return false;
		const completed = await tx.encodingJob.findFirst({
			where: { id, organizationId, ...completedStagingWhere },
			select: { id: true },
		});
		if (completed) return false;
		const now = await fileQcDatabaseTime(tx);
		if (
			job.attemptClaimedAt &&
			attemptTimestampIsLive(job.attemptClaimedAt.getTime(), now)
		)
			return false;
		if (
			job.status === "RUNNING" &&
			(await hasResumableFileQcStaging(tx, organizationId, id, true))
		)
			return false;
		const { count } = await tx.encodingJob.updateMany({
			where: {
				id,
				organizationId,
				...publicationAttemptLeaseAvailable(now),
			},
			data: {
				status: "ERROR",
				fileQcPublicationPhase: "BLOCKED",
				attemptClaimedAt: null,
				updatedAt: now,
				error,
			},
		});
		return count > 0;
	});
}

function ownsAttempt(
	job: Parameters<typeof holdsLiveAttempt>[0] & {
		cancelRequested: boolean;
		qcOverriddenAt: Date | null;
	},
	lease: FileQcPublicationLease,
	now: Date,
) {
	return (
		holdsLiveAttempt(job, lease, now) &&
		!job.cancelRequested &&
		job.qcOverriddenAt === null
	);
}

/** Check delivery ownership after the worker observes its prior spool paths. */
export async function ownsFileQcPublicationDeliveryAttempt(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease & { organizationId: string },
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	if (lease.organizationId !== organizationId) return false;
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, lease.id);
		return (
			job !== null &&
			(job.fileQcPublicationPhase === "AWAITING_FILE_QC" ||
				job.fileQcPublicationPhase === "PROMOTING") &&
			ownsAttempt(job, lease, await fileQcDatabaseTime(tx))
		);
	});
}

/** Renew or relinquish a delivery attempt only while its exact token is live.
 * A pending cancellation is settled before releasing the attempt. */
export async function updateFileQcPublicationAttempt(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	action: "RENEW" | "PARK",
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, lease.id);
		if (!job) return null;
		const phase = job.fileQcPublicationPhase;
		if (phase !== "AWAITING_FILE_QC" && phase !== "PROMOTING") return null;
		const now = await fileQcDatabaseTime(tx);
		if (!holdsLiveAttempt(job, lease, now)) return null;
		const where = { id: lease.id, organizationId };
		if (job.cancelRequested) {
			if (action !== "PARK" || phase !== "AWAITING_FILE_QC") return null;
			await tx.encodingJob.update({
				where,
				data: {
					fileQcPublicationPhase: "CANCELED",
					status: "CANCELED",
					attemptClaimedAt: null,
					updatedAt: now,
					error: null,
				},
			});
			return { phase: "CANCELED", attemptClaimedAt: null } as const;
		}
		if (job.qcOverriddenAt) return null;
		const attemptClaimedAt = action === "RENEW" ? now : null;
		await tx.encodingJob.update({
			where,
			data: { attemptClaimedAt, updatedAt: now },
		});
		return { phase, attemptClaimedAt };
	});
}

function recordedTarget(
	report: FileQcJob,
	verifiedPackageSource?: FileQcSourceIdentity,
) {
	const target = fileQcTargetIdentitySchema.safeParse(
		jsonRecord(report.provenance)?.target,
	);
	if (
		!target.success ||
		report.status !== "FINISHED" ||
		!report.finishedAt ||
		!report.targetSha256
	)
		return null;
	const identity =
		verifiedPackageSource ?? parseVersionedObject(report.sourceIdentity);
	const profile = parseFileQcProfileSnapshot(report.profileSnapshot);
	const expected: FileQcTargetIdentity = {
		orgId: report.organizationId,
		credentialId: report.credentialId,
		namespaceId: report.namespaceId,
		bucket: report.bucket,
		key: report.objectKey,
		objectVersion: verificationRequestSha256(identity),
		sha256: report.targetSha256,
		profileDigest: profile.profileDigest,
		algorithmVersion: target.data.algorithmVersion,
	};
	return report.targetBytes === BigInt(identity.size) &&
		matchesFileQcTargetIdentity(expected, target.data)
		? target.data
		: null;
}

function matchesStaging(
	report: FileQcJob,
	address: PublicationAddress,
	backup: VersionedObject,
) {
	return (
		report.organizationId === address.orgId &&
		report.credentialId === address.credentialId &&
		report.namespaceId === address.object.namespaceId &&
		report.bucket === address.object.bucket &&
		report.objectKey === address.object.key &&
		verificationRequestSha256(parseVersionedObject(report.sourceIdentity)) ===
			verificationRequestSha256(backup)
	);
}

export const FILE_QC_PUBLICATION_TRIGGER_PREFIX = "vod-publication:";

/** Use for the paired automatic OUTPUT request created before pinning its ID. */
export function fileQcPublicationTriggerKey(
	encodingJobId: string,
	stagingIdentity: FileQcSourceIdentity,
	profileDigest: string,
) {
	const commitment = verificationRequestSha256({
		identity: parseVersionedObject(stagingIdentity),
		profileDigest,
	});
	return `${FILE_QC_PUBLICATION_TRIGGER_PREFIX}${encodingJobId}:${commitment}`;
}

async function matchesPublicationRules(
	tx: AppTransactionClient,
	organizationId: string,
	plan: EncodingPlan,
	profile: ReturnType<typeof parseFileQcProfileSnapshot>,
) {
	if (
		standardFileQcStageChecks(profile.rules.standardProfile, "OUTPUT")
			.perceptualQuality === "REQUIRED"
	)
		return null;
	const deliveryId = storedDeliveryPresetId(plan);
	const profileIds = new Set<string>();
	if (plan.qc?.fileQc?.profileId)
		profileIds.add(plan.qc.fileQc.profileId.toLowerCase());
	const presetIds = new Set(
		[deliveryId, plan.qc?.fileQc?.specPresetId?.toLowerCase()].filter(
			(id): id is string => id !== undefined,
		),
	);
	let savedDelivery: StoredDeliveryPreset | undefined;
	const artifactRules = new Map(
		profile.artifactConstraints.map((rule) => [
			rule.id,
			verificationRequestSha256(rule),
		]),
	);
	for (const id of [...presetIds].sort()) {
		const [preset] = await tx.$queryRaw<StoredDeliveryPreset[]>`
			SELECT id, name, spec FROM "Preset"
			WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
			  AND kind = 'FULL_PLAN'
			FOR SHARE
		`;
		const meta = deliverySpecMetaSchema.safeParse(preset?.spec);
		if (!preset || !meta.success) return null;
		if (id === deliveryId) savedDelivery = preset;
		if (meta.data.formatVersion === 2) {
			if (meta.data.qcProfileId)
				profileIds.add(meta.data.qcProfileId.toLowerCase());
			if (
				meta.data.artifactConstraints.some(
					(rule) =>
						artifactRules.get(rule.id) !== verificationRequestSha256(rule),
				)
			)
				return null;
		}
	}
	for (const id of [...profileIds].sort()) {
		const [selected] = await tx.$queryRaw<{ rules: unknown }[]>`
			SELECT rules FROM "QcProfile"
			WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
			  AND direction = 'OUTPUT'
			FOR SHARE
		`;
		const rules = qcProfileRulesSchema.safeParse(selected?.rules);
		if (
			!rules.success ||
			verificationRequestSha256(rules.data) !==
				verificationRequestSha256(profile.rules)
		)
			return null;
	}
	const commitment = checkDeliveryCommitment(plan, savedDelivery);
	return commitment.refusal ? null : (commitment.warnings ?? []);
}

/** Resolve the frozen evidence and regenerate the only allowed initial step log. */
export async function prepareFileQcPublicationAdmission(
	tx: AppTransactionClient,
	organizationId: string,
	planInput: unknown,
	presetRevision: number | null,
	request: FileQcPublicationAdmission,
) {
	const context = readContext(request, organizationId);
	const parsed = encodingPlanSchema.safeParse(planInput);
	if (!parsed.success || presetRevision !== context.presetRevision) return null;
	const plan = parsed.data;
	const [input] = plan.inputs;
	const [output] = plan.outputs;
	const muxing = plan.muxings[0];
	if (
		plan.qc?.fileQc?.onFail !== "BLOCK_PUBLISH" ||
		!plan.qc.fileQc.compareWithSource ||
		input?.kind !== "S3" ||
		output?.kind !== "S3" ||
		muxing?.kind !== "MP4" ||
		!muxing.destination ||
		input.credentialId !== context.referenceTarget.credentialId ||
		input.bucket !== context.referenceTarget.bucket ||
		plan.ingest[0]?.inputPath.replace(/^\//u, "") !==
			context.referenceTarget.key ||
		output.credentialId !== context.destination.credentialId ||
		output.bucket !== context.destination.object.bucket ||
		outputFilePath(muxing.destination.path, muxing.filename) !==
			context.destination.object.key
	)
		return null;
	let stepLog: ReturnType<typeof initStepLog>;
	try {
		stepLog = initStepLog(
			compileFileQcStagingOperations(plan, {
				credentialId: context.staging.credentialId,
				bucket: context.staging.object.bucket,
				objectKey: context.staging.object.key,
			}),
		);
	} catch {
		return null;
	}
	const warnings = await matchesPublicationRules(
		tx,
		organizationId,
		plan,
		context.profileSnapshot,
	);
	if (!warnings) return null;
	const credentialIds = [
		...new Set([
			context.staging.credentialId,
			context.destination.credentialId,
			input.credentialId,
		]),
	];
	// Keep the qualified credentials live until the admission and its foreign
	// keys commit. A concurrent removal that wins yields an unavailable target.
	const credentials = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "Credential"
		WHERE "organizationId" = ${organizationId}::uuid
		  AND id = ANY(${credentialIds}::uuid[])
		  AND provider = 'AWS_S3'
		ORDER BY id
		FOR KEY SHARE
	`;
	if (credentials.length !== credentialIds.length) return null;
	const reference = await lockReport(
		tx,
		organizationId,
		context.referenceReportId,
	);
	const target =
		reference?.direction === "INTAKE" ? recordedTarget(reference) : null;
	const timeline = fileQcVideoTimelineSchema.safeParse(
		jsonRecord(reference?.structuralProbe)?.observedVideoTimeline,
	);
	if (
		!target ||
		!reference ||
		!(await passedReference(tx, organizationId, reference, context)) ||
		!timeline.data?.cadenceTicks ||
		!matchesFileQcTargetIdentity(context.referenceTarget, target)
	)
		return null;
	return { context, plan, stepLog, warnings };
}

/** Bind server-qualified evidence to an existing queued row with a pristine staged log. */
export async function admitFileQcPublication(
	prisma: AppPrismaClient,
	id: string,
	input: FileQcPublicationAdmission,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, id);
		if (job?.status !== "QUEUED" || job.attemptClaimedAt || job.cancelRequested)
			return false;
		if (job.fileQcPublicationPhase === "ADMITTED")
			return (
				verificationRequestSha256(job.fileQcPublicationContext) ===
				verificationRequestSha256(readContext(input, organizationId))
			);
		if (job.fileQcPublicationPhase !== null) return false;
		const prepared = await prepareFileQcPublicationAdmission(
			tx,
			organizationId,
			job.plan,
			job.presetRevision,
			input,
		);
		if (
			!prepared ||
			verificationRequestSha256(job.stepLog) !==
				verificationRequestSha256(prepared.stepLog)
		)
			return false;
		await tx.encodingJob.update({
			where: { id, organizationId },
			data: {
				fileQcPublicationPhase: "ADMITTED",
				fileQcPublicationContext: prepared.context,
			},
		});
		return true;
	});
}

type FileQcPublicationStaging = {
	stagingIdentity: FileQcSourceIdentity;
	bucketOwnerAccountId: string;
};

async function lockPinCandidate(
	tx: AppTransactionClient,
	organizationId: string,
	lease: FileQcPublicationLease,
	bucketOwnerAccountId: string,
) {
	const job = await lockEncodingJob(tx, organizationId, lease.id);
	if (
		!job ||
		(job.fileQcPublicationPhase !== "ADMITTED" &&
			job.fileQcPublicationPhase !== "AWAITING_FILE_QC") ||
		!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))
	)
		return null;
	const steps = stepLogSchema.safeParse(job.stepLog);
	const waits = steps.data?.filter((step) => step.kind === "AWAIT_ENCODING");
	if (
		!job.bitmovinEncodingId ||
		waits?.length !== 1 ||
		waits[0]?.status !== "DONE"
	)
		return null;
	const context = readContext(job.fileQcPublicationContext, organizationId);
	return bucketOwnerAccountId === context.stagingOwnerAccountId
		? { job, context }
		: null;
}

type PinCandidate = NonNullable<Awaited<ReturnType<typeof lockPinCandidate>>>;

function matchesPublicationReport(
	report: FileQcJob | null,
	{ job, context }: PinCandidate,
	stagingIdentity: VersionedObject,
): report is FileQcJob {
	return (
		report?.direction === "OUTPUT" &&
		report.encodingJobId === job.id &&
		report.referenceQcJobId === context.referenceReportId &&
		report.presetRevision === context.presetRevision &&
		report.triggerKey ===
			fileQcPublicationTriggerKey(
				job.id,
				stagingIdentity,
				context.profileSnapshot.profileDigest,
			) &&
		matchesStaging(report, context.staging, stagingIdentity) &&
		parseFileQcProfileSnapshot(report.profileSnapshot).profileDigest ===
			context.profileSnapshot.profileDigest
	);
}

/** Hold the prepared output row against deletion while recording its automatic association. */
export async function pinFileQcPublicationReport(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: FileQcPublicationStaging & { reportId: string },
) {
	const organizationId = requireFileQcOrganization(prisma);
	const stagingIdentity = parseVersionedObject(input.stagingIdentity);
	if (stagingIdentity.size > MAX_VOD_INPUT_PREPARATION_BYTES) return false;
	return prisma.$transaction(async (tx) => {
		const candidate = await lockPinCandidate(
			tx,
			organizationId,
			lease,
			input.bucketOwnerAccountId,
		);
		if (!candidate) return false;
		const { job } = candidate;
		const report = await lockReport(tx, organizationId, input.reportId);
		const now = await fileQcDatabaseTime(tx);
		if (
			!matchesPublicationReport(report, candidate, stagingIdentity) ||
			!ownsAttempt(job, lease, now)
		)
			return false;
		if (job.fileQcPublicationPhase === "AWAITING_FILE_QC")
			return job.fileQcPublicationReportId === report.id;
		await tx.encodingJob.update({
			where: { id: job.id, organizationId },
			data: {
				fileQcPublicationReportId: report.id,
				fileQcPublicationPhase: "AWAITING_FILE_QC",
				updatedAt: now,
			},
		});
		return true;
	});
}

class PublicationPinNoLongerOwned extends Error {}

/** Create one automatic OUTPUT request and release the attempt as the parent parks. */
export async function createAndPinFileQcPublicationReport(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: FileQcPublicationStaging,
): Promise<{ job: FileQcJob; replayed: boolean } | null> {
	const organizationId = requireFileQcOrganization(prisma);
	const stagingIdentity = parseVersionedObject(input.stagingIdentity);
	if (stagingIdentity.size > MAX_VOD_INPUT_PREPARATION_BYTES) return null;
	try {
		return await prisma.$transaction(async (tx) => {
			const candidate = await lockPinCandidate(
				tx,
				organizationId,
				lease,
				input.bucketOwnerAccountId,
			);
			if (!candidate) return null;
			const { job, context } = candidate;
			let created: { job: FileQcJob; replayed: boolean };

			if (job.fileQcPublicationPhase === "AWAITING_FILE_QC") {
				if (!job.fileQcPublicationReportId) return null;
				const retained = await lockReport(
					tx,
					organizationId,
					job.fileQcPublicationReportId,
				);
				if (!matchesPublicationReport(retained, candidate, stagingIdentity))
					return null;
				created = { job: retained, replayed: true };
			} else {
				const reference = await lockReport(
					tx,
					organizationId,
					context.referenceReportId,
				);
				const target =
					reference?.direction === "INTAKE" ? recordedTarget(reference) : null;
				if (
					!target ||
					!matchesFileQcTargetIdentity(target, context.referenceTarget)
				)
					return null;
				created = await createFileQcJobInTransaction(tx, organizationId, {
					direction: "OUTPUT",
					encodingJobId: job.id,
					presetId: job.presetId,
					presetRevision: context.presetRevision,
					referenceQcJobId: context.referenceReportId,
					triggerKey: fileQcPublicationTriggerKey(
						job.id,
						stagingIdentity,
						context.profileSnapshot.profileDigest,
					),
					credentialId: context.staging.credentialId,
					namespaceId: context.staging.object.namespaceId,
					bucket: context.staging.object.bucket,
					objectKey: context.staging.object.key,
					sourceIdentity: stagingIdentity,
					profileSnapshot: context.profileSnapshot,
				});
			}
			const now = await fileQcDatabaseTime(tx);
			if (!ownsAttempt(job, lease, now)) {
				// Throw inside the transaction so a newly inserted report is rolled back.
				throw new PublicationPinNoLongerOwned();
			}
			await tx.encodingJob.update({
				where: { id: job.id, organizationId },
				data: {
					fileQcPublicationReportId: created.job.id,
					fileQcPublicationPhase: "AWAITING_FILE_QC",
					attemptClaimedAt: null,
					updatedAt: now,
					error: null,
				},
			});
			return created;
		});
	} catch (error) {
		if (error instanceof PublicationPinNoLongerOwned) return null;
		throw error;
	}
}

function lockGateFindings(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
) {
	return tx.$queryRaw<
		Pick<
			FileQcFinding,
			"id" | "ruleId" | keyof typeof FILE_QC_GATE_FINDING_SELECT
		>[]
	>`
		SELECT id, "ruleId", category, "confirmedIntentional", "startSec", "endSec", "streamIndex",
          severity, "ignoredByRegion", "reviewStatus", "reviewedBy", "reviewNote", "reviewedAt"
		FROM "FileQcFinding"
		WHERE "organizationId" = ${organizationId}::uuid AND "qcJobId" = ${id}::uuid
		ORDER BY id FOR SHARE
	`;
}

async function passedReference(
	tx: AppTransactionClient,
	organizationId: string,
	row: FileQcJob,
	context: FileQcPublicationAdmission,
) {
	if (
		context.algorithmVersion !== FILE_QC_ALGORITHM_VERSION ||
		row.direction !== "INTAKE" ||
		row.id !== context.referenceReportId ||
		fileQcReportGate(
			row,
			await lockGateFindings(tx, organizationId, row.id),
		) !== "PASSED"
	)
		return false;
	const target = recordedTarget(row);
	return (
		!!target && matchesFileQcTargetIdentity(context.referenceTarget, target)
	);
}

function matchesPlannedTracks(plan: EncodingPlan, report: FileQcJob) {
	// The dedicated path allows one progressive MP4 with one video and
	// only explicitly selected AAC tracks. A missing track must never vanish
	// from the expected inventory just because it was absent from the file.
	const video = jsonRecord(report.structuralProbe)?.video;
	const audio = jsonRecord(report.structuralProbe)?.audio;
	const picture =
		Array.isArray(video) && video.length === 1 && jsonRecord(video[0]);
	const muxing = plan.muxings[0];
	const stream = plan.renditions.find((r) => r.key === muxing?.streamKey);
	if (
		!picture ||
		!stream ||
		!Array.isArray(audio) ||
		audio.length + 1 !== plan.renditions.length ||
		picture.codec !==
			({ H264: "h264", H265: "hevc", AV1: "av1" } as Record<string, string>)[
				stream.codec
			] ||
		("height" in stream &&
			stream.height !== undefined &&
			picture.height !== stream.height) ||
		("width" in stream &&
			stream.width !== undefined &&
			picture.width !== stream.width)
	)
		return false;
	if (muxing?.kind !== "MP4") return false;
	const keys = muxing.additionalStreamKeys ?? [];
	return (
		keys.length === audio.length &&
		audio.every((track, index) => {
			const measured = jsonRecord(track);
			const selected = plan.renditions.find((r) => r.key === keys[index]);
			return matchesFileQcAac(selected, measured);
		})
	);
}

async function assessFileQcPromotion(
	tx: AppTransactionClient,
	organizationId: string,
	lease: FileQcPublicationLease,
) {
	const job = await lockEncodingJob(tx, organizationId, lease.id);
	if (
		job?.fileQcPublicationPhase !== "AWAITING_FILE_QC" ||
		job.cancelRequested ||
		job.qcOverriddenAt
	)
		return null;
	const context = readContext(job.fileQcPublicationContext, organizationId);
	const output = job.fileQcPublicationReportId
		? await lockReport(tx, organizationId, job.fileQcPublicationReportId)
		: null;
	if (!output) {
		if (!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))) return null;
		return {
			decision: "DENIED",
			evidence: {
				reason: "REPORT_MISSING",
				reportId: job.fileQcPublicationReportId,
				referenceReportId: context.referenceReportId,
			},
		} as const;
	}
	if (!terminalReportStatuses.includes(output.status))
		return ownsAttempt(job, lease, await fileQcDatabaseTime(tx))
			? ({ decision: "PENDING" } as const)
			: null;
	const reportFinishedAt = output.finishedAt?.toISOString();
	if (!reportFinishedAt) return null;
	const stagingIdentity = parseVersionedObject(output.sourceIdentity);
	if (
		stagingIdentity.size > MAX_VOD_INPUT_PREPARATION_BYTES ||
		!matchesPublicationReport(output, { job, context }, stagingIdentity)
	)
		return null;
	const reference = await lockReport(
		tx,
		organizationId,
		context.referenceReportId,
	);
	const referenceTarget = reference && recordedTarget(reference);
	if (
		reference?.direction !== "INTAKE" ||
		!referenceTarget ||
		!matchesFileQcTargetIdentity(context.referenceTarget, referenceTarget)
	)
		return null;
	const objectVersion = verificationRequestSha256(stagingIdentity);
	const denied = (
		reason:
			| "REPORT_ERROR"
			| "REPORT_CANCELED"
			| "REQUIRED_EVIDENCE_MISSING"
			| "QC_NOT_PASSED",
		sha256: string | null,
	) => ({
		decision: "DENIED" as const,
		evidence: {
			reason,
			reportId: output.id,
			referenceReportId: reference.id,
			reportStatus: output.status,
			reportFinishedAt,
			objectVersion,
			sha256,
			profileDigest: context.profileSnapshot.profileDigest,
			algorithmVersion: context.algorithmVersion,
			measuredVerdict: output.verdict,
		},
	});
	if (output.status !== "FINISHED") {
		if (!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))) return null;
		return denied(
			output.status === "ERROR" ? "REPORT_ERROR" : "REPORT_CANCELED",
			null,
		);
	}

	const target = recordedTarget(output);
	if (!target || !output.verdict) return null;
	const intent = fileQcPublicationIntentSchema.safeParse({
		encodingJobId: job.id,
		reportId: job.fileQcPublicationReportId,
		referenceReportId: context.referenceReportId,
		byteCount: stagingIdentity.size,
		destination: context.destination,
		expected: {
			orgId: organizationId,
			credentialId: context.staging.credentialId,
			...context.staging.object,
			objectVersion,
			sha256: target.sha256,
			profileDigest: context.profileSnapshot.profileDigest,
			algorithmVersion: context.algorithmVersion,
		},
	});
	if (
		!intent.success ||
		!matchesFileQcTargetIdentity(intent.data.expected, target)
	)
		return null;
	const outputTimeline = fileQcVideoTimelineSchema.safeParse(
		jsonRecord(output.structuralProbe)?.observedVideoTimeline,
	);
	const referenceTimeline = fileQcVideoTimelineSchema.safeParse(
		jsonRecord(reference.structuralProbe)?.observedVideoTimeline,
	);
	const timeline = compareFileQcVideoTimelines({
		expected: referenceTimeline.data ?? null,
		output: outputTimeline.data ?? null,
		outputToExpectedOffsetSeconds: context.outputToReferenceOffsetSeconds,
	});
	const findings = await lockGateFindings(tx, organizationId, output.id);
	// Match the immutable admitted plan, including presets retired since admission.
	const plan = historicalEncodingPlanSchema.safeParse(job.plan).data;
	const outputGate = fileQcReportGate(output, findings);
	// Both target identities are locked and checked above. Re-read the review
	// decisions on each wake, including after reopening an input warning.
	const readiness = fileQcPromotionReadiness({
		input: fileQcReportGate(
			reference,
			await lockGateFindings(tx, organizationId, reference.id),
		),
		output: outputGate,
		bindingsMatch:
			context.algorithmVersion === FILE_QC_ALGORITHM_VERSION &&
			reference.id === context.referenceReportId &&
			!!plan &&
			matchesPlannedTracks(plan, output) &&
			timeline.status === "MATCH",
	});
	if (!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))) return null;
	if (readiness === "WAIT") return { decision: "PENDING" } as const;
	const requiredEvidenceComplete = readiness === "READY";
	// The Lean-backed promotion guard remains the only path to a storage read.
	if (
		mayBeginFileQcPromotion({
			phase: job.fileQcPublicationPhase,
			ownsLease: true,
			cancelPending: job.cancelRequested,
			// A reset that can remove this job or report acquires this same parent lock.
			resetPending: false,
			intent: intent.data,
			receipt: {
				encodingJobId: output.encodingJobId,
				referenceReportId: output.referenceQcJobId,
				status: output.status,
				measuredVerdict: output.verdict,
				byteCount: Number(output.targetBytes),
				requiredEvidenceComplete,
				report: {
					reportId: output.id,
					direction: output.direction,
					target,
					findings: findings.map(
						({ id, ruleId, severity, ignoredByRegion }) => ({
							id,
							ruleId,
							severity,
							ignoredByRegion,
							review: "OPEN",
						}),
					),
				},
			},
		})
	)
		return {
			decision: "AUTHORIZED",
			intent: intent.data,
			context,
			stagingIdentity,
		} as const;

	return denied(
		requiredEvidenceComplete || outputGate === "FAILED"
			? "QC_NOT_PASSED"
			: "REQUIRED_EVIDENCE_MISSING",
		target.sha256,
	);
}

async function lockActivePublicationOrganization(tx: AppTransactionClient) {
	const [organization] = await tx.$queryRaw<{ active: boolean }[]>`
		SELECT public.bitovp_lock_file_qc_publication_active_org() AS active
	`;
	return organization?.active === true;
}

/** Read-only inspection of authorization for the retained staged report. */
export async function readFileQcPromotionCandidate(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return withLivePublicationAttempt(prisma, lease, async (tx) => {
		const assessment = await assessFileQcPromotion(tx, organizationId, lease);
		if (
			assessment?.decision !== "AUTHORIZED" ||
			!(await lockActivePublicationOrganization(tx))
		)
			return null;
		const { intent, context, stagingIdentity } = assessment;
		return { intent, context, stagingIdentity };
	});
}

async function recordFileQcPublicationBlock(
	tx: AppTransactionClient,
	organizationId: string,
	lease: FileQcPublicationLease,
	error: string,
	evidence: Prisma.InputJsonObject,
) {
	await tx.auditLog.create({
		data: {
			organizationId,
			actor: "worker:file-qc-publication",
			method: "BLOCK",
			path: "worker:file-qc-publication",
			request: { encodingJobId: lease.id },
			response: { phase: "BLOCKED", ...evidence },
		},
	});
	await tx.encodingJob.update({
		where: { id: lease.id, organizationId },
		data: {
			fileQcPublicationPhase: "BLOCKED",
			status: "QC_FAILED",
			attemptClaimedAt: null,
			error,
		},
	});
}

const storedPromotionIntentSchema = fileQcPublicationIntentSchema.extend({
	firstCreateTokenSha256: fileQcTargetIdentitySchema.shape.sha256.optional(),
});
const firstCreateTokenPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function readPromotionIntent(value: Prisma.JsonValue) {
	const parsed = storedPromotionIntentSchema.safeParse(value);
	if (!parsed.success) return null;
	const { firstCreateTokenSha256, ...intent } = parsed.data;
	return { firstCreateTokenSha256, intent };
}

class FileQcPublicationTransitionExpired extends Error {}

async function withLivePublicationAttempt<T>(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	transition: (tx: AppTransactionClient) => Promise<T | null>,
): Promise<T | null> {
	try {
		return await prisma.$transaction(async (tx) => {
			const result = await transition(tx);
			// Successful transitions validate the exact token under the parent row
			// lock. Recheck its deadline after writes, even if the token was cleared.
			if (
				result !== null &&
				!attemptTimestampIsLive(
					lease.attemptClaimedAt.getTime(),
					await fileQcDatabaseTime(tx),
				)
			)
				throw new FileQcPublicationTransitionExpired();
			return result;
		});
	} catch (error) {
		if (error instanceof FileQcPublicationTransitionExpired) return null;
		throw error;
	}
}

/** Settle a bound terminal denial before any additional storage I/O. */
export async function prepareFileQcPublication(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return withLivePublicationAttempt(prisma, lease, async (tx) => {
		const assessment = await assessFileQcPromotion(tx, organizationId, lease);
		if (assessment?.decision === "AUTHORIZED")
			return (await lockActivePublicationOrganization(tx)) ? assessment : null;
		if (assessment?.decision !== "DENIED") return assessment;
		await recordFileQcPublicationBlock(
			tx,
			organizationId,
			lease,
			"File QC did not approve this output.",
			assessment.evidence,
		);
		return { decision: "DENIED" } as const;
	});
}

/** Close the waiting job when the destination failed its first identity check. */
export async function rejectOccupiedFileQcDestination(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	intent: FileQcPublicationIntent,
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	const result = await withLivePublicationAttempt(prisma, lease, async (tx) => {
		const assessment = await assessFileQcPromotion(tx, organizationId, lease);
		if (
			assessment?.decision !== "AUTHORIZED" ||
			verificationRequestSha256(assessment.intent) !==
				verificationRequestSha256(intent)
		)
			return null;
		await recordFileQcPublicationBlock(
			tx,
			organizationId,
			lease,
			"The File QC delivery key is occupied.",
			{ reason: "DESTINATION_OCCUPIED", reportId: intent.reportId },
		);
		return true;
	});
	return result ?? false;
}

/** The worker supplies SHA-256 from a new conditional read of the previously pinned version. */
export async function beginFileQcPromotion(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: {
		stagingIdentity: FileQcSourceIdentity;
		stagingSha256: string;
		bucketOwnerAccountId: string;
		firstCreateToken?: string;
	},
): Promise<FileQcPublicationIntent | null> {
	const organizationId = requireFileQcOrganization(prisma);
	const stagingIdentity = parseVersionedObject(input.stagingIdentity);
	const { firstCreateToken } = input;
	if (
		stagingIdentity.size > MAX_VOD_INPUT_PREPARATION_BYTES ||
		(firstCreateToken !== undefined &&
			!firstCreateTokenPattern.test(firstCreateToken))
	)
		return null;
	return withLivePublicationAttempt(prisma, lease, async (tx) => {
		const assessment = await assessFileQcPromotion(tx, organizationId, lease);
		if (
			assessment?.decision !== "AUTHORIZED" ||
			input.bucketOwnerAccountId !== assessment.context.stagingOwnerAccountId ||
			verificationRequestSha256(stagingIdentity) !==
				assessment.intent.expected.objectVersion ||
			input.stagingSha256 !== assessment.intent.expected.sha256
		)
			return null;
		const { intent } = assessment;
		// The transition trigger locks the current organization's active row.
		const { count } = await tx.encodingJob.updateMany({
			where: { id: lease.id, organizationId },
			data: {
				fileQcPublicationPhase: "PROMOTING",
				fileQcPromotionIntent: {
					...intent,
					...(firstCreateToken && {
						firstCreateTokenSha256: verificationRequestSha256(firstCreateToken),
					}),
				},
			},
		});
		return count ? intent : null;
	});
}

export type VerifiedFileQcDelivery = {
	receipt: FileQcDeliveredReceipt;
	credentialId: string;
	bucketOwnerAccountId: string;
	sourceIdentity: FileQcSourceIdentity;
};

async function lockOwnedFileQcPromotion(
	tx: AppTransactionClient,
	organizationId: string,
	lease: FileQcPublicationLease,
) {
	const job = await lockEncodingJob(tx, organizationId, lease.id);
	if (
		job?.fileQcPublicationPhase !== "PROMOTING" ||
		job.fileQcPublicationReceipt !== null ||
		!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))
	)
		return null;
	const stored = readPromotionIntent(job.fileQcPromotionIntent);
	if (!stored) return null;
	const { intent } = stored;
	const context = readContext(job.fileQcPublicationContext, organizationId);
	if (
		intent.encodingJobId !== job.id ||
		intent.reportId !== job.fileQcPublicationReportId ||
		intent.expected.orgId !== organizationId ||
		intent.destination.orgId !== organizationId ||
		verificationRequestSha256(intent.destination) !==
			verificationRequestSha256(context.destination)
	)
		return null;
	const report = await lockReport(tx, organizationId, intent.reportId);
	const target = report && recordedTarget(report);
	if (
		!report ||
		!target ||
		!matchesFileQcTargetIdentity(intent.expected, target)
	)
		return null;
	const stagingIdentity = parseVersionedObject(report.sourceIdentity);
	if (!ownsAttempt(job, lease, await fileQcDatabaseTime(tx))) return null;
	return { ...stored, context, stagingIdentity };
}

/** Recover only the promotion authorized for this live attempt. */
export async function loadFileQcPromotion(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const promotion = await lockOwnedFileQcPromotion(tx, organizationId, lease);
		if (!promotion) return null;
		const { intent, context, stagingIdentity } = promotion;
		return { intent, context, stagingIdentity };
	});
}

/** Settle a native conditional refusal observed by the original prepared worker. */
export async function rejectFirstFileQcPublicationConflict(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: {
		intent: FileQcPublicationIntent;
		firstCreateToken: string;
		observedVersionId: string;
	},
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	const { intent, firstCreateToken, observedVersionId } = input;
	if (
		!firstCreateTokenPattern.test(firstCreateToken) ||
		!isNamedFileQcConflictVersion(observedVersionId)
	)
		return false;
	const firstCreateTokenSha256 = verificationRequestSha256(firstCreateToken);
	const result = await withLivePublicationAttempt(prisma, lease, async (tx) => {
		const promotion = await lockOwnedFileQcPromotion(tx, organizationId, lease);
		if (
			!promotion ||
			!mayRejectFirstFileQcPublicationConflict({
				firstCreateTokenSha256,
				storedFirstCreateTokenSha256: promotion.firstCreateTokenSha256,
				intentSha256: verificationRequestSha256(intent),
				storedIntentSha256: verificationRequestSha256(promotion.intent),
				observedVersionId,
			})
		)
			return null;
		await recordFileQcPublicationBlock(
			tx,
			organizationId,
			lease,
			"The File QC delivery key is occupied.",
			{
				reason: "FIRST_CONDITIONAL_CREATE_CONFLICT",
				reportId: intent.reportId,
				observedVersionId,
				firstCreateTokenSha256,
			},
		);
		return true;
	});
	return result ?? false;
}

/** Record the destination ownership and exact version readback together with the terminal transition. */
export async function completeFileQcPublication(
	prisma: AppPrismaClient,
	lease: FileQcPublicationLease,
	input: VerifiedFileQcDelivery,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const identity = parseVersionedObject(input.sourceIdentity);
	const receipt = fileQcDeliveredReceiptSchema.safeParse(input.receipt);
	if (
		!receipt.success ||
		receipt.data.objectVersion !== identity.versionId ||
		receipt.data.byteCount !== identity.size
	)
		return false;
	const result = await withLivePublicationAttempt(prisma, lease, async (tx) => {
		const job = await lockEncodingJob(tx, organizationId, lease.id);
		if (job?.fileQcPublicationPhase !== "PROMOTING") return null;
		const context = readContext(job.fileQcPublicationContext, organizationId);
		if (input.bucketOwnerAccountId !== context.destinationOwnerAccountId)
			return null;
		const stored = readPromotionIntent(job.fileQcPromotionIntent);
		const intent = stored?.intent;
		if (
			!intent ||
			intent.encodingJobId !== job.id ||
			intent.reportId !== job.fileQcPublicationReportId ||
			intent.destination.credentialId !== input.credentialId ||
			intent.destination.orgId !== organizationId
		)
			return null;
		const now = await fileQcDatabaseTime(tx);
		if (
			!mayCompleteFileQcPublication({
				phase: job.fileQcPublicationPhase,
				ownsLease: ownsAttempt(job, lease, now),
				intent,
				receipt: receipt.data,
			})
		)
			return null;
		await tx.encodingJob.update({
			where: { id: job.id, organizationId },
			data: {
				fileQcPublicationPhase: "PUBLISHED",
				fileQcPublicationReceipt: {
					...receipt.data,
					credentialId: input.credentialId,
					bucketOwnerAccountId: input.bucketOwnerAccountId,
					sourceIdentity: identity,
				},
				status: "FINISHED",
				finishedAt: now,
				attemptClaimedAt: null,
				error: null,
			},
		});
		return true;
	});
	return result ?? false;
}

export type FileQcPackageRendition = {
	reportId: string;
	profileDigest: string;
	sha256: string;
	bytes: number;
	width: number;
	height: number;
	frameCount: number;
	timescale: number;
	duration: number;
};

/** A legacy PASS could infer a video-only rendition from FFprobe alone.
 * The report gate already binds each measured result to the frozen rule.
 * Require the worker's corroborated inventory and explicit zero-audio rule
 * only when a rendition drops audio present in its intake. */
function packageAudioMatches(reference: FileQcJob, output: FileQcJob) {
	const inputAudio = jsonRecord(reference.structuralProbe)?.audio;
	const probe = jsonRecord(output.structuralProbe);
	if (!Array.isArray(inputAudio) || !Array.isArray(probe?.audio)) return false;
	if (inputAudio.length === 0 || probe.audio.length > 0) return true;
	return (
		jsonRecord(probe.tools)?.mediaInfoAvailable === true &&
		jsonRecord(probe.container)?.audioStreamCount === 0 &&
		parseFileQcProfileSnapshot(output.profileSnapshot).artifactConstraints.some(
			(rule) =>
				rule.path === "container.audioStreamCount" &&
				rule.requireMeasured &&
				(rule.severity === "ERROR" || rule.severity === "FATAL") &&
				rule.expect.eq === 0 &&
				Object.keys(rule.expect).length === 1,
		)
	);
}

/**
 * A separate, read-only gate for manually inspected, already packaged renditions.
 * It cannot update an EncodingJob or authorize the single-object promotion path.
 */
export async function assertFileQcPackageReady(
	prisma: AppPrismaClient,
	referenceId: string,
	renditions: readonly FileQcPackageRendition[],
	algorithmVersion: string,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const ids = [referenceId, ...renditions.map((item) => item.reportId)];
	const reject = (): never => {
		throw new FileQcInvalidRequest(
			"Incomplete or mismatched package QC evidence",
		);
	};
	if (ids.length < 3 || ids.length > 13 || new Set(ids).size !== ids.length)
		return reject();
	return prisma.$transaction(
		async (tx) => {
			if (!(await lockActivePublicationOrganization(tx))) return reject();
			const reports = await tx.fileQcJob.findMany({
				where: {
					organizationId,
					id: { in: ids },
					mode: "FULL",
					status: "FINISHED",
				},
				include: {
					findings: {
						select: {
							id: true,
							measured: true,
							...FILE_QC_GATE_FINDING_SELECT,
						},
					},
				},
			});
			if (reports.length !== ids.length) return reject();
			const byId = new Map(reports.map((row) => [row.id, row]));
			const reference = byId.get(referenceId);
			if (reference?.direction !== "INTAKE") return reject();
			const timeline = (row: FileQcJob) =>
				fileQcVideoTimelineSchema.safeParse(
					jsonRecord(row.structuralProbe)?.observedVideoTimeline,
				).data;
			const expected = timeline(reference);
			if (!expected) return reject();

			const objects = new Set<string>();
			for (const row of reports) {
				const source = parseFileQcSourceIdentity(row.sourceIdentity);
				const address = verificationRequestSha256([
					row.namespaceId,
					row.bucket,
					row.objectKey,
				]);
				if (objects.has(address)) return reject();
				objects.add(address);
				if (
					isPublicationStagingKey(row.objectKey.replace(/^\/+/, "")) ||
					(!source.generation &&
						(!source.versionId || source.versionId === "null")) ||
					row.cancelRequestedAt ||
					row.encodingJobId ||
					row.triggerKey?.startsWith(FILE_QC_PUBLICATION_TRIGGER_PREFIX) ||
					row.findings.some(
						(f) => f.severity === "ERROR" || f.severity === "FATAL",
					) ||
					fileQcReportGate(row, row.findings) !== "PASSED"
				)
					return reject();
				const target = recordedTarget(row, source);
				if (!target || target.algorithmVersion !== algorithmVersion)
					return reject();
				if (row.id === referenceId) continue;
				const item = renditions.find((r) => r.reportId === row.id);
				const output = timeline(row);
				// A stale avc1 sample entry can disagree with the measured
				// picture even when the file decodes without errors.
				const video = jsonRecord(row.structuralProbe)?.video;
				const picture =
					Array.isArray(video) && video.length === 1
						? jsonRecord(video[0])
						: undefined;
				if (
					!item ||
					row.direction !== "OUTPUT" ||
					row.referenceQcJobId !== referenceId ||
					!packageAudioMatches(reference, row) ||
					!currentFileQcTransfer(reference, row, organizationId) ||
					item.sha256 !== target.sha256 ||
					item.profileDigest !== target.profileDigest ||
					item.bytes !== source.size ||
					!output?.cadenceTicks ||
					!picture ||
					picture.attachedPicture !== false ||
					picture.codec !== "h264" ||
					picture.index !== output.streamIndex ||
					picture.width !== item.width ||
					picture.height !== item.height ||
					output.frameCount !== item.frameCount ||
					output.firstPts !== 0 ||
					BigInt(item.duration) * BigInt(output.timeBase.den) !==
						BigInt(item.timescale) *
							BigInt(output.frameCount) *
							BigInt(output.cadenceTicks) *
							BigInt(output.timeBase.num) ||
					compareFileQcVideoTimelines({
						expected,
						output,
						outputToExpectedOffsetSeconds: { num: 0, den: 1 },
					}).status !== "MATCH" ||
					!allowsFileQcPublication("BLOCK_PUBLISH", target, {
						reportId: row.id,
						status: row.status,
						direction: row.direction,
						target,
						findings: row.findings.map(
							({ id, ruleId, severity, ignoredByRegion }) => ({
								id,
								ruleId,
								severity,
								ignoredByRegion,
								review: "OPEN",
							}),
						),
					})
				)
					return reject();
			}
			// Prisma may fetch reports and their findings in separate statements.
			// A concurrent reset must never erase errors from an older PASS snapshot.
		},
		{ isolationLevel: "RepeatableRead" },
	);
}
