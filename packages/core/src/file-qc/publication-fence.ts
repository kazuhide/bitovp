import { z } from "zod";
import { fileQcTimelineOffsetSchema } from "./timeline";
import { fileQcNonblankTextSchema } from "./types";
import {
	allowsFileQcPublication,
	fileQcCompletedReportSchema,
	fileQcTargetIdentitySchema,
	fileQcVerdictSchema,
} from "./verdict";

const publicationPhaseSchema = z.enum([
	"AWAITING_FILE_QC",
	"PROMOTING",
	"PUBLISHED",
	"BLOCKED",
	"CANCELED",
]);
const objectAddressSchema = fileQcTargetIdentitySchema.pick({
	namespaceId: true,
	bucket: true,
	key: true,
});
const storageTargetSchema = fileQcTargetIdentitySchema
	.pick({ orgId: true, credentialId: true })
	.extend({ object: objectAddressSchema });
export const fileQcPublicationIntentSchema = z.strictObject({
	encodingJobId: fileQcNonblankTextSchema,
	reportId: fileQcNonblankTextSchema,
	referenceReportId: fileQcNonblankTextSchema,
	expected: fileQcTargetIdentitySchema,
	byteCount: z.int().positive(),
	destination: storageTargetSchema,
});
export type FileQcPublicationIntent = z.infer<
	typeof fileQcPublicationIntentSchema
>;

export function isPublicationStagingKey(key: string) {
	return key.startsWith("bitovp-file-qc-staging/");
}

export const fileQcPublicationAdmissionSchema = z
	.strictObject({
		staging: storageTargetSchema,
		stagingOwnerAccountId: z.string().regex(/^[0-9]{12}$/u),
		destination: storageTargetSchema,
		destinationOwnerAccountId: z.string().regex(/^[0-9]{12}$/u),
		referenceReportId: z.uuid(),
		referenceTarget: fileQcTargetIdentitySchema,
		outputToReferenceOffsetSeconds: fileQcTimelineOffsetSchema,
		profileSnapshot: z.unknown(),
		presetRevision: z.int().positive().nullable(),
		algorithmVersion: fileQcNonblankTextSchema,
	})
	.refine(
		({ staging, destination, referenceTarget }) =>
			isPublicationStagingKey(staging.object.key) &&
			!isPublicationStagingKey(destination.object.key) &&
			!isPublicationStagingKey(referenceTarget.key),
		"Invalid File QC publication key scope",
	);
export type FileQcPublicationAdmission = z.infer<
	typeof fileQcPublicationAdmissionSchema
>;
const stagedReceiptSchema = z.strictObject({
	encodingJobId: fileQcNonblankTextSchema,
	referenceReportId: fileQcNonblankTextSchema,
	byteCount: z.int().positive(),
	status: z.enum([
		"PENDING",
		"STAGING",
		"PROBING",
		"ANALYZING",
		"EVALUATING",
		"FINISHED",
		"ERROR",
		"CANCELED",
	]),
	measuredVerdict: fileQcVerdictSchema,
	requiredEvidenceComplete: z.boolean(),
	report: fileQcCompletedReportSchema.omit({ status: true }),
});
export const fileQcDeliveredReceiptSchema = z.strictObject({
	ownerJobId: fileQcNonblankTextSchema,
	object: objectAddressSchema,
	objectVersion: fileQcNonblankTextSchema,
	sha256: fileQcTargetIdentitySchema.shape.sha256,
	byteCount: z.int().positive(),
});
export type FileQcDeliveredReceipt = z.infer<
	typeof fileQcDeliveredReceiptSchema
>;
const publicationInputSchema = z.strictObject({
	phase: publicationPhaseSchema,
	ownsLease: z.boolean(),
	intent: fileQcPublicationIntentSchema,
});
const promotionInputSchema = publicationInputSchema.extend({
	cancelPending: z.boolean(),
	resetPending: z.boolean(),
	receipt: stagedReceiptSchema.nullable(),
});
const completePublicationInputSchema = publicationInputSchema.extend({
	receipt: fileQcDeliveredReceiptSchema.nullable(),
});

type Address = z.infer<typeof objectAddressSchema>;
type Intent = FileQcPublicationIntent;

function sameObject(left: Address, right: Address): boolean {
	return (
		left.namespaceId === right.namespaceId &&
		left.bucket === right.bucket &&
		left.key === right.key
	);
}

function validPublicationKeyRoles(intent: Intent): boolean {
	return (
		intent.expected.orgId === intent.destination.orgId &&
		isPublicationStagingKey(intent.expected.key) &&
		!isPublicationStagingKey(intent.destination.object.key)
	);
}

/** Evaluate inside the same transaction that changes the state to PROMOTING. */
export function mayBeginFileQcPromotion(input: unknown): boolean {
	const parsed = promotionInputSchema.safeParse(input);
	if (!parsed.success) return false;
	const { phase, ownsLease, cancelPending, resetPending, intent, receipt } =
		parsed.data;
	return (
		phase === "AWAITING_FILE_QC" &&
		ownsLease &&
		!cancelPending &&
		!resetPending &&
		validPublicationKeyRoles(intent) &&
		receipt !== null &&
		receipt.encodingJobId === intent.encodingJobId &&
		receipt.report.reportId === intent.reportId &&
		receipt.referenceReportId === intent.referenceReportId &&
		receipt.byteCount === intent.byteCount &&
		receipt.requiredEvidenceComplete &&
		(receipt.measuredVerdict === "PASS" ||
			receipt.measuredVerdict === "PASS_WITH_WARNINGS") &&
		!receipt.report.findings.some(({ severity }) => severity === "FATAL") &&
		allowsFileQcPublication("BLOCK_PUBLISH", intent.expected, {
			...receipt.report,
			status: receipt.status,
		})
	);
}

/** The caller verifies the exact destination version's bytes and owner metadata. */
export function mayCompleteFileQcPublication(input: unknown): boolean {
	const parsed = completePublicationInputSchema.safeParse(input);
	if (!parsed.success) return false;
	const { phase, ownsLease, intent, receipt } = parsed.data;
	return (
		phase === "PROMOTING" &&
		ownsLease &&
		validPublicationKeyRoles(intent) &&
		receipt !== null &&
		receipt.objectVersion !== "null" &&
		receipt.ownerJobId === intent.encodingJobId &&
		sameObject(receipt.object, intent.destination.object) &&
		receipt.sha256 === intent.expected.sha256 &&
		receipt.byteCount === intent.byteCount
	);
}

const MAX_CONFLICT_VERSION_BYTES = 1024;

export function isNamedFileQcConflictVersion(value: string | null | undefined) {
	if (typeof value !== "string" || value.length > MAX_CONFLICT_VERSION_BYTES)
		return false;
	const named = value.trim();
	return (
		named !== "" &&
		named !== "null" &&
		new TextEncoder().encode(value).length <= MAX_CONFLICT_VERSION_BYTES
	);
}

/** Compare the prepared evidence after the database has locked the live promotion. */
export function mayRejectFirstFileQcPublicationConflict({
	firstCreateTokenSha256,
	storedFirstCreateTokenSha256,
	intentSha256,
	storedIntentSha256,
	observedVersionId,
}: {
	firstCreateTokenSha256: string;
	storedFirstCreateTokenSha256: string | null | undefined;
	intentSha256: string;
	storedIntentSha256: string;
	observedVersionId: string | null | undefined;
}) {
	return (
		storedFirstCreateTokenSha256 === firstCreateTokenSha256 &&
		storedIntentSha256 === intentSha256 &&
		isNamedFileQcConflictVersion(observedVersionId)
	);
}
