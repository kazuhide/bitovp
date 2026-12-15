import { z } from "zod";
import { artifactNumberSchema } from "./spec-v2";
import {
	type FileQcDirection,
	type FileQcOnFail,
	fileQcRuleIdSchema,
	fileQcSeveritySchema,
	fileQcStoredNonblankTextSchema,
} from "./types";

export const standardFileQcProfileSchema = z.enum([
	"STANDARD_FULL_GUARD",
	"OUTPUT_FOCUSED",
	"STRICT_DUAL_FULL",
	"FULL_SIGNAL_REVIEW",
]);
export type StandardFileQcProfile = z.infer<typeof standardFileQcProfileSchema>;

const exclusionSecondsSchema = z
	.number()
	.nonnegative()
	.refine(
		(seconds) => Number.isSafeInteger(Math.round(seconds * 1_000)),
		"Expected a timestamp that fits in safe integer milliseconds",
	);

const explicitIgnoreRangeSchema = z
	.strictObject({
		startSec: exclusionSecondsSchema,
		endSec: exclusionSecondsSchema,
		reason: fileQcStoredNonblankTextSchema.max(200),
		ruleIds: z.array(fileQcRuleIdSchema).optional(),
	})
	.refine(
		({ startSec, endSec }) =>
			Math.round(startSec * 1_000) < Math.round(endSec * 1_000),
		{
			path: ["endSec"],
			message: "Expected a nonempty interval in milliseconds",
		},
	);

export const fileQcIgnoreRegionsSchema = z.strictObject({
	headSec: z.number().min(0).max(600).default(0),
	tailSec: z.number().min(0).max(600).default(0),
	explicitRanges: z.array(explicitIgnoreRangeSchema).max(50).default([]),
});

const fileQcRuleSettingsSchema = z.strictObject({
	id: fileQcRuleIdSchema,
	enabled: z.boolean().default(true),
	severity: fileQcSeveritySchema.default("ERROR"),
	thresholds: z.record(fileQcRuleIdSchema, artifactNumberSchema).default({}),
});

export const qcProfileRulesSchema = z
	.strictObject({
		formatVersion: z.literal(1),
		standardProfile: standardFileQcProfileSchema,
		ignoreRegions: fileQcIgnoreRegionsSchema.prefault({}),
		rules: z.array(fileQcRuleSettingsSchema).default([]),
	})
	.superRefine(({ rules }, context) => {
		const ids = new Set<string>();
		for (const [index, rule] of rules.entries()) {
			if (ids.has(rule.id)) {
				context.addIssue({
					code: "custom",
					path: ["rules", index, "id"],
					message: "Duplicate rule ID",
				});
			}
			ids.add(rule.id);
		}
	});

export type QcProfileRules = z.infer<typeof qcProfileRulesSchema>;

type ScanPolicies = {
	signalScan: "STRUCTURE_ONLY" | "TARGETED" | "FULL";
	loudness: "OFF" | "IF_AUDIO_CHANGED" | "REQUIRED";
	perceptualQuality: "OFF" | "BY_POLICY" | "REQUIRED";
};

const stagePolicies = {
	STANDARD_FULL_GUARD: {
		INTAKE: {
			signalScan: "FULL",
			loudness: "REQUIRED",
			perceptualQuality: "OFF",
		},
		OUTPUT: {
			signalScan: "TARGETED",
			loudness: "IF_AUDIO_CHANGED",
			perceptualQuality: "BY_POLICY",
		},
	},
	OUTPUT_FOCUSED: {
		INTAKE: {
			signalScan: "STRUCTURE_ONLY",
			loudness: "OFF",
			perceptualQuality: "OFF",
		},
		OUTPUT: {
			signalScan: "TARGETED",
			loudness: "REQUIRED",
			perceptualQuality: "REQUIRED",
		},
	},
	FULL_SIGNAL_REVIEW: {
		INTAKE: {
			signalScan: "FULL",
			loudness: "REQUIRED",
			perceptualQuality: "OFF",
		},
		OUTPUT: {
			signalScan: "FULL",
			loudness: "REQUIRED",
			perceptualQuality: "BY_POLICY",
		},
	},
	STRICT_DUAL_FULL: {
		INTAKE: {
			signalScan: "FULL",
			loudness: "REQUIRED",
			perceptualQuality: "OFF",
		},
		OUTPUT: {
			signalScan: "FULL",
			loudness: "REQUIRED",
			perceptualQuality: "REQUIRED",
		},
	},
} as const satisfies Record<
	StandardFileQcProfile,
	Record<FileQcDirection, ScanPolicies>
>;

export type FileQcStageChecks = ScanPolicies & {
	dualStructuralProbe: boolean;
	deliveryConstraints: boolean;
	compareTimelineToIntake: boolean;
	compareKnownIntakeFindings: boolean;
	requirePrivateOutput: boolean;
	publicationGate: FileQcOnFail | null;
};

export function standardFileQcStageChecks(
	profile: StandardFileQcProfile,
	direction: FileQcDirection,
): FileQcStageChecks {
	const output = direction === "OUTPUT";
	return {
		...stagePolicies[profile][direction],
		dualStructuralProbe: true,
		deliveryConstraints: output,
		compareTimelineToIntake: output,
		compareKnownIntakeFindings:
			output && stagePolicies[profile].OUTPUT.signalScan === "FULL",
		requirePrivateOutput: output,
		publicationGate: output ? "BLOCK_PUBLISH" : null,
	};
}

/** Remediation must verify the frozen output policy without a perceptual scorer. */
export function supportsFileQcRemediationOutputProfile(
	profile: StandardFileQcProfile,
): boolean {
	return (
		standardFileQcStageChecks(profile, "OUTPUT").perceptualQuality !==
		"REQUIRED"
	);
}
