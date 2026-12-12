import { describe, expect, it } from "vitest";
import { qcProfileRulesSchema } from "./profiles";
import { mayBeginFileQcPromotion } from "./publication-fence";
import {
	artifactConstraintSchema,
	evaluateArtifactCheck,
	evaluateArtifactConstraint,
	evaluateArtifactDeliverySpec,
} from "./spec-v2";
import { allowsFileQcPublication, computeFileQcVerdict } from "./verdict";

describe("artifact constraints", () => {
	const input = {
		id: "audio-loudness",
		requirement: "Loudness is within range.",
		path: "audio.0.loudness.integratedLufs",
		expect: { gte: -24.1, lte: { num: -239, den: 10 } },
	};

	it("parses profile-grade defaults and compares decimal and rational endpoints exactly", () => {
		const constraint = artifactConstraintSchema.parse(input);
		expect(constraint.severity).toBe("ERROR");
		expect(constraint.requireMeasured).toBe(true);
		expect(
			evaluateArtifactConstraint(constraint, {
				audio: [{ loudness: { integratedLufs: { num: -241, den: 10 } } }],
			}),
		).toBe("pass");
		expect(
			evaluateArtifactConstraint(constraint, {
				audio: [{ loudness: { integratedLufs: -24.100000000000005 } }],
			}),
		).toEqual({ fail: { reason: "mismatch" } });
	});

	it("distinguishes measured null, a missing fact and an optional absence", () => {
		const constraint = artifactConstraintSchema.parse({
			...input,
			path: "video.0.aperture",
			expect: { eq: null },
		});
		expect(
			evaluateArtifactDeliverySpec(true, [{ constraint }]),
			"A required artifact fact must be measured",
		).toBe(false);
		expect(
			evaluateArtifactDeliverySpec(true, [
				{ constraint: { ...constraint, requireMeasured: false } },
			]),
		).toBe(true);
		expect(
			evaluateArtifactConstraint(constraint, { video: [{ aperture: null }] }),
		).toBe("pass");
		expect(evaluateArtifactConstraint(constraint, { video: [{}] })).toBe(
			"unmeasuredFail",
		);
		expect(
			evaluateArtifactConstraint(
				{ ...constraint, requireMeasured: false },
				{
					video: [{}],
				},
			),
		).toBe("skippedOptional");
	});

	it("rejects noncanonical paths and binds checks to own facts", () => {
		const constraint = artifactConstraintSchema.parse({
			...input,
			path: "video.0.codec",
			expect: { eq: "H264" },
		});
		const inherited = Object.create({ codec: "H264" });
		const accessor = Object.defineProperty({}, "codec", {
			get: () => {
				throw new Error("Fact accessors should never be executed");
			},
		});
		expect(evaluateArtifactConstraint(constraint, { video: [inherited] })).toBe(
			"unmeasuredFail",
		);
		expect(evaluateArtifactConstraint(constraint, { video: [accessor] })).toBe(
			"unmeasuredFail",
		);
		for (const path of [
			"video..codec",
			"video.__proto__.codec",
			"video[0].codec",
			"video.constructor.name",
		]) {
			expect(
				artifactConstraintSchema.safeParse({ ...input, path }).success,
			).toBe(false);
		}
	});

	it("rejects invalid bounds, operators and malformed string scalars", () => {
		for (const constraintExpect of [
			{},
			{ eq: undefined },
			{ eq: "\uD800" },
			{ eq: { num: 1, den: 0 } },
			{ gte: Number.POSITIVE_INFINITY },
			{ gte: Number.MAX_SAFE_INTEGER + 1 },
			{ oneOf: [] },
			{ regex: "[" },
			{ regex: "a".repeat(201) },
			{ gte: 1, lower: 1 },
		]) {
			expect(
				artifactConstraintSchema.safeParse({
					...input,
					expect: constraintExpect,
				}).success,
			).toBe(false);
		}
		expect(
			artifactConstraintSchema.safeParse({ ...input, expect: { eq: "🎬" } })
				.success,
		).toBe(true);
	});

	it("rejects null characters in authored text while preserving scalar measurements", () => {
		const containsNul = "H\u0000264";
		for (const authored of [
			{ ...input, requirement: containsNul },
			{ ...input, expect: { eq: containsNul } },
			{ ...input, expect: { notEq: containsNul } },
			{ ...input, expect: { oneOf: [null, containsNul] } },
			{ ...input, expect: { regex: containsNul } },
		]) {
			expect(artifactConstraintSchema.safeParse(authored).success).toBe(false);
		}
		expect(
			artifactConstraintSchema.safeParse({
				...input,
				expect: { oneOf: [null] },
			}).success,
		).toBe(true);
		expect(
			evaluateArtifactCheck({
				actual: containsNul,
				constraint: { requireMeasured: true, expect: { eq: containsNul } },
			}),
		).toBe("pass");
		expect(
			evaluateArtifactCheck({
				actual: containsNul,
				constraint: { requireMeasured: true, expect: { notEq: containsNul } },
			}),
		).toEqual({ fail: { reason: "mismatch" } });
	});

	it("never substitutes a regex match for another fact or pattern", () => {
		const check = {
			actual: "H264",
			constraint: { requireMeasured: true, expect: { regex: "^H264$" } },
		};
		expect(evaluateArtifactCheck(check)).toBe("unmeasuredFail");
		expect(
			evaluateArtifactCheck({
				...check,
				regexEvidence: { pattern: "^H264$", input: "H265", matched: true },
			}),
		).toBe("unmeasuredFail");
		expect(
			evaluateArtifactCheck({
				...check,
				regexEvidence: { pattern: "^H264$", input: "H264", matched: true },
			}),
		).toBe("pass");
	});
});

describe("File QC profile rules", () => {
	const profile = { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" };

	it("supplies an empty region policy and explicit named rule settings", () => {
		const rules = qcProfileRulesSchema.parse({
			...profile,
			rules: [{ id: "AUDIO_SILENCE", thresholds: { minTriggerMs: 1_000 } }],
		});
		expect(rules).toEqual({
			...profile,
			ignoreRegions: { headSec: 0, tailSec: 0, explicitRanges: [] },
			rules: [
				{
					id: "AUDIO_SILENCE",
					enabled: true,
					severity: "ERROR",
					thresholds: { minTriggerMs: 1_000 },
				},
			],
		});
	});

	it("rejects duplicate rules, mismatched versions and invalid exclusion intervals", () => {
		const rules = [{ id: "AUDIO_SILENCE" }, { id: "AUDIO_SILENCE" }];
		expect(qcProfileRulesSchema.safeParse({ ...profile, rules }).success).toBe(
			false,
		);
		expect(
			qcProfileRulesSchema.safeParse({ ...profile, formatVersion: 2 }).success,
		).toBe(false);
		for (const range of [
			{ startSec: 2, endSec: 1, reason: "Reversed" },
			{ startSec: 0, endSec: 0.0001, reason: "Below resolution" },
			{ startSec: 1, endSec: 2, reason: "\u3000\n" },
			{ startSec: 1, endSec: 2, reason: "Reason\u0000text" },
		]) {
			expect(
				qcProfileRulesSchema.safeParse({
					...profile,
					ignoreRegions: { explicitRanges: [range] },
				}).success,
			).toBe(false);
		}
	});
});

const target = {
	orgId: "org",
	credentialId: "credential",
	namespaceId: "store",
	bucket: "bucket",
	key: "file.mov",
	objectVersion: "version",
	sha256: "1".repeat(64),
	profileDigest: "2".repeat(64),
	algorithmVersion: "q1",
};

it("requires an actual terminal output report even when the identity and findings match", () => {
	const report = {
		reportId: "report",
		target,
		direction: "OUTPUT",
		findings: [],
	};
	expect(allowsFileQcPublication("BLOCK_PUBLISH", target, report)).toBe(false);
	expect(
		allowsFileQcPublication("BLOCK_PUBLISH", target, {
			...report,
			status: "ANALYZING",
		}),
	).toBe(false);
	expect(
		allowsFileQcPublication("BLOCK_PUBLISH", target, {
			...report,
			status: "FINISHED",
		}),
	).toBe(true);
});

it("keeps an approved fatal waiver blocking publication and the QC verdict", () => {
	const approval = { actor: "reviewer", reason: "Reviewed the artifact" };
	const fatal = {
		id: "finding",
		ruleId: "DECODE_CORRUPTION",
		severity: "FATAL" as const,
		ignoredByRegion: false,
		review: { WAIVED: { approval } },
	};
	const report = {
		reportId: "report",
		status: "FINISHED",
		direction: "OUTPUT",
		target,
		findings: [fatal],
	};
	const override = { reportId: report.reportId, approval };

	expect(
		allowsFileQcPublication("BLOCK_PUBLISH", target, report, override),
		"An approved fatal waiver must keep publication blocked",
	).toBe(false);
	expect(computeFileQcVerdict([fatal], [], false)).toBe("FAIL");
	expect(
		allowsFileQcPublication("BLOCK_PUBLISH", target, {
			...report,
			findings: [{ ...fatal, severity: "ERROR" }],
		}),
	).toBe(true);
});

it("keeps an accepted cancellation blocking File QC publication", () => {
	const stagedTarget = {
		...target,
		key: "bitovp-file-qc-staging/checked.mp4",
	};
	const intent = {
		encodingJobId: "encoding",
		reportId: "report",
		referenceReportId: "intake",
		expected: stagedTarget,
		byteCount: 128,
		destination: {
			orgId: target.orgId,
			credentialId: "delivery-credential",
			object: {
				namespaceId: target.namespaceId,
				bucket: "delivery",
				key: "verified.mov",
			},
		},
	};
	const ready = {
		phase: "AWAITING_FILE_QC",
		ownsLease: true,
		cancelPending: false,
		resetPending: false,
		intent,
		receipt: {
			encodingJobId: intent.encodingJobId,
			referenceReportId: intent.referenceReportId,
			byteCount: intent.byteCount,
			status: "FINISHED",
			measuredVerdict: "PASS",
			requiredEvidenceComplete: true,
			report: {
				reportId: intent.reportId,
				direction: "OUTPUT",
				target: stagedTarget,
				findings: [],
			},
		},
	};
	expect(mayBeginFileQcPromotion(ready)).toBe(true);
	expect(
		mayBeginFileQcPromotion({ ...ready, cancelPending: true }),
		"An accepted cancellation must keep publication blocked",
	).toBe(false);
	expect(mayBeginFileQcPromotion({ ...ready, ownsLease: false })).toBe(false);
});
