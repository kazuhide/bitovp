import {
	artifactConstraintSchema,
	fileQcDirectionSchema,
	pinFileQcRangeSource,
	qcProfileRulesSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import type { FileQcDirection, FileQcMode } from "../generated/client";
import type { AppPrismaClient } from "./client";
import {
	fileQcModes,
	isFastStructuralFileQcKey,
	isFastStructuralFileQcProvider,
} from "./file-qc-acquisition";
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
	if (fast && evidence.profileSnapshot.artifactConstraints.length)
		throw new FileQcInvalidRequest("Invalid structural inspection evidence");
	const requestHash = verificationRequestSha256(
		fast ? { ...evidence, mode } : evidence,
	);
	return { ...evidence, mode, organizationId, triggerKey, requestHash };
}

/** Posts an immutable request; manual requests without a trigger create separate reports. */
export async function createFileQcJob(
	prisma: AppPrismaClient,
	input: CreateFileQcJobInput,
) {
	const organizationId = requireFileQcOrganization(prisma);
	const data = prepareFileQcJobData(organizationId, input);
	const {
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

	return prisma.$transaction(async (tx) => {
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
				throw new FileQcRequestConflict(
					"Selected QC profile no longer matches",
				);
			}
		}
		if (triggerKey === null)
			return { job: await tx.fileQcJob.create({ data }), replayed: false };

		const [created] = await tx.fileQcJob.createManyAndReturn({
			data,
			skipDuplicates: true,
		});
		if (created) return { job: created, replayed: false };

		const prior = await tx.fileQcJob.findUnique({
			where: { organizationId_triggerKey: { organizationId, triggerKey } },
		});
		if (!prior || prior.mode !== mode || prior.requestHash !== requestHash)
			throw new FileQcRequestConflict("File QC trigger already used");
		return { job: prior, replayed: true };
	});
}
