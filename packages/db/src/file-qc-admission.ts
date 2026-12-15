import {
	artifactConstraintSchema,
	createFileQcTransferProof,
	fileQcDirectionSchema,
	fileQcReferenceRule,
	fileQcReferenceSnapshotSchema,
	fileQcReviewedInterval,
	fileQcTargetIdentitySchema,
	pinFileQcRangeSource,
	qcProfileRulesSchema,
	standardFileQcStageChecks,
	verificationRequestSha256,
} from "@bitovp/core";
import type {
	FileQcDirection,
	FileQcFinding,
	FileQcMode,
	Prisma,
} from "../generated/client";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	fileQcModes,
	isFastStructuralFileQcKey,
	isFastStructuralFileQcProvider,
} from "./file-qc-acquisition";
import { fileQcDiscoveryClock } from "./file-qc-clock";
import { tenantOrganizationId } from "./tenant-client";

export class FileQcRequestConflict extends Error {
	override name = "FileQcRequestConflict";
}

export class FileQcInvalidRequest extends Error {
	override name = "FileQcInvalidRequest";
}

export function requireFileQcOrganization(prisma: object): string {
	const organizationId = tenantOrganizationId(prisma);
	if (!organizationId)
		throw new Error("File QC requires an organization-scoped database client");
	return organizationId;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isStoredFileQcText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!value.includes("\u0000") &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}

export function isFileQcText(value: unknown): value is string {
	return isStoredFileQcText(value) && value.trim().length > 0;
}

export type FileQcSourceIdentity = {
	size: number;
	etag?: string;
	versionId?: string;
	generation?: string;
};

function fileQcHasImmutableVersion(identity: FileQcSourceIdentity) {
	return Boolean(
		identity.generation ||
			(identity.versionId && identity.versionId !== "null"),
	);
}

/** Version selectors are replayed verbatim by the storage adapter. */
export function parseFileQcSourceIdentity(
	value: unknown,
): FileQcSourceIdentity {
	if (
		!isRecord(value) ||
		Object.keys(value).some(
			(key) => !["size", "etag", "versionId", "generation"].includes(key),
		)
	) {
		throw new FileQcInvalidRequest("Invalid File QC source identity");
	}
	const { size, etag, versionId, generation } = value;
	if (
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		size < 0 ||
		(etag !== undefined && !isFileQcText(etag)) ||
		(versionId !== undefined && !isFileQcText(versionId)) ||
		(generation !== undefined &&
			(typeof generation !== "string" || !/^[1-9][0-9]*$/u.test(generation))) ||
		(!etag && !generation && (!versionId || versionId === "null"))
	) {
		throw new FileQcInvalidRequest("Invalid File QC source identity");
	}
	return { size, etag, versionId, generation };
}

/** Retain only selectors that the verified S3 Range read will enforce. */
export function parseFastStructuralFileQcSourceIdentity(value: unknown) {
	const identity = parseFileQcSourceIdentity(value);
	const pinned =
		identity.generation === undefined && pinFileQcRangeSource(identity);
	if (!pinned)
		throw new FileQcInvalidRequest("Invalid structural inspection evidence");
	return pinned;
}

const artifactConstraintsSchema = artifactConstraintSchema
	.array()
	.max(200)
	.refine(
		(constraints) =>
			new Set(constraints.map(({ id }) => id)).size === constraints.length,
		"Artifact constraint IDs must be unique",
	);

export function parseFileQcProfileSnapshot(value: unknown) {
	if (
		!isRecord(value) ||
		value.formatVersion !== 1 ||
		Object.keys(value).some(
			(key) =>
				![
					"formatVersion",
					"rules",
					"artifactConstraints",
					"profileDigest",
				].includes(key),
		)
	) {
		throw new FileQcInvalidRequest("Invalid File QC profile snapshot");
	}
	const rules = qcProfileRulesSchema.safeParse(value.rules);
	const artifactConstraints = artifactConstraintsSchema.safeParse(
		value.artifactConstraints === undefined ? [] : value.artifactConstraints,
	);
	if (!rules.success || !artifactConstraints.success)
		throw new FileQcInvalidRequest("Invalid File QC profile snapshot");
	const snapshot = {
		formatVersion: 1 as const,
		rules: rules.data,
		artifactConstraints: artifactConstraints.data,
	};
	const profileDigest = verificationRequestSha256(snapshot);
	if (
		value.profileDigest !== undefined &&
		value.profileDigest !== profileDigest
	)
		throw new FileQcInvalidRequest("Invalid File QC profile snapshot digest");
	return { ...snapshot, profileDigest };
}

export type FileQcProfileSnapshot = ReturnType<
	typeof parseFileQcProfileSnapshot
>;

export type CreateFileQcJobInput = {
	direction: FileQcDirection;
	mode?: FileQcMode;
	credentialId: string;
	namespaceId: string;
	bucket: string;
	objectKey: string;
	triggerKey?: string | null;
	encodingJobId?: string | null;
	presetId?: string | null;
	presetRevision?: number | null;
	qcProfileId?: string | null;
	qcProfileRevision?: number | null;
	referenceQcJobId?: string | null;
	compareKnownIntakeFindings?: boolean;
	sourceIdentity: FileQcSourceIdentity;
	profileSnapshot: unknown;
};

function isRevision(value: number | null): boolean {
	return (
		value !== null &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= 2_147_483_647
	);
}

/** Prepare immutable job evidence for insertion in the caller's tenant transaction. */
export function prepareFileQcJobData(
	organizationId: string,
	input: CreateFileQcJobInput,
) {
	const {
		credentialId,
		namespaceId,
		bucket,
		objectKey,
		mode = "FULL",
		triggerKey = null,
		encodingJobId = null,
		presetId = null,
		presetRevision = null,
		qcProfileId = null,
		qcProfileRevision = null,
		referenceQcJobId = null,
		compareKnownIntakeFindings = false,
	} = input;
	const direction = fileQcDirectionSchema.safeParse(input.direction);
	if (
		!direction.success ||
		!fileQcModes.includes(mode) ||
		![namespaceId, bucket, objectKey].every(isFileQcText) ||
		(triggerKey !== null &&
			(!isFileQcText(triggerKey) || triggerKey.length > 200)) ||
		(presetId !== null && !isRevision(presetRevision)) ||
		(qcProfileId !== null && !isRevision(qcProfileRevision)) ||
		(qcProfileId === null && qcProfileRevision !== null) ||
		(referenceQcJobId !== null && direction.data !== "OUTPUT")
	) {
		throw new FileQcInvalidRequest("Invalid File QC job request");
	}
	const fast = mode === "FAST_STRUCTURAL";
	if (
		fast &&
		(!isFastStructuralFileQcKey(objectKey) ||
			[
				encodingJobId,
				presetId,
				presetRevision,
				qcProfileId,
				qcProfileRevision,
				referenceQcJobId,
			].some((value) => value !== null))
	)
		throw new FileQcInvalidRequest("Invalid structural inspection request");

	const evidence = {
		direction: direction.data,
		credentialId,
		namespaceId,
		bucket,
		objectKey,
		encodingJobId,
		presetId,
		presetRevision,
		qcProfileId,
		qcProfileRevision,
		referenceQcJobId,
		sourceIdentity: fast
			? parseFastStructuralFileQcSourceIdentity(input.sourceIdentity)
			: parseFileQcSourceIdentity(input.sourceIdentity),
		profileSnapshot: parseFileQcProfileSnapshot(input.profileSnapshot),
	};
	if (
		compareKnownIntakeFindings &&
		(direction.data !== "OUTPUT" ||
			fast ||
			referenceQcJobId === null ||
			!standardFileQcStageChecks(
				evidence.profileSnapshot.rules.standardProfile,
				"OUTPUT",
			).compareKnownIntakeFindings ||
			!fileQcHasImmutableVersion(evidence.sourceIdentity))
	)
		throw new FileQcInvalidRequest(
			"Intentional intake comparison requires a versioned full output with a reference",
		);
	if (fast && evidence.profileSnapshot.artifactConstraints.length)
		throw new FileQcInvalidRequest("Invalid structural inspection evidence");
	const requestHash = verificationRequestSha256(
		fast
			? { ...evidence, mode }
			: compareKnownIntakeFindings
				? { ...evidence, compareKnownIntakeFindings }
				: evidence,
	);
	return { ...evidence, mode, organizationId, triggerKey, requestHash };
}

export const FILE_QC_INTAKE_REFERENCE_SELECT = {
	direction: true,
	mode: true,
	status: true,
	credentialId: true,
	namespaceId: true,
	bucket: true,
	objectKey: true,
	sourceIdentity: true,
	profileSnapshot: true,
	provenance: true,
	targetSha256: true,
	targetBytes: true,
} satisfies Prisma.FileQcJobSelect;

/** The persisted measurements used to compare observations against a finished intake. */
export function fileQcReferenceMeasurementSha256({
	provenance,
	structuralProbe,
	signalSummary,
}: {
	provenance: unknown;
	structuralProbe: unknown;
	signalSummary: unknown;
}) {
	return verificationRequestSha256({
		provenance,
		structuralProbe,
		signalSummary,
	});
}

export function verifiedFileQcIntakeReference(
	report: Prisma.FileQcJobGetPayload<{
		select: typeof FILE_QC_INTAKE_REFERENCE_SELECT;
	}>,
	organizationId: string,
) {
	if (
		report.status !== "FINISHED" ||
		report.direction !== "INTAKE" ||
		report.mode !== "FULL"
	)
		return null;
	const target = fileQcTargetIdentitySchema.safeParse(
		isRecord(report.provenance) ? report.provenance.target : null,
	).data;
	if (!target) return null;
	let identity: FileQcSourceIdentity;
	let profileDigest: string;
	try {
		identity = parseFileQcSourceIdentity(report.sourceIdentity);
		profileDigest = parseFileQcProfileSnapshot(
			report.profileSnapshot,
		).profileDigest;
	} catch {
		return null;
	}
	if (
		!fileQcHasImmutableVersion(identity) ||
		report.targetBytes !== BigInt(identity.size) ||
		identity.size <= 0 ||
		target.orgId !== organizationId ||
		target.credentialId !== report.credentialId ||
		target.namespaceId !== report.namespaceId ||
		target.bucket !== report.bucket ||
		target.key !== report.objectKey ||
		target.objectVersion !== verificationRequestSha256(identity) ||
		target.sha256 !== report.targetSha256 ||
		target.profileDigest !== profileDigest
	)
		return null;
	return { target, byteCount: identity.size };
}

async function retainIntakeReference(
	tx: AppTransactionClient,
	organizationId: string,
	reportId: string,
) {
	const report = await tx.fileQcJob.findUnique({
		where: {
			id: reportId,
			organizationId,
			status: "FINISHED",
			direction: "INTAKE",
			mode: "FULL",
		},
		select: {
			...FILE_QC_INTAKE_REFERENCE_SELECT,
			id: true,
			structuralProbe: true,
			signalSummary: true,
			findings: {
				where: { confirmedIntentional: true },
				orderBy: { id: "asc" },
				take: 4_001,
				select: {
					id: true,
					ruleId: true,
					category: true,
					streamIndex: true,
					startSec: true,
					endSec: true,
					reviewedAt: true,
				},
			},
		},
	});
	const unavailable = () =>
		new FileQcRequestConflict(
			"The finished intake evidence cannot be retained",
		);
	const snapshot = report && buildFileQcIntakeSnapshot(report, organizationId);
	if (!snapshot) throw unavailable();
	return snapshot;
}

/** Canonical evidence retained at admission and rechecked before manual delivery. */
export function buildFileQcIntakeSnapshot(
	report: Prisma.FileQcJobGetPayload<{
		select: typeof FILE_QC_INTAKE_REFERENCE_SELECT;
	}> & {
		id: string;
		structuralProbe: unknown;
		signalSummary: unknown;
		findings: readonly Pick<
			FileQcFinding,
			| "id"
			| "ruleId"
			| "category"
			| "streamIndex"
			| "startSec"
			| "endSec"
			| "reviewedAt"
		>[];
	},
	organizationId: string,
) {
	const reference = verifiedFileQcIntakeReference(report, organizationId);
	if (!reference || report.findings.length > 4000) return null;
	const findings = report.findings.flatMap((finding) => {
		const ruleId = fileQcReferenceRule(finding.ruleId, finding.category);
		const interval = fileQcReviewedInterval(finding.startSec, finding.endSec);
		if (
			!ruleId ||
			!interval ||
			finding.streamIndex === null ||
			!finding.reviewedAt
		)
			return [];
		return [
			{
				findingId: finding.id,
				ruleId,
				interval,
				streamIndex: finding.streamIndex,
				reviewedAt: finding.reviewedAt.toISOString(),
			},
		];
	});
	const snapshot = fileQcReferenceSnapshotSchema.safeParse({
		formatVersion: 1,
		reportId: report.id,
		...reference,
		measurementSha256: fileQcReferenceMeasurementSha256(report),
		findings,
	});
	return snapshot.success && findings.length === report.findings.length
		? snapshot.data
		: null;
}

type MeasuredReference = Parameters<typeof buildFileQcIntakeSnapshot>[0];
/** Recheck the evidence retained at submission before every manual handoff.
 * Both download and package authorization use this exact approval set. */
export function currentFileQcReference(
	input: Omit<MeasuredReference, "findings"> & {
		finishedAt: Date | null;
		findings: readonly (MeasuredReference["findings"][number] &
			Pick<FileQcFinding, "reviewStatus" | "confirmedIntentional">)[];
	},
	output: {
		createdAt: Date;
		referenceSnapshot: unknown;
		referenceQcJobId: string | null;
	},
	organizationId: string,
) {
	if (output.referenceSnapshot === null) return true;
	if (
		!input.finishedAt ||
		input.finishedAt > output.createdAt ||
		input.id !== output.referenceQcJobId
	)
		return false;
	const findings = input.findings
		.filter((f) => f.confirmedIntentional)
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	if (
		findings.some(
			(f) =>
				f.reviewStatus !== "CONFIRMED" ||
				!f.reviewedAt ||
				f.reviewedAt > output.createdAt,
		)
	)
		return false;
	const current = buildFileQcIntakeSnapshot(
		{ ...input, findings },
		organizationId,
	);
	return (
		!!current &&
		verificationRequestSha256(current) ===
			verificationRequestSha256(output.referenceSnapshot)
	);
}

/** Only signal-based transfers depend on the per-event proof introduced
 * with scene signature v2. A matching approval alone cannot supply it. */
export function currentFileQcTransfer(
	input: Parameters<typeof currentFileQcReference>[0],
	output: Parameters<typeof currentFileQcReference>[1] & {
		signalSummary: unknown;
		structuralProbe: unknown;
		findings: readonly Pick<
			FileQcFinding,
			"measured" | "ruleId" | "category" | "streamIndex" | "startSec" | "endSec"
		>[];
	},
	organizationId: string,
) {
	if (!currentFileQcReference(input, output, organizationId)) return false;
	let verify: ReturnType<typeof createFileQcTransferProof> = null;
	let snapshot:
		| ReturnType<typeof fileQcReferenceSnapshotSchema.parse>
		| undefined;
	for (const {
		measured,
		ruleId,
		category,
		streamIndex,
		startSec,
		endSec,
	} of output.findings) {
		const comparison = isRecord(measured) ? measured.referenceComparison : null;
		if (
			!isRecord(comparison) ||
			comparison.basis !== "MEASURED_SIGNALS" ||
			(comparison.status !== "MATCHED" &&
				comparison.status !== "CINEMATIC_MATCH")
		)
			continue;
		if (
			!output.referenceSnapshot ||
			comparison.matchedIntakeReportId !== input.id ||
			streamIndex === null
		)
			return false;
		const freeze = ruleId === "VIDEO_FREEZE" && category === "VIDEO_DEFECT";
		const rule = freeze
			? "VIDEO_BLACK_FRAME"
			: fileQcReferenceRule(ruleId, category);
		const interval = fileQcReviewedInterval(startSec, endSec);
		if (!rule || !interval) return false;
		verify ??= createFileQcTransferProof(input, output);
		const cinematic = comparison.status === "CINEMATIC_MATCH";
		const window = verify?.(
			interval,
			freeze ? "freeze" : rule === "AUDIO_SILENCE" ? "silence" : "black",
			streamIndex,
			cinematic,
		);
		if (!window) return false;
		if (!cinematic) {
			snapshot ??= fileQcReferenceSnapshotSchema.safeParse(
				output.referenceSnapshot,
			).data;
			if (
				!snapshot?.findings.some(
					(f) =>
						f.ruleId === rule &&
						f.streamIndex === streamIndex &&
						f.interval.startMs === window.startMs &&
						f.interval.endMs === window.endMs,
				)
			)
				return false;
		}
	}
	return true;
}

async function persistFileQcJobRequest(
	tx: AppTransactionClient,
	data: ReturnType<typeof prepareFileQcJobData>,
	compareKnownIntakeFindings: boolean,
) {
	const {
		organizationId,
		mode,
		credentialId,
		referenceQcJobId,
		triggerKey,
		requestHash,
		qcProfileId,
		qcProfileRevision,
		direction,
		profileSnapshot,
	} = data;
	const fast = mode === "FAST_STRUCTURAL";

	if (triggerKey !== null) {
		const prior = await tx.fileQcJob.findUnique({
			where: { organizationId_triggerKey: { organizationId, triggerKey } },
		});
		if (prior) {
			if (prior.mode !== mode || prior.requestHash !== requestHash)
				throw new FileQcRequestConflict("File QC trigger already used");
			return { job: prior, replayed: true };
		}
	}
	if (fast) {
		const credential = await tx.credential.findUnique({
			where: { id: credentialId, organizationId },
			select: { provider: true },
		});
		if (!isFastStructuralFileQcProvider(credential?.provider))
			throw new FileQcInvalidRequest(
				"Structural inspection requires an S3 credential",
			);
	}
	if (referenceQcJobId !== null) {
		const reference = await tx.fileQcJob.findUnique({
			where: { id: referenceQcJobId, organizationId },
			select: { mode: true },
		});
		if (reference?.mode === "FAST_STRUCTURAL")
			throw new FileQcInvalidRequest(
				"A structural inspection cannot serve as a File QC reference",
			);
	}
	if (qcProfileId !== null) {
		const [profile] = await tx.$queryRaw<
			{ direction: FileQcDirection; revision: number; rules: unknown }[]
		>`
			SELECT direction, revision, rules FROM "QcProfile"
			WHERE "organizationId" = ${organizationId}::uuid
				AND id = ${qcProfileId}::uuid
			FOR SHARE
		`;
		const rules = qcProfileRulesSchema.safeParse(profile?.rules);
		if (
			!profile ||
			profile.direction !== direction ||
			profile.revision !== qcProfileRevision ||
			!rules.success ||
			verificationRequestSha256(rules.data) !==
				verificationRequestSha256(profileSnapshot.rules)
		) {
			throw new FileQcRequestConflict("Selected QC profile no longer matches");
		}
	}
	const referenceSnapshot =
		compareKnownIntakeFindings && referenceQcJobId
			? await retainIntakeReference(tx, organizationId, referenceQcJobId)
			: undefined;
	const { createdThrough: createdAt } = await fileQcDiscoveryClock(tx);
	const admitted = { ...data, referenceSnapshot, createdAt };
	if (triggerKey === null)
		return {
			job: await tx.fileQcJob.create({ data: admitted }),
			replayed: false,
		};
	const [created] = await tx.fileQcJob.createManyAndReturn({
		data: admitted,
		skipDuplicates: true,
	});
	if (created) return { job: created, replayed: false };

	const prior = await tx.fileQcJob.findUnique({
		where: { organizationId_triggerKey: { organizationId, triggerKey } },
	});
	if (!prior || prior.mode !== mode || prior.requestHash !== requestHash)
		throw new FileQcRequestConflict("File QC trigger already used");
	return { job: prior, replayed: true };
}

/** Use within a tenant transaction that already holds the owning job lock. */
export function createFileQcJobInTransaction(
	tx: AppTransactionClient,
	organizationId: string,
	input: CreateFileQcJobInput,
) {
	return persistFileQcJobRequest(
		tx,
		prepareFileQcJobData(organizationId, input),
		input.compareKnownIntakeFindings === true,
	);
}

/** Posts an immutable request; manual requests without a trigger create separate reports. */
export async function createFileQcJob(
	prisma: AppPrismaClient,
	input: CreateFileQcJobInput,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const data = prepareFileQcJobData(organizationId, input);
	return prisma.$transaction((tx) =>
		persistFileQcJobRequest(
			tx,
			data,
			input.compareKnownIntakeFindings === true,
		),
	);
}
