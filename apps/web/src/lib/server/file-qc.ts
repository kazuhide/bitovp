import "server-only";

import {
	fileQcTargetIdentitySchema,
	publicStorageDiagnostic,
	redactSecrets,
} from "@bitovp/core";
import {
	FILE_QC_PUBLICATION_TRIGGER_PREFIX,
	type FileQcPublicationPhase,
	isFileQcInspectionToolVersion,
	type Prisma,
	parseFileQcFastStructuralAcquisition,
	parseFileQcSourceIdentity,
	type UserRole,
} from "@bitovp/db";
import { z } from "zod";
import type {
	FileQcDetail,
	FileQcFindingItem,
	FileQcListItem,
} from "@/app/qc/files/file-qc-shared";
import { roleAtLeast } from "@/lib/auth/roles";
import type { AuthenticatedContext } from "@/lib/auth/tenancy";
import { getServerContext } from "./context";
import { requireQcVmafEnabled } from "./feature-flags";
import { jsonError } from "./http";

function canReadFileQcPublicationStorage(tenant?: AuthenticatedContext) {
	return (
		tenant !== undefined &&
		roleAtLeast(tenant.role, "OPERATOR") &&
		!tenant.isImpersonating
	);
}

export function publicFileQcEncodingError(
	error: string | null,
	phase: FileQcPublicationPhase | null,
	tenant?: AuthenticatedContext,
) {
	return phase && !canReadFileQcPublicationStorage(tenant)
		? null
		: publicStorageDiagnostic(error);
}

export async function authorizeFileQcRequest(
	req: Request,
	role: UserRole = "VIEWER",
) {
	const ctx = await getServerContext(req.headers);
	const tenant = ctx.tenant;
	if (
		!tenant ||
		!roleAtLeast(tenant.role, role) ||
		(role !== "VIEWER" && tenant.isImpersonating)
	)
		return {
			ok: false,
			response: jsonError(403, "Insufficient role"),
		} as const;
	const disabled = await requireQcVmafEnabled(ctx.prisma);
	if (disabled) return { ok: false, response: disabled } as const;
	return {
		ok: true,
		ctx,
		tenant,
		canReadPublicationStorage: canReadFileQcPublicationStorage(tenant),
	} as const;
}

export const fileQcMetadataText = z
	.string()
	.refine(
		(text) => !text.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(text),
		"Expected valid stored text",
	);

export const FILE_QC_LIST_SELECT = {
	id: true,
	direction: true,
	mode: true,
	acquisition: true,
	status: true,
	verdict: true,
	bucket: true,
	objectKey: true,
	progressPct: true,
	encodingJobId: true,
	triggerKey: true,
	referenceQcJobId: true,
	createdAt: true,
	finishedAt: true,
	cancelRequestedAt: true,
} satisfies Prisma.FileQcJobSelect;

export const FILE_QC_DETAIL_SELECT = {
	...FILE_QC_LIST_SELECT,
	profileSnapshot: true,
	provenance: true,
	sourceIdentity: true,
	structuralProbe: true,
	signalSummary: true,
	recommendedActions: true,
	findingCounts: true,
	error: true,
	targetBytes: true,
} satisfies Prisma.FileQcJobSelect;

export const FILE_QC_FINDING_SELECT = {
	id: true,
	ruleId: true,
	category: true,
	severity: true,
	ignoredByRegion: true,
	streamIndex: true,
	startSec: true,
	endSec: true,
	durationSec: true,
	startFrame: true,
	endFrame: true,
	timecodeStart: true,
	timecodeEnd: true,
	message: true,
	measured: true,
	expected: true,
	evidenceThumbnailKey: true,
	reviewStatus: true,
	confirmedIntentional: true,
	reviewNote: true,
	reviewedAt: true,
} satisfies Prisma.FileQcFindingSelect;

type ListRow = Prisma.FileQcJobGetPayload<{
	select: typeof FILE_QC_LIST_SELECT;
}>;
type DetailRow = Prisma.FileQcJobGetPayload<{
	select: typeof FILE_QC_DETAIL_SELECT;
}>;
type FindingRow = Prisma.FileQcFindingGetPayload<{
	select: typeof FILE_QC_FINDING_SELECT;
}>;

export function publicationStorageWithheld(
	row: Pick<ListRow, "triggerKey">,
	canReadPublicationStorage: boolean,
) {
	// Manual requests have their own trigger prefix. This marker survives
	// unlinking the report from its encoding job.
	return (
		!canReadPublicationStorage &&
		row.triggerKey?.startsWith(FILE_QC_PUBLICATION_TRIGGER_PREFIX) === true
	);
}

export function publicFileQcListItem(
	row: ListRow,
	canReadPublicationStorage: boolean,
): FileQcListItem {
	const fast = row.mode === "FAST_STRUCTURAL";
	const withheld = publicationStorageWithheld(row, canReadPublicationStorage);
	return {
		id: row.id,
		direction: row.direction,
		status: row.status,
		verdict: fast ? null : row.verdict,
		bucket: withheld ? null : row.bucket,
		objectKey: withheld ? null : row.objectKey,
		progressPct: row.progressPct,
		encodingJobId: row.encodingJobId,
		referenceQcJobId: withheld ? null : row.referenceQcJobId,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null,
		cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
		...(fast
			? {
					mode: "FAST_STRUCTURAL" as const,
					acquisition:
						row.status === "FINISHED"
							? parseFileQcFastStructuralAcquisition(row.acquisition)
							: null,
				}
			: {}),
	};
}

function withholdFileQcIntakeReference(measured: Prisma.JsonValue) {
	if (!measured || typeof measured !== "object" || Array.isArray(measured))
		return measured;
	const comparison = measured.referenceComparison;
	if (
		!comparison ||
		typeof comparison !== "object" ||
		Array.isArray(comparison) ||
		!("matchedIntakeReportId" in comparison)
	)
		return measured;
	return {
		...measured,
		referenceComparison: { ...comparison, matchedIntakeReportId: null },
	};
}

export function publicFileQcFinding(
	row: FindingRow,
	withholdIntakeReference = false,
): FileQcFindingItem {
	return {
		id: row.id,
		ruleId: row.ruleId,
		category: row.category,
		severity: row.severity,
		ignoredByRegion: row.ignoredByRegion,
		streamIndex: row.streamIndex,
		startSec: row.startSec,
		endSec: row.endSec,
		durationSec: row.durationSec,
		startFrame: row.startFrame,
		endFrame: row.endFrame,
		timecodeStart: row.timecodeStart,
		timecodeEnd: row.timecodeEnd,
		message: redactSecrets(row.message),
		measured: redactSecrets(
			withholdIntakeReference
				? withholdFileQcIntakeReference(row.measured)
				: row.measured,
		),
		expected: redactSecrets(row.expected),
		hasEvidenceThumbnail: row.evidenceThumbnailKey !== null,
		reviewStatus: row.reviewStatus,
		...(row.confirmedIntentional ? { confirmedIntentional: true } : {}),
		reviewNote: redactSecrets(row.reviewNote),
		reviewedAt: row.reviewedAt?.toISOString() ?? null,
	};
}

const provenanceSchema = z.object({
	target: fileQcTargetIdentitySchema,
	runtime: z.object({
		ffmpegVersion: z.string().nullable().optional(),
		ffprobeVersion: z.string().nullable().optional(),
		mediaInfoVersion: z.string().nullable().optional(),
	}),
});

const inspectionProvenanceSchema = z.object({
	mode: z.literal("FAST_STRUCTURAL"),
	source: z.object({
		orgId: z.uuid(),
		credentialId: z.uuid(),
		namespaceId: fileQcMetadataText,
		bucket: fileQcMetadataText,
		key: fileQcMetadataText,
		identity: z.unknown().transform((value, context) => {
			try {
				return parseFileQcSourceIdentity(value);
			} catch {
				context.addIssue({
					code: "custom",
					message: "Invalid structural source identity",
				});
				return z.NEVER;
			}
		}),
	}),
	runtime: z.object({
		ffprobeVersion: z.string().refine(isFileQcInspectionToolVersion),
		mediaInfoVersion: z.string().refine(isFileQcInspectionToolVersion),
	}),
});

export function publicFileQcDetail(
	row: DetailRow,
	findings: FindingRow[],
	canReadPublicationStorage: boolean,
): FileQcDetail {
	const fast = row.mode === "FAST_STRUCTURAL";
	const withheld = publicationStorageWithheld(row, canReadPublicationStorage);
	const provenance = (
		fast ? inspectionProvenanceSchema : provenanceSchema
	).safeParse(row.provenance).data;
	let safeProvenance: FileQcDetail["provenance"] = provenance ?? null;
	if (withheld && provenance) {
		safeProvenance = {
			runtime: provenance.runtime,
			...("target" in provenance
				? {
						target: {
							sha256: provenance.target.sha256,
							profileDigest: provenance.target.profileDigest,
							algorithmVersion: provenance.target.algorithmVersion,
						},
					}
				: { mode: provenance.mode }),
		};
	}
	let sourceIdentity: FileQcDetail["sourceIdentity"] = null;
	if (!withheld && row.sourceIdentity) {
		try {
			sourceIdentity = parseFileQcSourceIdentity(row.sourceIdentity);
		} catch {
			// A historical malformed value is not version evidence.
		}
	}
	return {
		...publicFileQcListItem(row, canReadPublicationStorage),
		...(!fast &&
		!withheld &&
		row.status === "FINISHED" &&
		row.direction === "OUTPUT" &&
		row.triggerKey?.startsWith("remediation-validation:")
			? { fullRemediationScan: true as const }
			: {}),
		profileSnapshot: fast ? null : redactSecrets(row.profileSnapshot),
		provenance: safeProvenance,
		sourceIdentity,
		structuralProbe: redactSecrets(row.structuralProbe),
		signalSummary: fast ? null : redactSecrets(row.signalSummary),
		recommendedActions: fast ? null : redactSecrets(row.recommendedActions),
		findingCounts: fast ? null : redactSecrets(row.findingCounts),
		error:
			row.error === null
				? null
				: /^FILE_QC_[A-Z_]+$/u.test(row.error)
					? row.error
					: "FILE_QC_FAILED",
		targetBytes: fast ? null : (row.targetBytes?.toString() ?? null),
		findings: fast
			? []
			: findings.map((finding) => publicFileQcFinding(finding, withheld)),
	};
}
