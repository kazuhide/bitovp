import { z } from "zod";
import {
	type FileQcInterval,
	isPositiveFileQcInterval,
	unionFileQcIntervals,
} from "./ignore-regions";
import {
	type StandardFileQcProfile,
	standardFileQcStageChecks,
} from "./profiles";
import { type FileQcDirection, fileQcNonblankTextSchema } from "./types";
import {
	type FileQcFinding,
	type FileQcTargetIdentity,
	fileQcTargetIdentitySchema,
	matchesFileQcTargetIdentity,
} from "./verdict";

type Severity = FileQcFinding["severity"];
type EligibleRule = "VIDEO_BLACK_FRAME" | "AUDIO_SILENCE";

const observedAudioClockSchema = z
	.strictObject({
		firstPts: z.int(),
		endPts: z.int(),
		sampleRate: z.int().min(1).max(768_000),
	})
	.refine(({ firstPts, endPts }) => firstPts < endPts);

export type FileQcReferenceAudioObservation = {
	stream: number;
	isDolbyE: boolean;
	clock: unknown;
};

export function matchesFileQcReferenceAudioClock(
	intake: FileQcReferenceAudioObservation,
	output: FileQcReferenceAudioObservation,
): boolean {
	if (
		!Number.isSafeInteger(intake.stream) ||
		intake.stream < 0 ||
		intake.stream !== output.stream ||
		intake.isDolbyE !== false ||
		output.isDolbyE !== false
	)
		return false;
	const expected = observedAudioClockSchema.safeParse(intake.clock).data;
	const measured = observedAudioClockSchema.safeParse(output.clock).data;
	return (
		expected !== undefined &&
		measured !== undefined &&
		expected.firstPts === measured.firstPts &&
		expected.endPts === measured.endPts &&
		expected.sampleRate === measured.sampleRate
	);
}

export const fileQcReferenceSnapshotSchema = z.object({
	formatVersion: z.literal(1),
	reportId: z.uuid(),
	target: fileQcTargetIdentitySchema,
	byteCount: z.number().int().positive(),
	measurementSha256: fileQcTargetIdentitySchema.shape.sha256,
	findings: z
		.array(
			z.object({
				findingId: z.uuid(),
				ruleId: z.enum(["VIDEO_BLACK_FRAME", "AUDIO_SILENCE"]),
				streamIndex: z.number().int().nonnegative(),
				interval: z
					.object({
						startMs: z.number().int().nonnegative(),
						endMs: z.number().int().nonnegative(),
					})
					.refine(isPositiveFileQcInterval),
				reviewedAt: z.iso.datetime(),
			}),
		)
		.max(4_000),
});

/** The report's retained video rule ID predates the reference comparison contract. */
export function fileQcReferenceRule(
	ruleId: string,
	category: string,
): EligibleRule | null {
	if (ruleId === "VIDEO_BLACK" && category === "VIDEO_DEFECT")
		return "VIDEO_BLACK_FRAME";
	if (ruleId === "AUDIO_SILENCE" && category === "AUDIO_DEFECT")
		return "AUDIO_SILENCE";
	return null;
}

export function fileQcReviewedInterval(
	startSec: number | null,
	endSec: number | null,
) {
	if (startSec === null || endSec === null) return null;
	const startMs = Math.round(startSec * 1_000);
	const endMs = Math.round(endSec * 1_000);
	if (startMs / 1_000 !== startSec || endMs / 1_000 !== endSec) return null;
	const interval = { startMs, endMs };
	return isPositiveFileQcInterval(interval) ? interval : null;
}

export type FileQcReferenceBinding = {
	reportId: string;
	target: FileQcTargetIdentity;
};

export type FileQcReferenceReport = FileQcReferenceBinding & {
	status: string;
	direction: FileQcDirection;
	findings: readonly {
		ruleId: string;
		streamId: string;
		interval: FileQcInterval;
		/** A trusted operator decision that this particular intake event is intentional. */
		confirmedIntentional: boolean;
	}[];
};

export type FileQcReferenceContext = {
	profile: StandardFileQcProfile;
	outputReportId: string;
	outputOrgId: string;
	/** The adapter has independently verified the transformation to intake time. */
	timelineAligned: boolean;
	expectedIntake: FileQcReferenceBinding | null;
	intake: FileQcReferenceReport | null;
};

export type FileQcOutputFinding = {
	ruleId: string;
	severity: Severity;
	/** The original observation expressed on the independently aligned intake timeline. */
	interval: FileQcInterval | null;
	referenceStreamId: string | null;
};

export type FileQcReferenceStatus =
	| "NOT_APPLICABLE"
	| "MISSING_REFERENCE"
	| "UNVERIFIED_REFERENCE"
	| "UNALIGNED"
	| "UNCOVERED"
	| "MATCHED";

export type FileQcReferenceDecision = {
	originalSeverity: Severity;
	effectiveSeverity: Severity;
	matchedIntakeReportId: string | null;
	status: FileQcReferenceStatus;
};

function isEligibleRule(rule: string): rule is EligibleRule {
	return rule === "VIDEO_BLACK_FRAME" || rule === "AUDIO_SILENCE";
}

function referenceKey(rule: EligibleRule, stream: string): string {
	return `${rule}:${stream}`;
}

type VerifiedReference = { status: "VERIFIED"; report: FileQcReferenceReport };
type ReferenceRead =
	| VerifiedReference
	| {
			status:
				| "NOT_APPLICABLE"
				| "UNALIGNED"
				| "MISSING_REFERENCE"
				| "UNVERIFIED_REFERENCE";
	  };

function verifyReference(context: FileQcReferenceContext): ReferenceRead {
	if (
		!standardFileQcStageChecks(context.profile, "OUTPUT")
			.compareKnownIntakeFindings
	) {
		return { status: "NOT_APPLICABLE" };
	}
	const { expectedIntake, intake } = context;
	if (!expectedIntake || !intake) return { status: "MISSING_REFERENCE" };
	if (context.timelineAligned !== true) return { status: "UNALIGNED" };

	const expected = fileQcTargetIdentitySchema.safeParse(expectedIntake.target);
	const observed = fileQcTargetIdentitySchema.safeParse(intake.target);
	if (
		intake.status !== "FINISHED" ||
		intake.direction !== "INTAKE" ||
		!fileQcNonblankTextSchema.safeParse(context.outputReportId).success ||
		!fileQcNonblankTextSchema.safeParse(intake.reportId).success ||
		intake.reportId === context.outputReportId ||
		intake.reportId !== expectedIntake.reportId ||
		!expected.success ||
		!observed.success ||
		expected.data.orgId !== context.outputOrgId ||
		!matchesFileQcTargetIdentity(expected.data, observed.data)
	) {
		return { status: "UNVERIFIED_REFERENCE" };
	}

	return { status: "VERIFIED", report: intake };
}

function indexReferenceCoverage(
	findings: FileQcReferenceReport["findings"],
): Map<string, FileQcInterval[]> {
	const byRuleAndStream = new Map<string, FileQcInterval[]>();
	for (const finding of findings) {
		if (
			finding.confirmedIntentional !== true ||
			!isEligibleRule(finding.ruleId) ||
			!fileQcNonblankTextSchema.safeParse(finding.streamId).success ||
			!isPositiveFileQcInterval(finding.interval)
		) {
			continue;
		}
		const key = referenceKey(finding.ruleId, finding.streamId);
		const ranges = byRuleAndStream.get(key);
		if (ranges) ranges.push(finding.interval);
		else byRuleAndStream.set(key, [finding.interval]);
	}
	for (const [key, ranges] of byRuleAndStream) {
		byRuleAndStream.set(key, unionFileQcIntervals(ranges));
	}
	return byRuleAndStream;
}

function coversWholeObservation(
	ranges: readonly FileQcInterval[],
	target: FileQcInterval,
): boolean {
	// The canonical union has no touching pieces, so complete coverage fits
	// in one piece. Find the last piece starting at or before the finding.
	let lower = 0;
	let upper = ranges.length;
	while (lower < upper) {
		const middle = lower + Math.floor((upper - lower) / 2);
		const range = ranges[middle];
		if (range && range.startMs <= target.startMs) lower = middle + 1;
		else upper = middle;
	}
	const piece = ranges[lower - 1];
	return piece !== undefined && target.endMs <= piece.endMs;
}

/** Qualify and index a reference once for all findings on the output report. */
export function createFileQcReferenceEvaluator(
	context: FileQcReferenceContext,
) {
	const reference = verifyReference(context);
	const coverage =
		reference.status === "VERIFIED"
			? indexReferenceCoverage(reference.report.findings)
			: null;
	const reportId =
		reference.status === "VERIFIED" ? reference.report.reportId : null;

	return (output: FileQcOutputFinding): FileQcReferenceDecision => {
		const originalSeverity = output.severity;
		const retained = {
			originalSeverity,
			effectiveSeverity: originalSeverity,
			matchedIntakeReportId: null,
		};

		if (
			!isEligibleRule(output.ruleId) ||
			(originalSeverity !== "WARN" && originalSeverity !== "ERROR")
		) {
			return { ...retained, status: "NOT_APPLICABLE" };
		}
		if (reference.status !== "VERIFIED") {
			return { ...retained, status: reference.status };
		}
		const { interval, referenceStreamId } = output;
		if (
			!interval ||
			!isPositiveFileQcInterval(interval) ||
			referenceStreamId === null ||
			!fileQcNonblankTextSchema.safeParse(referenceStreamId).success
		) {
			return { ...retained, status: "UNALIGNED" };
		}
		const ranges = coverage?.get(
			referenceKey(output.ruleId, referenceStreamId),
		);
		if (!ranges || !coversWholeObservation(ranges, interval)) {
			return { ...retained, status: "UNCOVERED" };
		}
		return {
			originalSeverity,
			effectiveSeverity: "INFO",
			matchedIntakeReportId: reportId,
			status: "MATCHED",
		};
	};
}
