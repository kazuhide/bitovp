import { randomUUID } from "node:crypto";
import {
	identifyFileQcRangeContainer,
	redactSecrets,
	verificationRequestSha256,
} from "@bitovp/core";
import type {
	FileQcJob,
	FileQcMode,
	FileQcStatus,
	FileQcVerdict,
	Prisma,
} from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	type FileQcFastStructuralAcquisition,
	parseFileQcFastStructuralAcquisition,
} from "./file-qc-acquisition";
import {
	currentFileQcReference,
	FILE_QC_INTAKE_REFERENCE_SELECT,
	FileQcInvalidRequest,
	type FileQcSourceIdentity,
	isRecord,
	parseFastStructuralFileQcSourceIdentity,
	parseFileQcSourceIdentity,
	requireFileQcOrganization,
} from "./file-qc-admission";
import { fileQcDiscoveryClock } from "./file-qc-clock";

const activeStatuses = [
	"PENDING",
	"STAGING",
	"PROBING",
	"ANALYZING",
	"EVALUATING",
] as const satisfies readonly FileQcStatus[];

type RunningFileQcStatus = Exclude<(typeof activeStatuses)[number], "PENDING">;
type FileQcLease = { id: string; leaseToken: string };
type LeasedFileQcJob = FileQcJob & { leaseToken: string; leaseUntil: Date };

export const FILE_QC_WAITING_FOR_SCAN_CAPACITY = "WAITING_FOR_SCAN_CAPACITY";

const maxAttempts = 3;
const expiredLeaseError = "File QC worker lease expired after three attempts";
const scratchCapacityError = "FILE_QC_SCRATCH_CAPACITY_EXCEEDED";

export async function fileQcDatabaseTime(prisma: AppTransactionClient) {
	const [clock] = await prisma.$queryRaw<{ now: Date }[]>`
		SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS "now"
	`;
	if (!clock) throw new Error("File QC database clock unavailable");
	return clock.now;
}

export function fileQcLeaseDeadline(now: Date, leaseMs: number): Date {
	if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > 86_400_000)
		throw new RangeError("Invalid File QC lease duration");
	return new Date(now.getTime() + leaseMs);
}

async function lockFileQcJob(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
) {
	const [job] = await tx.$queryRaw<
		Pick<
			FileQcJob,
			| "id"
			| "status"
			| "leaseToken"
			| "leaseUntil"
			| "cancelRequestedAt"
			| "attempts"
			| "startedAt"
			| "progressPct"
			| "currentStage"
			| "sourceIdentity"
			| "mode"
			| "credentialId"
			| "namespaceId"
			| "bucket"
			| "objectKey"
		>[]
	>`
		SELECT id, status, "leaseToken", "leaseUntil", "cancelRequestedAt", attempts,
			"startedAt", "progressPct", "currentStage", "sourceIdentity",
			mode, "credentialId", "namespaceId", bucket, "objectKey"
		FROM "FileQcJob"
		WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
		FOR UPDATE
	`;
	return job;
}

type LockedJob = NonNullable<Awaited<ReturnType<typeof lockFileQcJob>>>;

function canRun(job: LockedJob): boolean {
	return activeStatuses.some((status) => status === job.status);
}

function ownsLiveLease(
	job: LockedJob | undefined,
	lease: FileQcLease,
	now: Date,
): job is LockedJob & { leaseUntil: Date } {
	return Boolean(
		job &&
			canRun(job) &&
			job.leaseToken === lease.leaseToken &&
			job.leaseUntil &&
			job.leaseUntil > now,
	);
}

const clearedLease = { leaseToken: null, leaseUntil: null, currentStage: null };

/** Authorize reclaim of a Worker-owned spool in the client's tenant. */
export async function authorizeFileQcSpoolReclaim(
	prisma: AppPrismaClient,
	lease: FileQcLease & { organizationId: string },
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	if (lease.organizationId !== organizationId) return false;
	return prisma.$transaction(async (tx) => {
		const job = await lockFileQcJob(tx, organizationId, lease.id);
		// A removed job or superseded token cannot be renewed.
		if (!job || job.leaseToken !== lease.leaseToken) return true;
		const now = await fileQcDatabaseTime(tx);
		if (ownsLiveLease(job, lease, now)) return false;
		// Clear the expired token before releasing the lock, including when
		// the database clock later moves backward. Claim still owns retries.
		await tx.fileQcJob.update({
			where: { id: lease.id, organizationId },
			data: clearedLease,
		});
		return true;
	});
}

function claimableFileQcWhere(organizationId: string, now: Date) {
	return {
		organizationId,
		status: { in: [...activeStatuses] },
		OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
	} satisfies Prisma.FileQcJobWhereInput;
}

const claimableFileQcOrder = [
	{ createdAt: "asc" },
	{ id: "asc" },
] satisfies Prisma.FileQcJobOrderByWithRelationInput[];

export type FileQcDiscoveryCursor = {
	through: Date;
	after: Pick<FileQcJob, "createdAt" | "id">;
};

/** Includes abandoned jobs that the sweep needs to settle after cancellation or exhaustion. */
export async function findClaimableFileQcJobs(
	prisma: AppPrismaClient,
	limit = 25,
) {
	const organizationId = requireFileQcOrganization(prisma);
	if (!Number.isSafeInteger(limit) || limit <= 0)
		throw new RangeError("Invalid File QC discovery limit");
	return prisma.$transaction(async (tx) => {
		const now = await fileQcDatabaseTime(tx);
		return tx.fileQcJob.findMany({
			where: claimableFileQcWhere(organizationId, now),
			orderBy: claimableFileQcOrder,
			select: { id: true, organizationId: true, mode: true },
			take: limit,
		});
	});
}

/** Seek past examined candidates while keeping one pass finite during new submissions. */
export async function pageClaimableFileQcJobs(
	prisma: AppPrismaClient,
	limit: number,
	cursor?: FileQcDiscoveryCursor,
) {
	const organizationId = requireFileQcOrganization(prisma);
	if (
		!Number.isSafeInteger(limit) ||
		limit <= 0 ||
		!Number.isSafeInteger(limit + 1)
	)
		throw new RangeError("Invalid File QC discovery limit");
	return prisma.$transaction(async (tx) => {
		const { now, createdThrough } = await fileQcDiscoveryClock(tx);
		const through = cursor?.through ?? createdThrough;
		const after = cursor?.after;
		const rows = await tx.fileQcJob.findMany({
			where: {
				...claimableFileQcWhere(organizationId, now),
				createdAt: { lte: through },
				...(after
					? {
							AND: [
								{
									OR: [
										{ createdAt: { gt: after.createdAt } },
										{ createdAt: after.createdAt, id: { gt: after.id } },
									],
								},
							],
						}
					: {}),
			},
			orderBy: claimableFileQcOrder,
			select: { id: true, organizationId: true, createdAt: true, mode: true },
			take: limit + 1,
		});
		return {
			through,
			candidates: rows.slice(0, limit),
			hasMore: rows.length > limit,
		};
	});
}

export async function claimFileQcJob(
	prisma: AppPrismaClient,
	input: {
		id: string;
		leaseMs: number;
		scratchBudget?: { availableBytes: bigint; maximumBytes: bigint };
	},
): Promise<LeasedFileQcJob | null> {
	const organizationId = requireFileQcOrganization(prisma);
	const where = { id: input.id, organizationId };
	return prisma.$transaction(async (tx) => {
		const job = await lockFileQcJob(tx, organizationId, input.id);
		if (!job || !canRun(job)) return null;
		// Check after the row lock so a worker that waited on it uses DB time.
		const now = await fileQcDatabaseTime(tx);
		if (job.leaseUntil && job.leaseUntil > now) return null;
		if (job.cancelRequestedAt || job.attempts >= maxAttempts) {
			await tx.fileQcJob.update({
				where,
				data: {
					...clearedLease,
					status: job.cancelRequestedAt ? "CANCELED" : "ERROR",
					finishedAt: now,
					error: job.cancelRequestedAt ? null : expiredLeaseError,
				},
			});
			return null;
		}
		if (input.scratchBudget && job.mode !== "FAST_STRUCTURAL") {
			let sourceBytes = 0n;
			try {
				sourceBytes = BigInt(
					parseFileQcSourceIdentity(job.sourceIdentity).size,
				);
			} catch (error) {
				// Let the regular Worker path diagnose old or invalid identity data.
				if (!(error instanceof FileQcInvalidRequest)) throw error;
			}
			if (sourceBytes > input.scratchBudget.maximumBytes) {
				await tx.fileQcJob.update({
					where,
					data: {
						...clearedLease,
						status: "ERROR",
						finishedAt: now,
						error: scratchCapacityError,
					},
				});
				return null;
			}
			if (sourceBytes > input.scratchBudget.availableBytes) return null;
		}
		const leaseToken = randomUUID();
		const leaseUntil = fileQcLeaseDeadline(now, input.leaseMs);
		const stage = job.mode === "FAST_STRUCTURAL" ? "PROBING" : "STAGING";
		const claimed = await tx.fileQcJob.update({
			where,
			data: {
				status: stage,
				currentStage: stage,
				progressPct: 0,
				attempts: { increment: 1 },
				startedAt: job.startedAt ?? now,
				error: null,
				finishedAt: null,
				leaseToken,
				leaseUntil,
			},
		});
		return { ...claimed, leaseToken, leaseUntil };
	});
}

const stageOrder: readonly FileQcStatus[] = activeStatuses;

export async function renewFileQcLease(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	input: {
		leaseMs: number;
		status?: RunningFileQcStatus;
		progressPct?: number;
		currentStage?: string;
	},
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	if (
		input.progressPct !== undefined &&
		(!Number.isInteger(input.progressPct) ||
			input.progressPct < 0 ||
			input.progressPct > 100)
	) {
		throw new RangeError("Invalid File QC progress");
	}
	return prisma.$transaction(async (tx) => {
		const job = await lockFileQcJob(tx, organizationId, lease.id);
		if (!job) return false;
		const now = await fileQcDatabaseTime(tx);
		if (!ownsLiveLease(job, lease, now) || job.cancelRequestedAt) return false;
		const deadline = fileQcLeaseDeadline(now, input.leaseMs);
		const canAdvanceStage =
			input.status === undefined ||
			stageOrder.indexOf(input.status) >= stageOrder.indexOf(job.status);
		await tx.fileQcJob.update({
			where: { id: lease.id, organizationId },
			data: {
				leaseUntil: job.leaseUntil > deadline ? job.leaseUntil : deadline,
				status: canAdvanceStage ? input.status : undefined,
				currentStage: canAdvanceStage
					? (input.currentStage ?? input.status)
					: undefined,
				progressPct:
					input.progressPct === undefined
						? undefined
						: Math.max(job.progressPct, input.progressPct),
			},
		});
		return true;
	});
}

export type FileQcFindingData = Omit<
	Prisma.FileQcFindingCreateManyInput,
	| "organizationId"
	| "qcJobId"
	| "reviewStatus"
	| "reviewNote"
	| "reviewedBy"
	| "reviewedAt"
	| "createdAt"
>;

export type FileQcTimeSeriesData = Omit<
	Prisma.FileQcTimeSeriesCreateManyInput,
	"organizationId" | "qcJobId" | "createdAt"
>;

export type FinalizeFileQcJobInput = {
	verdict: FileQcVerdict;
	sourceIdentity: FileQcSourceIdentity;
	targetSha256: string;
	targetBytes: bigint;
	provenance: Prisma.InputJsonValue;
	structuralProbe: Prisma.InputJsonValue;
	signalSummary?: Prisma.InputJsonValue;
	recommendedActions?: Prisma.InputJsonValue;
	findingCounts?: Prisma.InputJsonValue;
	findings?: readonly FileQcFindingData[];
	timeSeries?: readonly FileQcTimeSeriesData[];
};

class LeaseExpiredDuringFinalization extends Error {}
const staleIntake = "FILE_QC_INTAKE_APPROVAL_CHANGED";

const committedSelect = {
	organizationId: true,
	id: true,
	mode: true,
	finishedAt: true,
	attempts: true,
	targetSha256: true,
	sourceIdentity: true,
	profileSnapshot: true,
} satisfies Prisma.FileQcJobSelect;

type FinalizedJob = Prisma.FileQcJobGetPayload<{
	select: typeof committedSelect;
}>;

export type CommittedFileQcIdentity = Readonly<
	Omit<FinalizedJob, "id" | "mode" | "finishedAt" | "targetSha256"> & {
		qcJobId: string;
		mode: "FULL";
		finishedAt: Date;
		targetSha256: string;
	}
>;

async function finalizeFileQcLease(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	mode: FileQcMode,
	prepare: (
		tx: AppTransactionClient,
		job: LockedJob,
		organizationId: string,
	) => Promise<Prisma.FileQcJobUncheckedUpdateInput | typeof staleIntake>,
): Promise<FinalizedJob | null> {
	const organizationId = requireFileQcOrganization(prisma);
	try {
		return await prisma.$transaction(async (tx) => {
			const job = await lockFileQcJob(tx, organizationId, lease.id);
			if (!job || job.mode !== mode) return null;
			const now = await fileQcDatabaseTime(tx);
			if (!ownsLiveLease(job, lease, now) || job.cancelRequestedAt) return null;
			const result = await prepare(tx, job, organizationId);
			const finishedAt = await fileQcDatabaseTime(tx);
			if (job.leaseUntil <= finishedAt)
				throw new LeaseExpiredDuringFinalization();
			if (result === staleIntake) {
				// A retry of this job would use the same immutable admission
				// snapshot. Keep the error, and release its unpublished thumbnails.
				await tx.fileQcJob.update({
					where: { id: lease.id, organizationId },
					data: {
						...clearedLease,
						status: "ERROR",
						verdict: null,
						error: staleIntake,
						finishedAt,
					},
				});
				return null;
			}
			return tx.fileQcJob.update({
				where: { id: lease.id, organizationId },
				select: committedSelect,
				data: {
					...result,
					...clearedLease,
					status: "FINISHED",
					progressPct: 100,
					error: null,
					finishedAt,
				},
			});
		});
	} catch (error) {
		if (error instanceof LeaseExpiredDuringFinalization) return null;
		throw error;
	}
}

function boundSourceIdentity(job: LockedJob, value: FileQcSourceIdentity) {
	const fast = job.mode === "FAST_STRUCTURAL";
	const identity = fast
		? parseFastStructuralFileQcSourceIdentity(value)
		: parseFileQcSourceIdentity(value);
	const pinned = fast
		? parseFastStructuralFileQcSourceIdentity(job.sourceIdentity)
		: job.sourceIdentity;
	if (verificationRequestSha256(identity) !== verificationRequestSha256(pinned))
		throw new Error("File QC evidence does not match the pinned source");
	return identity;
}

/** The output lease is locked. Only MATCHED used an operator approval.
 * CINEMATIC_MATCH is independent evidence from the two signal scans. */
async function approvalsStillCurrent(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
	findings: readonly FileQcFindingData[],
) {
	const matches = new Set<string>();
	for (const { measured } of findings) {
		if (!isRecord(measured) || !("referenceComparison" in measured)) continue;
		const comparison: unknown = measured.referenceComparison;
		if (!isRecord(comparison) || comparison.status !== "MATCHED") continue;
		if (typeof comparison.matchedIntakeReportId !== "string") return false;
		matches.add(comparison.matchedIntakeReportId);
	}
	if (!matches.size) return true;
	const output = await tx.fileQcJob.findUnique({
		where: { id, organizationId, direction: "OUTPUT" },
		select: {
			referenceQcJobId: true,
			referenceSnapshot: true,
			createdAt: true,
		},
	});
	const intakeId = output?.referenceQcJobId;
	if (
		!intakeId ||
		matches.size !== 1 ||
		!matches.has(intakeId) ||
		!isRecord(output.referenceSnapshot) ||
		!Array.isArray(output.referenceSnapshot.findings) ||
		!output.referenceSnapshot.findings.length
	)
		return false;

	// Lock the source before reading its measurements, plus all finding rows
	// (including currently unapproved ones). Review updates lock the finding,
	// not its parent job. Hold both through the output's terminal transition.
	const [locked] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "FileQcJob"
		WHERE "organizationId" = ${organizationId}::uuid AND id = ${intakeId}::uuid
			AND direction = 'INTAKE'
		FOR UPDATE
	`;
	if (!locked) return false;
	const intake = await tx.fileQcJob.findUnique({
		where: { id: intakeId, organizationId },
		select: {
			...FILE_QC_INTAKE_REFERENCE_SELECT,
			id: true,
			finishedAt: true,
			structuralProbe: true,
			signalSummary: true,
		},
	});
	if (!intake) return false;
	const current = await tx.$queryRaw<
		Parameters<typeof currentFileQcReference>[0]["findings"]
	>`
		SELECT id, "ruleId", category, "streamIndex", "startSec", "endSec",
			"reviewStatus", "reviewedAt", "confirmedIntentional"
		FROM "FileQcFinding"
		WHERE "organizationId" = ${organizationId}::uuid AND "qcJobId" = ${intakeId}::uuid
		ORDER BY id FOR SHARE
	`;
	return currentFileQcReference(
		{ ...intake, findings: current },
		output,
		organizationId,
	);
}

/** Findings and time series only become visible with the terminal full report. */
export async function finalizeFileQcJob(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	input: FinalizeFileQcJobInput,
): Promise<boolean> {
	return (await finalizeFileQcJobWithReceipt(prisma, lease, input)) !== null;
}

/** Return the exact committed values only after the transaction resolves.
 * An ambiguous commit rejects as before, so the worker can retain its evidence. */
export async function finalizeFileQcJobWithReceipt(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	input: FinalizeFileQcJobInput,
): Promise<CommittedFileQcIdentity | null> {
	const committed = await finalizeFileQcLease(
		prisma,
		lease,
		"FULL",
		async (tx, job, organizationId) => {
			const sourceIdentity = boundSourceIdentity(job, input.sourceIdentity);
			if (input.targetBytes !== BigInt(sourceIdentity.size))
				throw new Error("File QC evidence does not match the pinned source");
			if (
				input.findings &&
				!(await approvalsStillCurrent(
					tx,
					organizationId,
					job.id,
					input.findings,
				))
			)
				return staleIntake;

			const resultScope = { organizationId, qcJobId: lease.id };
			await tx.fileQcFinding.deleteMany({ where: resultScope });
			await tx.fileQcTimeSeries.deleteMany({ where: resultScope });
			if (input.findings?.length)
				await tx.fileQcFinding.createMany({
					data: input.findings.map((finding) => ({
						...finding,
						...resultScope,
					})),
				});
			if (input.timeSeries?.length)
				await tx.fileQcTimeSeries.createMany({
					data: input.timeSeries.map((series) => ({
						...series,
						...resultScope,
					})),
				});
			return {
				verdict: input.verdict,
				sourceIdentity,
				targetSha256: input.targetSha256,
				targetBytes: input.targetBytes,
				provenance: input.provenance,
				structuralProbe: input.structuralProbe,
				signalSummary: input.signalSummary,
				recommendedActions: input.recommendedActions,
				findingCounts: input.findingCounts,
			};
		},
	);
	if (!committed) return null;
	const { id, mode, finishedAt, targetSha256, ...rest } = committed;
	if (mode !== "FULL" || finishedAt === null || targetSha256 === null)
		throw new Error("Missing committed full File QC identity");
	return { ...rest, qcJobId: id, mode, finishedAt, targetSha256 };
}

export type FinalizeFastStructuralFileQcJobInput = {
	sourceIdentity: FileQcSourceIdentity;
	structuralProbe: Prisma.InputJsonObject;
	acquisition: FileQcFastStructuralAcquisition;
};

/** Seal the observed structure and read receipt without creating a QC verdict. */
export async function finalizeFastStructuralFileQcJob(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	input: FinalizeFastStructuralFileQcJobInput,
): Promise<boolean> {
	const committed = await finalizeFileQcLease(
		prisma,
		lease,
		"FAST_STRUCTURAL",
		async (_tx, job, orgId) => {
			const identity = boundSourceIdentity(job, input.sourceIdentity);
			const acquisition = parseFileQcFastStructuralAcquisition(
				input.acquisition,
			);
			if (!isRecord(input.structuralProbe))
				throw new FileQcInvalidRequest("Invalid structural inspection result");
			const { tools, container, video, audio }: Record<string, unknown> =
				input.structuralProbe;
			const proof = identifyFileQcRangeContainer(container);
			if (
				!acquisition ||
				!isRecord(tools) ||
				tools.ffprobeVersion !== acquisition.tools.ffprobeVersion ||
				tools.mediaInfoVersion !== acquisition.tools.mediaInfoVersion ||
				tools.mediaInfoAvailable !== true ||
				!isRecord(container) ||
				!proof ||
				proof.family !== container.rangeFamily ||
				!Array.isArray(video) ||
				!Array.isArray(audio)
			)
				throw new FileQcInvalidRequest("Invalid structural inspection result");
			return {
				acquisition,
				structuralProbe: input.structuralProbe,
				provenance: {
					mode: "FAST_STRUCTURAL",
					source: {
						orgId,
						credentialId: job.credentialId,
						namespaceId: job.namespaceId,
						bucket: job.bucket,
						key: job.objectKey,
						identity,
					},
					runtime: acquisition.tools,
				},
			};
		},
	);
	return committed !== null;
}

/** A cancellation requested before this write wins over both retry and failure. */
export async function failFileQcJob(
	prisma: AppPrismaClient,
	lease: FileQcLease,
	input: {
		error: string;
		retry?: boolean;
		waitForScratch?: boolean;
		waitForScanCapacity?: boolean;
	},
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockFileQcJob(tx, organizationId, lease.id);
		if (!job) return false;
		const now = await fileQcDatabaseTime(tx);
		if (!ownsLiveLease(job, lease, now)) return false;
		const canceled = job.cancelRequestedAt !== null;
		const waitingForCapacity =
			!canceled &&
			job.attempts > 0 &&
			((job.mode === "FULL" &&
				input.waitForScratch === true &&
				job.status === "STAGING") ||
				(input.waitForScanCapacity === true &&
					job.status === "PROBING" &&
					job.currentStage === FILE_QC_WAITING_FOR_SCAN_CAPACITY));
		const retry =
			waitingForCapacity ||
			(!canceled && input.retry === true && job.attempts < maxAttempts);
		await tx.fileQcJob.update({
			where: { id: lease.id, organizationId },
			data: {
				...clearedLease,
				status: canceled ? "CANCELED" : retry ? "PENDING" : "ERROR",
				attempts: waitingForCapacity ? { decrement: 1 } : undefined,
				progressPct: waitingForCapacity ? 0 : undefined,
				error: canceled ? null : redactSecrets(input.error).slice(0, 2_000),
				finishedAt: retry ? null : now,
			},
		});
		return true;
	});
}

/** Queued or abandoned work cancels immediately; an active worker owns cleanup. */
export async function requestFileQcCancellation(
	prisma: AppPrismaClient,
	id: string,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const where = { id, organizationId };
	return prisma.$transaction(async (tx) => {
		const job = await lockFileQcJob(tx, organizationId, id);
		if (!job) return null;
		if (!canRun(job)) return tx.fileQcJob.findUnique({ where });

		const now = await fileQcDatabaseTime(tx);
		const cancelRequestedAt = job.cancelRequestedAt ?? now;
		if (job.leaseUntil && job.leaseUntil > now)
			return job.cancelRequestedAt
				? tx.fileQcJob.findUnique({ where })
				: tx.fileQcJob.update({ where, data: { cancelRequestedAt } });

		return tx.fileQcJob.update({
			where,
			data: {
				...clearedLease,
				status: "CANCELED",
				cancelRequestedAt,
				finishedAt: now,
				error: null,
			},
		});
	});
}
