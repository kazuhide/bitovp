import "server-only";

import { fileQcTargetIdentitySchema, redactSecrets } from "@bitovp/core";
import {
	type Prisma,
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
import { getServerContext } from "./context";
import { requireQcVmafEnabled } from "./feature-flags";
import { jsonError } from "./http";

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
	return { ok: true, ctx, tenant } as const;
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
	status: true,
	verdict: true,
	bucket: true,
	objectKey: true,
	progressPct: true,
	encodingJobId: true,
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

export function publicFileQcListItem(row: ListRow): FileQcListItem {
	return {
		id: row.id,
		direction: row.direction,
		status: row.status,
		verdict: row.verdict,
		bucket: row.bucket,
		objectKey: row.objectKey,
		progressPct: row.progressPct,
		encodingJobId: row.encodingJobId,
		referenceQcJobId: row.referenceQcJobId,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null,
		cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
	};
}

export function publicFileQcFinding(row: FindingRow): FileQcFindingItem {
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
		measured: redactSecrets(row.measured),
		expected: redactSecrets(row.expected),
		hasEvidenceThumbnail: row.evidenceThumbnailKey !== null,
		reviewStatus: row.reviewStatus,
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

export function publicFileQcDetail(
	row: DetailRow,
	findings: FindingRow[],
): FileQcDetail {
	const provenance = provenanceSchema.safeParse(row.provenance);
	let sourceIdentity: FileQcDetail["sourceIdentity"] = null;
	if (row.sourceIdentity) {
		try {
			sourceIdentity = parseFileQcSourceIdentity(row.sourceIdentity);
		} catch {
			// A historical malformed value is not version evidence.
		}
	}
	return {
		...publicFileQcListItem(row),
		profileSnapshot: redactSecrets(row.profileSnapshot),
		provenance: provenance.success ? provenance.data : null,
		sourceIdentity,
		structuralProbe: redactSecrets(row.structuralProbe),
		signalSummary: redactSecrets(row.signalSummary),
		recommendedActions: redactSecrets(row.recommendedActions),
		findingCounts: redactSecrets(row.findingCounts),
		error:
			row.error === null
				? null
				: /^FILE_QC_[A-Z_]+$/u.test(row.error)
					? row.error
					: "FILE_QC_FAILED",
		targetBytes: row.targetBytes?.toString() ?? null,
		findings: findings.map(publicFileQcFinding),
	};
}
