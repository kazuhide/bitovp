import {
	type EncodingPlan,
	INPUT_CAPTURE_MAX_BYTES,
	type IntakeQcLookup,
	type IntakeQcSource,
	intakeQcSource,
	qcProfileRulesSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	fileQcReferenceMeasurementSha256,
	isRecord,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	requireFileQcOrganization,
} from "./file-qc-admission";
import {
	FILE_QC_GATE_FINDING_SELECT,
	FILE_QC_GATE_SELECT,
	fileQcReportGate,
	verifiedFileQcTarget,
} from "./file-qc-gate";

type Passed = Extract<IntakeQcLookup, { status: "PASSED" }> & {
	binding: {
		provider: "AWS_S3" | "GENERIC_S3";
		namespaceId: string;
		storage: {
			credentialId: string;
			bucket: string;
			key: string;
			size: number;
			expect: { etag: string; versionId: string };
		};
		sha256: string;
		profileDigest: string;
		algorithmVersion: string;
		measurements: string;
	};
};
type Result = Passed | Exclude<IntakeQcLookup, { status: "PASSED" }>;

/** Read the newest full intake for this logical object. Never search backwards
 * for a passing report while a new run is pending, failed or awaiting review. */
async function evaluate(
	tx: AppTransactionClient,
	organizationId: string,
	source: IntakeQcSource,
	plan?: EncodingPlan,
): Promise<Result> {
	const { credentialId, bucket, objectKey } = source;
	const row = await tx.fileQcJob.findFirst({
		where: {
			organizationId,
			credentialId,
			bucket,
			objectKey,
			direction: "INTAKE",
			mode: "FULL",
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: {
			id: true,
			...FILE_QC_GATE_SELECT,
			qcProfileId: true,
			qcProfileRevision: true,
			qcProfile: {
				select: {
					id: true,
					organizationId: true,
					direction: true,
					revision: true,
					rules: true,
				},
			},
			findings: { select: FILE_QC_GATE_FINDING_SELECT },
		},
	});
	if (
		!row ||
		row.organizationId !== organizationId ||
		row.direction !== "INTAKE" ||
		row.credentialId !== credentialId ||
		row.bucket !== bucket ||
		row.objectKey !== objectKey
	)
		return { status: "NOT_FOUND" };
	const reportId = row.id;
	const status = fileQcReportGate(row, row.findings);
	if (status !== "PASSED") return { status, reportId };
	const identity = parseFileQcSourceIdentity(row.sourceIdentity);
	const target = verifiedFileQcTarget(row, identity);
	if (!target) return { status: "EVIDENCE_MISSING", reportId };
	if (row.qcProfileId || row.qcProfileRevision !== null) {
		const profile = row.qcProfile;
		const rules = qcProfileRulesSchema.safeParse(profile?.rules);
		if (
			!profile ||
			profile.id !== row.qcProfileId ||
			profile.organizationId !== organizationId ||
			profile.direction !== "INTAKE" ||
			profile.revision !== row.qcProfileRevision ||
			!rules.success ||
			verificationRequestSha256(rules.data) !==
				verificationRequestSha256(
					parseFileQcProfileSnapshot(row.profileSnapshot).rules,
				)
		)
			return { status: "OUTDATED", reportId };
	}
	const { etag, versionId, size, generation } = identity;
	if (!etag || !versionId || versionId.trim() === "null" || generation)
		return { status: "UNVERSIONED", reportId };
	if (size > INPUT_CAPTURE_MAX_BYTES)
		return { status: "UNSUPPORTED", reportId };
	const measurements = fileQcReferenceMeasurementSha256(row);
	const targetDigest = verificationRequestSha256({ target, measurements });
	const selection = { reportId, targetDigest };
	if (plan) {
		if (
			plan.intakeQc?.reportId !== reportId ||
			plan.intakeQc.targetDigest !== targetDigest
		)
			return { status: "CHANGED", reportId };
		const audio = isRecord(row.structuralProbe) && row.structuralProbe.audio;
		if (
			!Array.isArray(audio) ||
			plan.ingest.some(
				(i) =>
					i.selectionMode === "AUDIO_RELATIVE" && i.position >= audio.length,
			)
		)
			return { status: "UNSUPPORTED", reportId };
	}
	return {
		status,
		reportId,
		selection,
		binding: {
			provider: source.kind === "S3" ? "AWS_S3" : "GENERIC_S3",
			namespaceId: row.namespaceId,
			sha256: target.sha256,
			profileDigest: target.profileDigest,
			algorithmVersion: target.algorithmVersion,
			measurements,
			storage: {
				credentialId,
				bucket,
				key: objectKey,
				size,
				expect: { etag, versionId },
			},
		},
	};
}

export async function readIntakeQc(
	prisma: AppPrismaClient,
	source: IntakeQcSource,
	plan?: EncodingPlan,
) {
	const organizationId = requireFileQcOrganization(prisma);
	if (
		plan &&
		verificationRequestSha256(intakeQcSource(plan)) !==
			verificationRequestSha256(source)
	)
		return { status: "UNSUPPORTED" } as const;
	return prisma.$transaction(
		(tx) => evaluate(tx, organizationId, source, plan),
		{ isolationLevel: "RepeatableRead" },
	);
}

export async function assertIntakeQcForSubmission(
	tx: AppTransactionClient,
	organizationId: string,
	plan: EncodingPlan,
) {
	const source = intakeQcSource(plan);
	const reportId = plan.intakeQc?.reportId;
	if (!reportId || !source) return false;
	// Keep the selected evidence and reviews stable until QUEUED is committed.
	await tx.$queryRaw`SELECT id FROM "FileQcJob" WHERE "organizationId" = ${organizationId}::uuid AND id = ${reportId}::uuid FOR SHARE`;
	await tx.$queryRaw`SELECT id FROM "FileQcFinding" WHERE "organizationId" = ${organizationId}::uuid AND "qcJobId" = ${reportId}::uuid ORDER BY id FOR SHARE`;
	return (await evaluate(tx, organizationId, source, plan)).status === "PASSED";
}
