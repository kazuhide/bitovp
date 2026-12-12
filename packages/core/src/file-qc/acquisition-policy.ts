import { z } from "zod";

export const FILE_QC_RANGE_LIMITS = {
	bytes: 32 * 1024 ** 2,
	requestBytes: 4 * 1024 ** 2,
	requests: 128,
} as const;

const strongEntityTag = /^"[\x21\x23-\x7e\x80-\xff]*"(?![\s\S])/u;

/** A structural read needs a known length and an exact S3 version selector. */
export function pinFileQcRangeSource(identity: {
	size: number;
	etag?: string;
	versionId?: string;
}) {
	const { size } = identity;
	const etag =
		identity.etag !== undefined && strongEntityTag.test(identity.etag)
			? identity.etag
			: undefined;
	const rawVersion = identity.versionId;
	const versionId =
		rawVersion &&
		rawVersion !== "null" &&
		rawVersion.trim() === rawVersion &&
		/^[\u0020-\u007e\u0080-\ud7ff\ue000-\u{10ffff}]+(?![\s\S])/u.test(
			rawVersion,
		)
			? rawVersion
			: undefined;
	if (!Number.isSafeInteger(size) || size <= 0 || (!etag && !versionId))
		return null;
	return { size, etag, versionId };
}

export const fileQcAcquisitionModeSchema = z.enum([
	"AUTO",
	"FAST_STRUCTURAL",
	"SAMPLED_RANGE",
	"LOCAL_FULL_PASS",
	"CLOUD_SAME_REGION",
]);
export const fileQcAcquisitionScopeSchema = z.enum([
	"STRUCTURAL",
	"SAMPLED",
	"FULL",
]);
export const fileQcStoragePlacementSchema = z.enum([
	"LOCAL_OR_SAME_REGION",
	"REMOTE_CLOUD",
	"UNKNOWN",
]);
export const fileQcStructuralStateSchema = z.enum([
	"NOT_CHECKED",
	"ACCEPTED",
	"BLOCKING_FAILURE",
	"INCONCLUSIVE",
]);
export const fileQcAcquisitionPolicySchema = z.strictObject({
	requested: fileQcAcquisitionModeSchema,
	required: fileQcAcquisitionScopeSchema,
	placement: fileQcStoragePlacementSchema,
	structuralState: fileQcStructuralStateSchema,
	rangeQualified: z.boolean(),
	sameRegionWorkerQualified: z.boolean(),
	wholeTransferAllowed: z.boolean(),
});

export const fileQcAcquisitionEvidenceSchema = z.strictObject({
	required: fileQcAcquisitionScopeSchema,
	receipt: z.strictObject({
		scope: fileQcAcquisitionScopeSchema.nullable(),
		completed: z.boolean(),
		matchesSource: z.boolean(),
		mandatoryFactsMeasured: z.boolean(),
	}),
});

export type FileQcAcquisitionPolicy = z.infer<
	typeof fileQcAcquisitionPolicySchema
>;
export type FileQcAcquisitionEvidence = z.infer<
	typeof fileQcAcquisitionEvidenceSchema
>;
export type FileQcAcquisitionDecision =
	| Exclude<z.infer<typeof fileQcAcquisitionModeSchema>, "AUTO">
	| "PROBE_STRUCTURE"
	| "STOP_STRUCTURAL_FAILURE"
	| "NEEDS_MORE_EVIDENCE";

function chooseWholeObject(
	input: FileQcAcquisitionPolicy,
): FileQcAcquisitionDecision {
	if (input.placement === "REMOTE_CLOUD" && input.sameRegionWorkerQualified) {
		return "CLOUD_SAME_REGION";
	}
	return input.wholeTransferAllowed ? "LOCAL_FULL_PASS" : "NEEDS_MORE_EVIDENCE";
}

export function chooseFileQcAcquisition(
	input: FileQcAcquisitionPolicy,
): FileQcAcquisitionDecision {
	if (input.structuralState === "BLOCKING_FAILURE") {
		return "STOP_STRUCTURAL_FAILURE";
	}
	if (input.structuralState === "NOT_CHECKED" && input.rangeQualified) {
		return "PROBE_STRUCTURE";
	}
	const structuralEvidence =
		input.structuralState === "ACCEPTED" && input.rangeQualified;
	switch (input.requested) {
		case "AUTO":
			if (!structuralEvidence || input.required === "FULL") {
				return chooseWholeObject(input);
			}
			return input.required === "STRUCTURAL"
				? "FAST_STRUCTURAL"
				: "SAMPLED_RANGE";
		case "FAST_STRUCTURAL":
			return structuralEvidence && input.required === "STRUCTURAL"
				? "FAST_STRUCTURAL"
				: "NEEDS_MORE_EVIDENCE";
		case "SAMPLED_RANGE":
			return structuralEvidence && input.required !== "FULL"
				? "SAMPLED_RANGE"
				: "NEEDS_MORE_EVIDENCE";
		case "LOCAL_FULL_PASS":
			return input.wholeTransferAllowed
				? "LOCAL_FULL_PASS"
				: "NEEDS_MORE_EVIDENCE";
		case "CLOUD_SAME_REGION":
			return input.sameRegionWorkerQualified
				? "CLOUD_SAME_REGION"
				: "NEEDS_MORE_EVIDENCE";
	}
}

export function mayAcceptFileQcAcquisitionEvidence({
	required,
	receipt,
}: FileQcAcquisitionEvidence): boolean {
	const { scope, completed, matchesSource, mandatoryFactsMeasured } = receipt;
	return (
		completed &&
		matchesSource &&
		mandatoryFactsMeasured &&
		scope !== null &&
		(required === "STRUCTURAL" || scope === "FULL" || scope === required)
	);
}
