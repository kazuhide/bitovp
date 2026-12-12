import { describe, expect, it } from "vitest";
import {
	classifyFileQcIntervalFinding,
	normalizeFileQcIgnoreRegions,
} from "./ignore-regions";
import { fileQcIgnoreRegionsSchema } from "./profiles";
import {
	createFileQcReferenceEvaluator,
	type FileQcOutputFinding,
	type FileQcReferenceContext,
} from "./reference-diff";
import { computeFileQcVerdict, type FileQcTargetIdentity } from "./verdict";

const SILENCE = "AUDIO_SILENCE";

function interval(startMs: number, endMs: number) {
	return { startMs, endMs };
}

describe("File QC interval exclusions", () => {
	const spec = normalizeFileQcIgnoreRegions(
		fileQcIgnoreRegionsSchema.parse({
			headSec: 1,
			tailSec: 0.5,
			explicitRanges: [
				{
					startSec: 2,
					endSec: 2.75,
					reason: "Break slate",
					ruleIds: [SILENCE],
				},
				{
					startSec: 2.25,
					endSec: 3,
					reason: "Break slate",
					ruleIds: [SILENCE],
				},
				{
					startSec: 3,
					endSec: 4,
					reason: "Test picture",
					ruleIds: ["VIDEO_BLACK_FRAME"],
				},
			],
		}),
	);

	it("keeps the scheduled observation and computes active continuous runs after scoped cuts", () => {
		const target = Object.freeze(interval(500, 4500));
		expect(
			classifyFileQcIntervalFinding({
				target,
				minTriggerMs: 1600,
				durationMs: 5000,
				spec,
				ruleId: SILENCE,
			}),
		).toEqual({
			remainingIntervals: [interval(1000, 2000), interval(3000, 4500)],
			effectiveDurationMs: 1500,
			totalRemainingMs: 2500,
			ignoredByRegion: false,
			triggers: false,
			tailRegionUnavailable: false,
		});
		expect(target).toEqual(interval(500, 4500));
	});

	it("retains a fully covered observation for audit while withholding its trigger", () => {
		expect(
			classifyFileQcIntervalFinding({
				target: interval(2100, 3000),
				minTriggerMs: 0,
				durationMs: 5000,
				spec,
				ruleId: SILENCE,
			}),
		).toMatchObject({
			remainingIntervals: [],
			effectiveDurationMs: 0,
			totalRemainingMs: 0,
			ignoredByRegion: true,
			triggers: false,
		});
	});

	it("leaves a trailing observation active when the media end is unmeasured", () => {
		const input = {
			target: interval(4500, 5000),
			minTriggerMs: 500,
			spec,
			ruleId: SILENCE,
		};
		expect(
			classifyFileQcIntervalFinding({ ...input, durationMs: null }),
		).toMatchObject({
			remainingIntervals: [interval(4500, 5000)],
			effectiveDurationMs: 500,
			ignoredByRegion: false,
			triggers: true,
			tailRegionUnavailable: true,
		});
		expect(
			classifyFileQcIntervalFinding({ ...input, durationMs: 5000 }),
		).toMatchObject({
			remainingIntervals: [],
			effectiveDurationMs: 0,
			ignoredByRegion: true,
			triggers: false,
			tailRegionUnavailable: false,
		});
	});
});

describe("File QC known input comparison", () => {
	const target: FileQcTargetIdentity = {
		orgId: "tenant",
		credentialId: "stored-credential",
		namespaceId: "storage-namespace",
		bucket: "input",
		key: "source.mov",
		objectVersion: "version",
		sha256: "a".repeat(64),
		profileDigest: "b".repeat(64),
		algorithmVersion: "scan-v1",
	};
	const expectedIntake = { reportId: "intake-report", target };
	const known = {
		ruleId: SILENCE,
		streamId: "audio-main",
		interval: interval(100, 200),
		confirmedIntentional: true,
	};
	const context = {
		profile: "STRICT_DUAL_FULL",
		outputReportId: "output-report",
		outputOrgId: "tenant",
		timelineAligned: true,
		expectedIntake,
		intake: {
			...expectedIntake,
			direction: "INTAKE",
			status: "FINISHED",
			findings: [
				{ ...known, interval: interval(200, 300) },
				known,
				{ ...known, interval: interval(300, 400), confirmedIntentional: false },
			],
		},
	} satisfies FileQcReferenceContext;
	const output = {
		ruleId: SILENCE,
		severity: "ERROR",
		interval: interval(100, 300),
		referenceStreamId: "audio-main",
	} satisfies FileQcOutputFinding;

	it("downgrades only coverage by positively confirmed contiguous observations", () => {
		const evaluate = createFileQcReferenceEvaluator(context);
		expect(evaluate(output)).toEqual({
			originalSeverity: "ERROR",
			effectiveSeverity: "INFO",
			matchedIntakeReportId: "intake-report",
			status: "MATCHED",
		});
		for (const edge of [
			interval(99, 300),
			interval(100, 301),
			interval(300, 301),
		]) {
			expect(evaluate({ ...output, interval: edge })).toMatchObject({
				effectiveSeverity: "ERROR",
				matchedIntakeReportId: null,
				status: "UNCOVERED",
			});
		}
		expect(
			evaluate({ ...output, referenceStreamId: "alternate" }),
		).toMatchObject({
			effectiveSeverity: "ERROR",
			status: "UNCOVERED",
		});
	});

	it("withholds known input comparison for missing or unverified alignment", () => {
		const absent = createFileQcReferenceEvaluator({
			...context,
			expectedIntake: null,
			intake: null,
			timelineAligned: false,
		});
		expect(absent(output)).toMatchObject({
			effectiveSeverity: "ERROR",
			status: "MISSING_REFERENCE",
		});
		const unaligned = createFileQcReferenceEvaluator({
			...context,
			timelineAligned: false,
		});
		expect(unaligned(output)).toMatchObject({
			effectiveSeverity: "ERROR",
			status: "UNALIGNED",
		});
		const evaluate = createFileQcReferenceEvaluator(context);
		expect(evaluate({ ...output, referenceStreamId: null })).toMatchObject({
			effectiveSeverity: "ERROR",
			status: "UNALIGNED",
		});
	});

	it("rejects retained evidence for another tenant, a running job or a changed storage identity", () => {
		for (const alternative of [
			{ ...context, outputOrgId: "another-tenant" },
			{ ...context, intake: { ...context.intake, status: "ANALYZING" } },
			{
				...context,
				intake: {
					...context.intake,
					target: { ...target, namespaceId: "another-store" },
				},
			},
			{
				...context,
				intake: {
					...context.intake,
					target: { ...target, objectVersion: "another-version" },
				},
			},
			{ ...context, outputReportId: expectedIntake.reportId },
		]) {
			expect(createFileQcReferenceEvaluator(alternative)(output)).toMatchObject(
				{
					effectiveSeverity: "ERROR",
					matchedIntakeReportId: null,
					status: "UNVERIFIED_REFERENCE",
				},
			);
		}
	});

	it("keeps fatal and unsupported rules active for the verdict", () => {
		const evaluate = createFileQcReferenceEvaluator(context);
		const fatal = evaluate({ ...output, severity: "FATAL" });
		expect(fatal).toMatchObject({
			effectiveSeverity: "FATAL",
			status: "NOT_APPLICABLE",
		});
		expect(
			evaluate({ ...output, ruleId: "DELIVERY_CONSTRAINT_FAILED" }),
		).toMatchObject({
			effectiveSeverity: "ERROR",
			status: "NOT_APPLICABLE",
		});
		expect(
			computeFileQcVerdict(
				[
					{
						id: "finding",
						ruleId: SILENCE,
						severity: fatal.effectiveSeverity,
						ignoredByRegion: false,
						review: "FALSE_POSITIVE",
					},
				],
				[SILENCE],
				true,
			),
		).toBe("FAIL");
	});
});
