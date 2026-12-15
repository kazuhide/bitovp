import {
	type ArtifactConstraint,
	FILE_QC_ALGORITHM_VERSION,
	type FileQcReportGate,
	type FileQcTargetIdentity,
	fileQcReferenceRule,
	fileQcReviewedInterval,
	fileQcStageGateDecision,
	fileQcTargetIdentitySchema,
	fileQcVideoTimelineSchema,
	fileQcWarningAccepted,
	matchesFileQcTargetIdentity,
	standardFileQcStageChecks,
	verificationRequestSha256,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import {
	type FileQcSourceIdentity,
	isFileQcText,
	isRecord,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
} from "./file-qc-admission";

export const FILE_QC_GATE_SELECT = {
	organizationId: true,
	credentialId: true,
	namespaceId: true,
	bucket: true,
	objectKey: true,
	status: true,
	mode: true,
	direction: true,
	verdict: true,
	finishedAt: true,
	createdAt: true,
	cancelRequestedAt: true,
	provenance: true,
	sourceIdentity: true,
	profileSnapshot: true,
	structuralProbe: true,
	signalSummary: true,
	targetSha256: true,
	targetBytes: true,
	findingCounts: true,
} satisfies Prisma.FileQcJobSelect;

export const FILE_QC_GATE_FINDING_SELECT = {
	ruleId: true,
	category: true,
	confirmedIntentional: true,
	startSec: true,
	endSec: true,
	streamIndex: true,
	severity: true,
	ignoredByRegion: true,
	reviewStatus: true,
	reviewedBy: true,
	reviewNote: true,
	reviewedAt: true,
} satisfies Prisma.FileQcFindingSelect;

type Report = Prisma.FileQcJobGetPayload<{
	select: typeof FILE_QC_GATE_SELECT;
}>;
type SelectedFinding = Prisma.FileQcFindingGetPayload<{
	select: typeof FILE_QC_GATE_FINDING_SELECT;
}>;
type SceneField =
	| "ruleId"
	| "category"
	| "confirmedIntentional"
	| "startSec"
	| "endSec"
	| "streamIndex";
type Finding = Omit<SelectedFinding, SceneField> &
	Partial<Pick<SelectedFinding, SceneField>>;

export function verifiedFileQcTarget(
	report: Report,
	identity: FileQcSourceIdentity,
) {
	const target = fileQcTargetIdentitySchema.safeParse(
		isRecord(report.provenance) ? report.provenance.target : null,
	);
	if (
		!target.success ||
		report.status !== "FINISHED" ||
		!report.finishedAt ||
		!report.targetSha256 ||
		identity.size <= 0 ||
		report.targetBytes !== BigInt(identity.size)
	)
		return null;
	const profile = parseFileQcProfileSnapshot(report.profileSnapshot);
	const expected: FileQcTargetIdentity = {
		orgId: report.organizationId,
		credentialId: report.credentialId,
		namespaceId: report.namespaceId,
		bucket: report.bucket,
		key: report.objectKey,
		objectVersion: verificationRequestSha256(identity),
		sha256: report.targetSha256,
		profileDigest: profile.profileDigest,
		algorithmVersion: FILE_QC_ALGORITHM_VERSION,
	};
	return matchesFileQcTargetIdentity(expected, target.data)
		? target.data
		: null;
}

function measuredConstraints(
	summary: Record<string, unknown>,
	rules: readonly ArtifactConstraint[],
) {
	const results = summary.artifactConstraintResults ?? [];
	return (
		Array.isArray(results) &&
		results.length === rules.length &&
		rules.every((rule, index) => {
			const result = results[index];
			if (
				!isRecord(result) ||
				result.id !== rule.id ||
				result.path !== rule.path ||
				result.requirement !== rule.requirement ||
				result.severity !== rule.severity
			)
				return false;
			const outcome = result.outcome;
			return (
				outcome === "pass" ||
				(!rule.requireMeasured && outcome === "skippedOptional") ||
				((rule.severity === "WARN" || rule.severity === "INFO") &&
					isRecord(outcome) &&
					isRecord(outcome.fail) &&
					outcome.fail.reason === "mismatch")
			);
		})
	);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function measuredIntervals(value: unknown) {
	return (
		Array.isArray(value) &&
		value.every(
			(interval) =>
				isRecord(interval) &&
				isCount(interval.startMs) &&
				isCount(interval.endMs) &&
				interval.startMs < interval.endMs,
		)
	);
}

function measuredFieldOrder(value: unknown) {
	if (!Array.isArray(value)) return false;
	// FFmpeg can emit zeroed summaries for unused instances alongside the real scan.
	let observed = false;
	for (const instance of value) {
		if (!isRecord(instance) || !isRecord(instance.counts)) return false;
		const counts = instance.counts;
		const fields = ["tff", "bff", "progressive", "undetermined"];
		if (
			![...fields, "repeatNeither", "repeatTop", "repeatBottom"].every((key) =>
				isCount(counts[key]),
			)
		)
			return false;
		observed ||= fields.some((key) => counts[key] !== 0);
	}
	return observed;
}

// Only the full graph runs the active-area, black and freeze filters. The
// parser also emits empty interval arrays for unmeasurable presentations.
// A recorded unknown area (e.g. RGB) still proves the filter saw a picture.
function measuredFullPicture(track: Record<string, unknown>) {
	const { activeArea, cropSampleCount } = track;
	if (
		!measuredIntervals(track.black) ||
		!measuredIntervals(track.freeze) ||
		track.openFreezeAtMs !== null ||
		!isCount(cropSampleCount) ||
		!isRecord(activeArea) ||
		activeArea.version !== 1 ||
		!isCount(activeArea.observations) ||
		activeArea.observations === 0 ||
		!isRecord(activeArea.unknown) ||
		typeof activeArea.samplesSha256 !== "string" ||
		!/^[a-f0-9]{64}$/u.test(activeArea.samplesSha256)
	)
		return false;
	const { signal, clock, format } = activeArea.unknown;
	// The parser deduplicates crop samples and drops those beyond the decoded end.
	return (
		isCount(signal) &&
		isCount(clock) &&
		isCount(format) &&
		cropSampleCount + signal + clock + format <= activeArea.observations
	);
}

function completeMeasurement(report: Report) {
	const summary = report.signalSummary;
	const structure = report.structuralProbe;
	const runtime = isRecord(report.provenance) && report.provenance.runtime;
	if (
		!isRecord(summary) ||
		!isRecord(structure) ||
		!isRecord(runtime) ||
		summary.completed !== true ||
		!isRecord(summary.progress) ||
		summary.progress.ended !== true ||
		!isRecord(summary.decodeErrors) ||
		summary.decodeErrors.count !== 0 ||
		!isRecord(summary.processErrors) ||
		summary.processErrors.count !== 0 ||
		!isRecord(summary.truncated) ||
		Object.values(summary.truncated).some((n) => n !== 0) ||
		![
			"stderrLines",
			"progressLines",
			"phaseLines",
			"intervals",
			"intervalEdges",
			"samples",
			"filterInstances",
		].every(
			(key) => isRecord(summary.truncated) && summary.truncated[key] === 0,
		) ||
		runtime.mediaInfoAvailable !== true ||
		!isFileQcText(runtime.ffmpegVersion) ||
		!isFileQcText(runtime.ffprobeVersion)
	)
		return false;

	const profile = parseFileQcProfileSnapshot(report.profileSnapshot);
	const policy = standardFileQcStageChecks(
		profile.rules.standardProfile,
		report.direction,
	);
	if (
		policy.signalScan === "STRUCTURE_ONLY" ||
		policy.perceptualQuality === "REQUIRED" ||
		!measuredConstraints(summary, profile.artifactConstraints)
	)
		return false;

	// A completed scan can still omit tracks that could not be analyzed.
	const clock = fileQcVideoTimelineSchema.safeParse(
		structure.observedVideoTimeline,
	).data;
	const { video, audio } = structure;
	if (
		!clock ||
		!Array.isArray(video) ||
		video.length !== 1 ||
		!isRecord(video[0]) ||
		video[0].attachedPicture !== false ||
		video[0].index !== clock.streamIndex ||
		!Array.isArray(summary.video) ||
		summary.video.length !== 1 ||
		!isRecord(summary.video[0]) ||
		summary.video[0].stream !== clock.streamIndex ||
		!measuredFieldOrder(summary.video[0].idet) ||
		(policy.signalScan === "FULL" && !measuredFullPicture(summary.video[0])) ||
		!Array.isArray(audio) ||
		!Array.isArray(summary.audio) ||
		audio.length !== summary.audio.length
	)
		return false;

	const streams = new Set([clock.streamIndex]);
	const tracks = summary.audio;
	return audio.every((stream, index) => {
		const measured = tracks[index];
		if (
			!isRecord(stream) ||
			typeof stream.index !== "number" ||
			!Number.isSafeInteger(stream.index) ||
			stream.index < 0 ||
			streams.has(stream.index) ||
			stream.skipAudioAnalysis ||
			!isRecord(measured) ||
			!isRecord(measured.track) ||
			measured.track.stream !== stream.index ||
			(policy.signalScan === "FULL" &&
				(!measuredIntervals(measured.silence) ||
					measured.openSilenceAtMs !== null)) ||
			!isRecord(measured.loudness)
		)
			return false;
		streams.add(stream.index);
		const loudness = measured.loudness;
		return (
			Number.isSafeInteger(loudness.integratedCentiLufs) &&
			(Number.isSafeInteger(loudness.truePeakCentiDbTp) ||
				(loudness.truePeakCentiDbTp === null &&
					loudness.truePeakIsNegativeInfinity === true))
		);
	});
}

/** Evaluate all findings, never a partially fetched page. Reviews cannot
 * override measured errors, cancel requests, stale identities or incomplete scans. */
export function fileQcReportGate(
	report: Report,
	findings: readonly Finding[],
): FileQcReportGate {
	const counts = { INFO: 0, WARN: 0, ERROR: 0, FATAL: 0 };
	let openWarning = false;
	let failed =
		Boolean(report.cancelRequestedAt) ||
		report.status === "ERROR" ||
		report.status === "CANCELED" ||
		report.verdict === "FAIL" ||
		report.verdict === "NEEDS_REMEDIATION";
	for (const finding of findings) {
		if (
			(finding.severity === "ERROR" && !finding.ignoredByRegion) ||
			finding.severity === "FATAL"
		)
			failed = true;
		if (finding.ignoredByRegion) continue;
		counts[finding.severity]++;
		if (
			finding.severity === "WARN" &&
			!fileQcWarningAccepted({
				documented: Boolean(
					isFileQcText(finding.reviewedBy) &&
						isFileQcText(finding.reviewNote) &&
						finding.reviewedAt &&
						report.finishedAt &&
						finding.reviewedAt >= report.finishedAt,
				),
				waivedOrFalsePositive:
					finding.reviewStatus === "WAIVED" ||
					finding.reviewStatus === "FALSE_POSITIVE",
				confirmed: finding.reviewStatus === "CONFIRMED",
				intake: report.direction === "INTAKE",
				intentional: finding.confirmedIntentional === true,
				eligibleInterval: Boolean(
					finding.streamIndex != null &&
						Number.isSafeInteger(finding.streamIndex) &&
						finding.streamIndex >= 0 &&
						fileQcReferenceRule(finding.ruleId ?? "", finding.category ?? "") &&
						fileQcReviewedInterval(
							finding.startSec ?? null,
							finding.endSec ?? null,
						),
				),
			})
		)
			openWarning = true;
	}
	const totals = report.findingCounts;
	const evidence = {
		full: report.mode === "FULL",
		failed,
		finished:
			report.status === "FINISHED" &&
			report.finishedAt !== null &&
			report.finishedAt >= report.createdAt,
		versioned: false,
		current: false,
		complete: false,
		openWarning,
	};
	if (evidence.full && evidence.finished && !failed) {
		try {
			const identity = parseFileQcSourceIdentity(report.sourceIdentity);
			evidence.versioned =
				!!identity.generation ||
				(!!identity.versionId && identity.versionId.trim() !== "null");
			const provenance = report.provenance;
			evidence.current =
				isRecord(provenance) &&
				isRecord(provenance.target) &&
				provenance.target.algorithmVersion === FILE_QC_ALGORITHM_VERSION;
			evidence.complete =
				Boolean(verifiedFileQcTarget(report, identity)) &&
				report.verdict === (counts.WARN ? "PASS_WITH_WARNINGS" : "PASS") &&
				isRecord(totals) &&
				Object.entries(counts).every(([key, value]) => totals[key] === value) &&
				completeMeasurement(report);
		} catch {
			// Malformed or legacy evidence must not grant a pass.
		}
	}
	return fileQcStageGateDecision(evidence);
}
