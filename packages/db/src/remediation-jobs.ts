import { randomUUID } from "node:crypto";
import {
	fileQcTargetIdentitySchema,
	isValidRemediationRecoveryCount,
	type RemediationAttemptReservation,
	redactSecrets,
	refundRemediationCapacityWait,
	reserveRemediationAttempt,
	reserveRemediationRenderAttempt,
	supportsFileQcRemediationOutputProfile,
	verificationRequestSha256,
} from "@bitovp/core";
import type { FileQcJob, Prisma, RemediationJob } from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	FileQcInvalidRequest,
	FileQcRequestConflict,
	type FileQcSourceIdentity,
	isFileQcText,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	prepareFileQcJobData,
	requireFileQcOrganization,
} from "./file-qc-admission";
import { fileQcDiscoveryClock } from "./file-qc-clock";
import {
	type FileQcDiscoveryCursor,
	fileQcDatabaseTime,
	fileQcLeaseDeadline,
} from "./file-qc-jobs";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const sha256 = /^[0-9a-f]{64}$/u;
const targetFields = fileQcTargetIdentitySchema.keyof().options;
const requestStatuses = ["PENDING", "RUNNING"] as const;
const terminalQcStatuses = ["FINISHED", "ERROR", "CANCELED"] as const;
const clearedLease = { leaseToken: null, leaseUntil: null };
const invalidRecoveryCountError =
	"Remediation recovery attempt count is invalid";

export type CreateRemediationJobInput = {
	/** Server-generated ID also used when deriving the destination key. */
	id: string;
	sourceQcJobId: string;
	destination: {
		credentialId: string;
		namespaceId: string;
		bucket: string;
		key: string;
	};
	recipes: Prisma.InputJsonArray;
	maxAttempts?: number;
};

export type RemediationLease = { id: string; leaseToken: string };

type SealedFileQcReport = Omit<FileQcJob, "sourceIdentity" | "targetSha256"> & {
	sourceIdentity: FileQcSourceIdentity;
	targetSha256: string;
};

export function assertRemediationOutputProfileSupported(snapshot: unknown) {
	const { rules } = parseFileQcProfileSnapshot(snapshot);
	if (!supportsFileQcRemediationOutputProfile(rules.standardProfile))
		throw new FileQcInvalidRequest(
			"Remediation cannot verify the required perceptual quality evidence",
		);
}

function sealedReport(report: FileQcJob | null): SealedFileQcReport | null {
	if (
		report?.status !== "FINISHED" ||
		!report.verdict ||
		!report.finishedAt ||
		!report.targetSha256 ||
		!sha256.test(report.targetSha256)
	)
		return null;
	const provenance = report.provenance;
	const target = fileQcTargetIdentitySchema.safeParse(
		provenance && typeof provenance === "object" && !Array.isArray(provenance)
			? provenance.target
			: undefined,
	);
	if (!target.success) return null;
	try {
		const sourceIdentity = parseFileQcSourceIdentity(report.sourceIdentity);
		const { profileDigest } = parseFileQcProfileSnapshot(
			report.profileSnapshot,
		);
		const expected = {
			orgId: report.organizationId,
			credentialId: report.credentialId,
			namespaceId: report.namespaceId,
			bucket: report.bucket,
			key: report.objectKey,
			objectVersion: verificationRequestSha256(sourceIdentity),
			sha256: report.targetSha256,
			profileDigest,
			algorithmVersion: target.data.algorithmVersion,
		};
		if (
			report.targetBytes !== BigInt(sourceIdentity.size) ||
			targetFields.some((field) => target.data[field] !== expected[field])
		)
			return null;
		return { ...report, sourceIdentity, targetSha256: report.targetSha256 };
	} catch (error) {
		if (error instanceof FileQcInvalidRequest) return null;
		throw error;
	}
}

/** Admit one immutable correction request from a version-pinned report. */
export async function createRemediationJob(
	prisma: AppPrismaClient,
	input: CreateRemediationJobInput,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const { destination, recipes, maxAttempts = 1 } = input;
	if (
		![input.id, input.sourceQcJobId, destination.credentialId].every((id) =>
			uuid.test(id),
		) ||
		![destination.namespaceId, destination.bucket, destination.key].every(
			isFileQcText,
		) ||
		!Array.isArray(recipes) ||
		recipes.length === 0 ||
		!Number.isInteger(maxAttempts) ||
		maxAttempts < 1 ||
		maxAttempts > 3
	)
		throw new FileQcInvalidRequest("Invalid remediation request");
	const id = input.id.toLowerCase();
	const sourceQcJobId = input.sourceQcJobId.toLowerCase();
	return prisma.$transaction(async (tx) => {
		const source = sealedReport(
			await tx.fileQcJob.findUnique({
				where: { id: sourceQcJobId, organizationId },
			}),
		);
		if (!source)
			throw new FileQcInvalidRequest(
				"Remediation requires sealed source QC evidence",
			);
		assertRemediationOutputProfileSupported(source.profileSnapshot);
		if (
			source.namespaceId === destination.namespaceId &&
			source.bucket === destination.bucket &&
			source.objectKey === destination.key
		)
			throw new FileQcInvalidRequest(
				"Remediation requires a distinct destination",
			);

		const request = {
			id,
			organizationId,
			sourceQcJobId,
			recipes,
			srcCredentialId: source.credentialId,
			srcNamespaceId: source.namespaceId,
			srcBucket: source.bucket,
			srcKey: source.objectKey,
			srcSha256: source.targetSha256,
			dstCredentialId: destination.credentialId.toLowerCase(),
			dstNamespaceId: destination.namespaceId,
			dstBucket: destination.bucket,
			dstKey: destination.key,
			maxAttempts,
		};
		const { createdThrough: createdAt } = await fileQcDiscoveryClock(tx);
		const [created] = await tx.remediationJob.createManyAndReturn({
			data: { ...request, createdAt },
			skipDuplicates: true,
		});
		if (created) return created;
		const prior = await tx.remediationJob.findUnique({
			where: { id, organizationId },
		});
		if (
			!prior ||
			Object.entries(request).some(([field, value]) => {
				const stored = prior[field as keyof typeof request];
				return field === "recipes"
					? verificationRequestSha256(stored) !==
							verificationRequestSha256(value)
					: stored !== value;
			})
		)
			throw new FileQcRequestConflict("Remediation request ID already used");
		return prior;
	});
}

async function lockRemediationJob(
	tx: AppTransactionClient,
	organizationId: string,
	id: string,
) {
	const [job] = await tx.$queryRaw<RemediationJob[]>`
		SELECT * FROM "RemediationJob"
		WHERE "organizationId" = ${organizationId}::uuid AND id = ${id}::uuid
		FOR UPDATE
	`;
	return job;
}

/** Revoke an expired lease before removing its spool. */
export async function authorizeRemediationSpoolReclaim(
	prisma: AppPrismaClient,
	lease: RemediationLease & { organizationId: string },
): Promise<boolean> {
	const organizationId = requireFileQcOrganization(prisma);
	if (lease.organizationId !== organizationId) return false;
	return prisma.$transaction(async (tx) => {
		const job = await lockRemediationJob(tx, organizationId, lease.id);
		if (!job || job.leaseToken !== lease.leaseToken) return true;
		const now = await fileQcDatabaseTime(tx);
		if (job.status === "RUNNING" && job.leaseUntil && job.leaseUntil > now)
			return false;
		await tx.remediationJob.update({
			where: { id: job.id, organizationId },
			data: clearedLease,
		});
		return true;
	});
}

function discoveryLimit(limit: number) {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
		throw new RangeError("Invalid remediation discovery limit");
	return limit;
}

/** Advance a bounded pass past capacity refusals and stale candidates. */
export async function pageClaimableRemediationJobs(
	prisma: AppPrismaClient,
	limit: number,
	cursor?: FileQcDiscoveryCursor,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const take = discoveryLimit(limit);
	return prisma.$transaction(async (tx) => {
		const { now, createdThrough } = await fileQcDiscoveryClock(tx);
		const through = cursor?.through ?? createdThrough;
		const after = cursor?.after;
		const rows = await tx.remediationJob.findMany({
			where: {
				organizationId,
				status: { in: [...requestStatuses] },
				OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
				createdAt: { lte: through },
				AND: after
					? [
							{
								OR: [
									{ createdAt: { gt: after.createdAt } },
									{ createdAt: after.createdAt, id: { gt: after.id } },
								],
							},
						]
					: undefined,
			},
			orderBy: [{ createdAt: "asc" }, { id: "asc" }],
			select: { id: true, organizationId: true, createdAt: true },
			take: take + 1,
		});
		return {
			through,
			candidates: rows.slice(0, take),
			hasMore: rows.length > take,
		};
	});
}

function requestIsActive(job: RemediationJob): boolean {
	return job.status === "PENDING" || job.status === "RUNNING";
}

export async function claimRemediationJob(
	prisma: AppPrismaClient,
	input: { id: string; leaseMs: number },
) {
	const organizationId = requireFileQcOrganization(prisma);
	const where = { id: input.id, organizationId };
	return prisma.$transaction(async (tx) => {
		const job = await lockRemediationJob(tx, organizationId, input.id);
		if (!job || !requestIsActive(job)) return null;
		const now = await fileQcDatabaseTime(tx);
		if (job.leaseUntil && job.leaseUntil > now) return null;
		const reservation = reserveRemediationAttempt(job, job.maxAttempts);
		if (job.cancelRequestedAt || reservation === null) {
			const failureReason = !isValidRemediationRecoveryCount(
				job.recoveryAttempts,
			)
				? invalidRecoveryCountError
				: job.dstSha256 !== null
					? "Remediation output recovery attempts exhausted"
					: "Remediation worker attempts exhausted";
			await tx.remediationJob.update({
				where,
				data: {
					...clearedLease,
					status: job.cancelRequestedAt ? "CANCELED" : "ERROR",
					finishedAt: now,
					error: job.cancelRequestedAt ? null : failureReason,
				},
			});
			return null;
		}
		const sourceQcJob = sealedReport(
			await tx.fileQcJob.findUnique({
				where: { id: job.sourceQcJobId, organizationId },
			}),
		);
		if (
			!sourceQcJob ||
			sourceQcJob.targetSha256 !== job.srcSha256 ||
			sourceQcJob.credentialId !== job.srcCredentialId ||
			sourceQcJob.namespaceId !== job.srcNamespaceId ||
			sourceQcJob.bucket !== job.srcBucket ||
			sourceQcJob.objectKey !== job.srcKey
		) {
			await tx.remediationJob.update({
				where,
				data: {
					...clearedLease,
					status: "ERROR",
					finishedAt: now,
					error: "Remediation source QC evidence unavailable",
				},
			});
			return null;
		}
		const leaseToken = randomUUID();
		const leaseUntil = fileQcLeaseDeadline(
			await fileQcDatabaseTime(tx),
			input.leaseMs,
		);
		const result = await tx.remediationJob.update({
			where,
			data: {
				status: "RUNNING",
				...reservation,
				startedAt: job.startedAt ?? now,
				finishedAt: null,
				error: null,
				leaseToken,
				leaseUntil,
			},
		});
		return { ...result, leaseToken, leaseUntil, sourceQcJob };
	});
}

async function withRemediationLease<T>(
	prisma: AppPrismaClient,
	lease: RemediationLease,
	run: (
		tx: AppTransactionClient,
		job: RemediationJob & { leaseUntil: Date },
		now: Date,
	) => Promise<T>,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.$transaction(async (tx) => {
		const job = await lockRemediationJob(tx, organizationId, lease.id);
		if (
			job?.status !== "RUNNING" ||
			job.leaseToken !== lease.leaseToken ||
			!job.leaseUntil ||
			!isValidRemediationRecoveryCount(job.recoveryAttempts)
		)
			return null;
		const now = await fileQcDatabaseTime(tx);
		if (job.leaseUntil <= now) return null;
		return run(tx, { ...job, leaseUntil: job.leaseUntil }, now);
	});
}

export async function renewRemediationLease(
	prisma: AppPrismaClient,
	lease: RemediationLease,
	input: { leaseMs: number },
): Promise<boolean> {
	return (
		(await withRemediationLease(prisma, lease, async (tx, job, now) => {
			if (job.cancelRequestedAt) return false;
			const deadline = fileQcLeaseDeadline(now, input.leaseMs);
			await tx.remediationJob.update({
				where: { id: job.id, organizationId: job.organizationId },
				data: {
					leaseUntil: job.leaseUntil > deadline ? job.leaseUntil : deadline,
				},
			});
			return true;
		})) === true
	);
}

/** Resume rendering only after readback established that the destination is absent. */
export async function beginRemediationRenderAfterMissingOutput(
	prisma: AppPrismaClient,
	lease: RemediationLease,
): Promise<boolean> {
	return (
		(await withRemediationLease(prisma, lease, async (tx, job) => {
			const attempts = reserveRemediationRenderAttempt(job, job.maxAttempts);
			if (
				job.cancelRequestedAt ||
				job.dstSha256 === null ||
				job.recoveryAttempts === 0 ||
				attempts === null
			)
				return false;
			await tx.remediationJob.update({
				where: { id: job.id, organizationId: job.organizationId },
				data: { attempts },
			});
			return true;
		})) === true
	);
}

/** Commit the exact output digest before the worker attempts the create-only PUT. */
export async function commitRemediationDestinationDigest(
	prisma: AppPrismaClient,
	lease: RemediationLease,
	input: {
		sha256: string;
		pass1Stats?: Prisma.InputJsonValue;
		redactedArgv?: Prisma.InputJsonValue;
	},
): Promise<boolean> {
	if (!sha256.test(input.sha256))
		throw new FileQcInvalidRequest("Invalid remediation output digest");
	return (
		(await withRemediationLease(prisma, lease, async (tx, job) => {
			if (job.cancelRequestedAt) return false;
			if (job.dstSha256 !== null) {
				if (job.dstSha256 !== input.sha256)
					throw new FileQcRequestConflict(
						"Remediation output digest already committed",
					);
				return true;
			}
			await tx.remediationJob.update({
				where: { id: job.id, organizationId: job.organizationId },
				data: {
					dstSha256: input.sha256,
					pass1Stats: input.pass1Stats,
					redactedArgv: input.redactedArgv,
				},
			});
			return true;
		})) === true
	);
}

class LeaseExpiredBeforeValidation extends Error {}

/** Publish the version-pinned OUTPUT verifier and release the processing lease atomically. */
export async function attachRemediationValidation(
	prisma: AppPrismaClient,
	lease: RemediationLease,
	input: {
		destinationIdentity: FileQcSourceIdentity;
	},
): Promise<FileQcJob | null> {
	try {
		return await withRemediationLease(prisma, lease, async (tx, job) => {
			if (job.cancelRequestedAt) return null;
			if (!job.dstSha256)
				throw new FileQcInvalidRequest("Remediation output digest is required");
			const source = await tx.fileQcJob.findUniqueOrThrow({
				where: { id: job.sourceQcJobId, organizationId: job.organizationId },
				select: { profileSnapshot: true, referenceQcJobId: true },
			});
			assertRemediationOutputProfileSupported(source.profileSnapshot);
			const { createdThrough: createdAt } = await fileQcDiscoveryClock(tx);
			const output = await tx.fileQcJob.create({
				data: {
					...prepareFileQcJobData(job.organizationId, {
						direction: "OUTPUT",
						credentialId: job.dstCredentialId,
						namespaceId: job.dstNamespaceId,
						bucket: job.dstBucket,
						objectKey: job.dstKey,
						triggerKey: `remediation-validation:${job.id}`,
						sourceIdentity: input.destinationIdentity,
						profileSnapshot: source.profileSnapshot,
						referenceQcJobId: source.referenceQcJobId,
					}),
					createdAt,
				},
			});
			if (job.leaseUntil <= (await fileQcDatabaseTime(tx)))
				throw new LeaseExpiredBeforeValidation();
			await tx.remediationJob.update({
				where: { id: job.id, organizationId: job.organizationId },
				data: {
					...clearedLease,
					status: "VERIFYING",
					outputQcJobId: output.id,
				},
			});
			return output;
		});
	} catch (error) {
		if (error instanceof LeaseExpiredBeforeValidation) return null;
		throw error;
	}
}

export function findReconcilableRemediationJobs(
	prisma: AppPrismaClient,
	limit = 25,
) {
	const organizationId = requireFileQcOrganization(prisma);
	return prisma.remediationJob.findMany({
		where: {
			organizationId,
			status: "VERIFYING",
			OR: [
				{ cancelRequestedAt: { not: null } },
				{ outputQcJobId: null },
				{ outputQcJob: { is: { status: { in: [...terminalQcStatuses] } } } },
			],
		},
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
		select: { id: true, organizationId: true },
		take: discoveryLimit(limit),
	});
}

/** Settle a handoff based solely on the exact recorded verifier and its verdict. */
export async function reconcileRemediationValidation(
	prisma: AppPrismaClient,
	id: string,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const where = { id, organizationId };
	return prisma.$transaction(async (tx) => {
		const job = await lockRemediationJob(tx, organizationId, id);
		if (job?.status !== "VERIFYING") return job ?? null;
		const validRecoveryCount = isValidRemediationRecoveryCount(
			job.recoveryAttempts,
		);
		const [output] =
			validRecoveryCount && job.outputQcJobId
				? await tx.$queryRaw<FileQcJob[]>`
				SELECT * FROM "FileQcJob"
				WHERE "organizationId" = ${organizationId}::uuid AND id = ${job.outputQcJobId}::uuid
				FOR UPDATE
			`
				: [];
		const canceled = job.cancelRequestedAt !== null;
		if (
			!canceled &&
			output &&
			!terminalQcStatuses.some((status) => status === output.status)
		)
			return job;
		const sealed = sealedReport(output ?? null);
		const verified =
			sealed?.direction === "OUTPUT" &&
			sealed.verdict === "PASS" &&
			sealed.targetSha256 === job.dstSha256 &&
			sealed.credentialId === job.dstCredentialId &&
			sealed.namespaceId === job.dstNamespaceId &&
			sealed.bucket === job.dstBucket &&
			sealed.objectKey === job.dstKey &&
			sealed.triggerKey === `remediation-validation:${job.id}`;
		const failureReason = validRecoveryCount
			? "Remediation verification did not produce a matching QC pass"
			: invalidRecoveryCountError;
		return tx.remediationJob.update({
			where,
			data: {
				...clearedLease,
				status: canceled ? "CANCELED" : verified ? "FINISHED" : "ERROR",
				finishedAt: await fileQcDatabaseTime(tx),
				error: canceled || verified ? null : failureReason,
			},
		});
	});
}

export async function failRemediationJob(
	prisma: AppPrismaClient,
	lease: RemediationLease,
	input: {
		error: string;
		retry?: boolean;
		/** Snapshot of the reserved attempt before a proven pre-render capacity refusal. */
		waitForCapacity?: RemediationAttemptReservation;
	},
): Promise<boolean> {
	return (
		(await withRemediationLease(prisma, lease, async (tx, job, now) => {
			const canceled = job.cancelRequestedAt !== null;
			const refund = refundRemediationCapacityWait({
				current: job,
				maxAttempts: job.maxAttempts,
				canceled,
				hasValidation: job.outputQcJobId !== null,
				error: input.error,
				waitForCapacity: input.waitForCapacity ?? null,
			});
			const retry =
				refund !== null ||
				(!canceled &&
					input.retry === true &&
					reserveRemediationAttempt(job, job.maxAttempts) !== null);
			await tx.remediationJob.update({
				where: { id: job.id, organizationId: job.organizationId },
				data: {
					...clearedLease,
					...refund,
					status: canceled ? "CANCELED" : retry ? "PENDING" : "ERROR",
					finishedAt: retry ? null : now,
					error: canceled ? null : redactSecrets(input.error).slice(0, 2_000),
				},
			});
			return true;
		})) === true
	);
}

export async function requestRemediationCancellation(
	prisma: AppPrismaClient,
	id: string,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const where = { id, organizationId };
	return prisma.$transaction(async (tx) => {
		const job = await lockRemediationJob(tx, organizationId, id);
		if (!job || (!requestIsActive(job) && job.status !== "VERIFYING"))
			return job ?? null;
		const now = await fileQcDatabaseTime(tx);
		const cancelRequestedAt = job.cancelRequestedAt ?? now;
		if (job.leaseUntil && job.leaseUntil > now) {
			return job.cancelRequestedAt
				? job
				: tx.remediationJob.update({ where, data: { cancelRequestedAt } });
		}
		if (job.status === "VERIFYING" && job.outputQcJobId) {
			await tx.fileQcJob.updateMany({
				where: {
					id: job.outputQcJobId,
					organizationId,
					status: { notIn: [...terminalQcStatuses] },
					cancelRequestedAt: null,
				},
				data: { cancelRequestedAt },
			});
		}
		return tx.remediationJob.update({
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
