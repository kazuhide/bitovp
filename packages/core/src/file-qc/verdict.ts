import { z } from "zod";
import {
	type FileQcOnFail,
	fileQcDirectionSchema,
	fileQcNonblankTextSchema,
	fileQcSeveritySchema,
	fileQcTextSchema,
} from "./types";

export const fileQcVerdictSchema = z.enum([
	"PASS",
	"PASS_WITH_WARNINGS",
	"NEEDS_REMEDIATION",
	"FAIL",
]);
export type FileQcVerdict = z.infer<typeof fileQcVerdictSchema>;

const fileQcApprovalSchema = z.strictObject({
	actor: fileQcTextSchema,
	reason: fileQcTextSchema,
});

const fileQcReviewSchema = z.union([
	z.enum(["OPEN", "CONFIRMED", "FALSE_POSITIVE"]),
	z.strictObject({
		WAIVED: z.strictObject({ approval: fileQcApprovalSchema }),
	}),
]);

export const fileQcFindingSchema = z.strictObject({
	id: fileQcTextSchema,
	ruleId: fileQcTextSchema,
	severity: fileQcSeveritySchema,
	ignoredByRegion: z.boolean(),
	review: fileQcReviewSchema,
});
export type FileQcFinding = z.infer<typeof fileQcFindingSchema>;

function hasApproval(approval: z.infer<typeof fileQcApprovalSchema>): boolean {
	return approval.actor.trim().length > 0 && approval.reason.trim().length > 0;
}

function isActive(finding: FileQcFinding): boolean {
	if (finding.ignoredByRegion) return false;
	if (finding.severity === "FATAL") return true;
	if (finding.review === "FALSE_POSITIVE") return false;
	return (
		typeof finding.review === "string" ||
		!hasApproval(finding.review.WAIVED.approval)
	);
}

export function computeFileQcVerdict(
	findings: readonly FileQcFinding[],
	remediableRules: readonly string[],
	remediationEnabled: boolean,
): FileQcVerdict {
	const active = findings.filter(isActive);
	if (active.some((finding) => finding.severity === "FATAL")) return "FAIL";

	const errors = active.filter((finding) => finding.severity === "ERROR");
	if (errors.length > 0) {
		const supported = new Set(remediableRules);
		return remediationEnabled &&
			errors.every((error) => supported.has(error.ruleId))
			? "NEEDS_REMEDIATION"
			: "FAIL";
	}
	return active.some((finding) => finding.severity === "WARN")
		? "PASS_WITH_WARNINGS"
		: "PASS";
}

const sha256Schema = z
	.string()
	.length(64)
	.regex(/^[0-9a-f]+$/u);

export const fileQcTargetIdentitySchema = z.strictObject({
	orgId: fileQcNonblankTextSchema,
	credentialId: fileQcNonblankTextSchema,
	namespaceId: fileQcNonblankTextSchema,
	bucket: fileQcNonblankTextSchema,
	key: fileQcNonblankTextSchema,
	objectVersion: fileQcNonblankTextSchema,
	sha256: sha256Schema,
	profileDigest: sha256Schema,
	algorithmVersion: fileQcNonblankTextSchema,
});
export type FileQcTargetIdentity = z.infer<typeof fileQcTargetIdentitySchema>;

export const fileQcCompletedReportSchema = z.strictObject({
	reportId: fileQcNonblankTextSchema,
	status: z.literal("FINISHED"),
	direction: fileQcDirectionSchema,
	target: fileQcTargetIdentitySchema,
	findings: z.array(fileQcFindingSchema),
});

export const fileQcReportOverrideSchema = z.strictObject({
	reportId: fileQcNonblankTextSchema,
	approval: fileQcApprovalSchema,
});

const targetFields = fileQcTargetIdentitySchema.keyof().options;

export function matchesFileQcTargetIdentity(
	expected: FileQcTargetIdentity,
	observed: FileQcTargetIdentity,
): boolean {
	return targetFields.every((field) => expected[field] === observed[field]);
}

/** A blocking gate requires the terminal output report for the exact stored target. */
export function allowsFileQcPublication(
	mode: FileQcOnFail,
	expected: unknown,
	completedReport: unknown,
	reportOverride?: unknown,
): boolean {
	if (mode === "MARK_ONLY") return true;
	if (mode !== "BLOCK_PUBLISH") return false;

	const target = fileQcTargetIdentitySchema.safeParse(expected);
	const report = fileQcCompletedReportSchema.safeParse(completedReport);
	if (
		!target.success ||
		!report.success ||
		report.data.direction !== "OUTPUT"
	) {
		return false;
	}
	if (!matchesFileQcTargetIdentity(target.data, report.data.target))
		return false;

	const active = report.data.findings.filter(isActive);
	if (active.some((finding) => finding.severity === "FATAL")) return false;
	if (!active.some((finding) => finding.severity === "ERROR")) return true;

	const override = fileQcReportOverrideSchema.safeParse(reportOverride);
	return (
		override.success &&
		override.data.reportId === report.data.reportId &&
		hasApproval(override.data.approval)
	);
}
