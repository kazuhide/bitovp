import { verificationRequestSha256 } from "@bitovp/core";
import type { FileQcJob, FileQcShadowRun, Prisma } from "../generated/client";
import type { AppPrismaClient } from "./client";
import { requireFileQcOrganization } from "./file-qc-admission";
import type { CommittedFileQcIdentity } from "./file-qc-jobs";
import {
	checkShadowEvidence,
	type FileQcShadowDraft,
	MAX_SHADOW_PAYLOADS,
	serializedPayload,
	verifyCompressedPayloads,
} from "./file-qc-shadow-evidence";

const parentSelect = {
	organizationId: true,
	id: true,
	mode: true,
	status: true,
	finishedAt: true,
	attempts: true,
	targetSha256: true,
	sourceIdentity: true,
	profileSnapshot: true,
} satisfies Prisma.FileQcJobSelect;
type Parent = Pick<FileQcJob, keyof typeof parentSelect>;
type Binding = Pick<
	FileQcShadowRun,
	| "organizationId"
	| "qcJobId"
	| "committedFinishedAt"
	| "committedAttempts"
	| "targetSha256"
	| "sourceIdentityDigest"
	| "profileDigest"
>;

function matchesParent(job: Parent, binding: Binding) {
	return (
		job.organizationId === binding.organizationId &&
		job.id === binding.qcJobId &&
		job.mode === "FULL" &&
		job.status === "FINISHED" &&
		job.finishedAt?.getTime() === binding.committedFinishedAt.getTime() &&
		job.attempts === binding.committedAttempts &&
		job.targetSha256 !== null &&
		job.targetSha256 === binding.targetSha256 &&
		job.sourceIdentity !== null &&
		verificationRequestSha256(job.sourceIdentity) ===
			binding.sourceIdentityDigest &&
		verificationRequestSha256(job.profileSnapshot) === binding.profileDigest
	);
}

type Commit = Binding &
	Pick<
		FileQcShadowRun,
		| "shadowSchemaVer"
		| "overallStatus"
		| "detectorVersionsDigest"
		| "payloadDigest"
	>;

function identical(existing: Commit, expected: Commit) {
	return (
		existing.organizationId === expected.organizationId &&
		existing.qcJobId === expected.qcJobId &&
		existing.committedFinishedAt.getTime() ===
			expected.committedFinishedAt.getTime() &&
		existing.committedAttempts === expected.committedAttempts &&
		existing.targetSha256 === expected.targetSha256 &&
		existing.sourceIdentityDigest === expected.sourceIdentityDigest &&
		existing.profileDigest === expected.profileDigest &&
		existing.shadowSchemaVer === expected.shadowSchemaVer &&
		existing.overallStatus === expected.overallStatus &&
		existing.detectorVersionsDigest === expected.detectorVersionsDigest &&
		existing.payloadDigest === expected.payloadDigest
	);
}

type StoredEvidence = Parameters<typeof checkShadowEvidence>[0] & Commit;

function verifiedEvidence(stored: StoredEvidence) {
	try {
		const checked = checkShadowEvidence(stored);
		const { run } = checked;
		return stored.shadowSchemaVer === run.shadowSchemaVer &&
			stored.detectorVersionsDigest === run.detectorVersionsDigest &&
			stored.payloadDigest === run.payloadDigest
			? checked
			: null;
	} catch {
		return null;
	}
}

/** A separate, insert-only transaction after the full report has committed.
 * Uncertain commits reject. A caller can observe the real outcome via the read API. */
export async function persistFileQcShadowRun(
	prisma: AppPrismaClient,
	identity: CommittedFileQcIdentity,
	draft: FileQcShadowDraft,
	{ timeoutMs = 5000 }: { timeoutMs?: number } = {},
): Promise<
	| "PERSISTED"
	| "ALREADY_PERSISTED_IDENTICAL"
	| "CONFLICT_EXISTING_RUN"
	| "REJECTED_IDENTITY_MISMATCH"
> {
	const organizationId = requireFileQcOrganization(prisma);
	if (identity.organizationId !== organizationId || identity.mode !== "FULL")
		return "REJECTED_IDENTITY_MISMATCH";
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)
		throw new RangeError("Invalid File QC shadow transaction timeout");
	const { qcJobId } = identity;
	const { run, payloads } = checkShadowEvidence(draft);
	const data = {
		...run,
		organizationId,
		qcJobId,
		committedFinishedAt: new Date(identity.finishedAt),
		committedAttempts: identity.attempts,
		targetSha256: identity.targetSha256,
		sourceIdentityDigest: verificationRequestSha256(identity.sourceIdentity),
		profileDigest: verificationRequestSha256(identity.profileSnapshot),
	};
	await verifyCompressedPayloads(payloads);
	return prisma.$transaction(
		async (tx) => {
			const [job] = await tx.$queryRaw<Parent[]>`
			SELECT id, "organizationId", mode, status, "finishedAt", attempts,
				"targetSha256", "sourceIdentity", "profileSnapshot"
			FROM "FileQcJob"
			WHERE "organizationId" = ${organizationId}::uuid AND id = ${qcJobId}::uuid
			FOR UPDATE
		`;
			if (!job || !matchesParent(job, data))
				return "REJECTED_IDENTITY_MISMATCH";
			const [existing] = await tx.$queryRaw<
				(Omit<StoredEvidence, "payloads"> & { id: string })[]
			>`
			SELECT id, "organizationId", "qcJobId", "committedFinishedAt", "committedAttempts",
				"targetSha256", "sourceIdentityDigest", "profileDigest", "shadowSchemaVer",
				"overallStatus", "detectorVersionsDigest", "payloadDigest",
				"detectorVersions", "receiptsJson", "reconciliationJson", "byteStatsJson"
			FROM "FileQcShadowRun"
			WHERE "organizationId" = ${organizationId}::uuid AND "qcJobId" = ${qcJobId}::uuid
			FOR UPDATE
		`;
			if (existing) {
				if (!identical(existing, data)) return "CONFLICT_EXISTING_RUN";
				// A retained header alone cannot establish that every payload survived.
				// Hold the rows through commit and use the same validation as the API.
				const stored = await tx.$queryRaw<StoredEvidence["payloads"]>`
				SELECT detector, "streamIndex", "eventCount", "rawBytes", "storedBytes",
					"eventsJson", "eventsGzip"
				FROM "FileQcShadowPayload"
				WHERE "organizationId" = ${organizationId}::uuid AND "shadowRunId" = ${existing.id}::uuid
				LIMIT ${MAX_SHADOW_PAYLOADS + 1}
				FOR SHARE
			`;
				return verifiedEvidence({ ...existing, payloads: stored })
					? "ALREADY_PERSISTED_IDENTICAL"
					: "CONFLICT_EXISTING_RUN";
			}
			const { id: shadowRunId } = await tx.fileQcShadowRun.create({
				data,
				select: { id: true },
			});
			if (payloads.length) {
				const { count } = await tx.fileQcShadowPayload.createMany({
					data: payloads.map(({ eventsJson, ...fields }) => ({
						...fields,
						organizationId,
						shadowRunId,
						eventsJson: eventsJson ?? undefined,
					})),
				});
				if (count !== payloads.length)
					throw new Error("Incomplete File QC shadow write");
			}
			return "PERSISTED";
		},
		{
			timeout: timeoutMs,
			statementTimeoutMs: timeoutMs,
			lockTimeoutMs: Math.min(2000, timeoutMs),
		},
	);
}

/** Resolve the parent and optional evidence in a single consistent snapshot.
 * Only this diagnostic projection can return shadow data. */
export async function readFileQcShadowRun(
	prisma: AppPrismaClient,
	organizationId: string,
	qcJobId: string,
) {
	if (requireFileQcOrganization(prisma) !== organizationId) return null;
	const snapshot = await prisma.$transaction(
		async (tx) => {
			const job = await tx.fileQcJob.findUnique({
				where: { id: qcJobId, organizationId },
				select: parentSelect,
			});
			if (!job || job.organizationId !== organizationId) return null;
			const stored =
				job.mode === "FULL"
					? await tx.fileQcShadowRun.findUnique({
							where: { organizationId, qcJobId },
							include: {
								payloads: {
									where: { organizationId },
									take: MAX_SHADOW_PAYLOADS + 1,
									select: {
										detector: true,
										streamIndex: true,
										eventCount: true,
										rawBytes: true,
										storedBytes: true,
										eventsJson: true,
										eventsGzip: true,
									},
								},
							},
						})
					: null;
			return { job, stored };
		},
		{ isolationLevel: "RepeatableRead" },
	);
	if (!snapshot) return null;
	const { job, stored } = snapshot;
	if (!stored)
		return {
			qcJobId: job.id,
			persisted: false,
			...(job.mode === "FAST_STRUCTURAL"
				? { status: "NOT_APPLICABLE", reason: "FAST_STRUCTURAL" }
				: { status: "NOT_PERSISTED" }),
		};
	const invalid = {
		qcJobId: job.id,
		persisted: true,
		status: "INVALID_OR_INCOMPLETE",
		reason: "EVIDENCE_MISMATCH",
	};
	try {
		if (!matchesParent(job, stored)) return invalid;
		const verified = verifiedEvidence(stored);
		if (!verified) return invalid;
		const { run, payloads } = verified;
		return {
			qcJobId: job.id,
			persisted: true,
			status: run.overallStatus,
			shadowSchemaVer: run.shadowSchemaVer,
			detectorVersions: run.detectorVersions,
			receipts: run.receiptsJson,
			reconciliation: run.reconciliationJson,
			byteStats: run.byteStatsJson,
			payloads: payloads.map(serializedPayload),
		};
	} catch {
		return invalid;
	}
}
