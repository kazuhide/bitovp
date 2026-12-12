import { z } from "zod";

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
