import { qcProfileRulesSchema, verificationRequestSha256 } from "@bitovp/core";
import { expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import type { FileQcAnalysis } from "./parser";
import { createObservedFileQcIntakeComparison } from "./reference-comparison";
import { normalizeFileQcStructure } from "./structure";
import type { FileQcVideoTimeline } from "./timeline";

const organizationId = "10000000-0000-4000-8000-000000000001";
const jobId = "10000000-0000-4000-8000-000000000002";
const reportId = "10000000-0000-4000-8000-000000000003";
const findingId = "10000000-0000-4000-8000-000000000004";
const target = {
	orgId: organizationId,
	credentialId: "10000000-0000-4000-8000-000000000005",
	namespaceId: "s3:aws",
	bucket: "fixture-intake",
	key: "clip.mp4",
	objectVersion: "a".repeat(64),
	sha256: "b".repeat(64),
	profileDigest: "c".repeat(64),
	algorithmVersion: "file-qc-v1",
};
const runtime = {
	ffmpegVersion: "fixture-ffmpeg",
	ffprobeVersion: "fixture-ffprobe",
	mediaInfoVersion: "23.04",
	mediaInfoAvailable: true,
};
const intakeBlack = { startMs: 0, endMs: 2_500 };
const outputBlack = { startMs: 500, endMs: 2_000 };
const silence = { startMs: 500, endMs: 3_000 };
const audioClock = { firstPts: 24_000, endPts: 192_000, sampleRate: 48_000 };
const scan: FileQcAnalysis = {
	durationMs: 4_000,
	audio: [
		{
			track: { stream: 1, isDolbyE: false },
			observedEndMs: 4_000,
			observedClock: audioClock,
			silence: [silence],
			openSilenceAtMs: null,
			channels: [],
			overall: null,
			loudness: null,
			loudnessSamples: [],
			phaseSamples: [],
		},
	],
	video: [
		{
			stream: 0,
			idet: [],
			black: [outputBlack],
			freeze: [],
			openFreezeAtMs: null,
			cropSamples: [],
		},
	],
	decodeErrors: { count: 0, evidence: [] },
	processErrors: { count: 0, evidence: [] },
	progress: { outTimeUs: 4_000_000, ended: true, speed: null },
	completed: true,
	truncated: {
		stderrLines: 0,
		progressLines: 0,
		phaseLines: 0,
		intervals: 0,
		intervalEdges: 0,
		samples: 0,
		filterInstances: 0,
	},
};
const timeline: FileQcVideoTimeline = {
	clock: "FILTER_PRESENTATION",
	streamIndex: 0,
	timeBase: { num: 1, den: 25 },
	frameCount: 100,
	firstPts: 0,
	lastPts: 99,
	cadenceTicks: 1,
};
const retainedFindings = {
	formatVersion: 1,
	reportId,
	target,
	byteCount: 1_024,
	findings: [
		{
			findingId,
			ruleId: "VIDEO_BLACK_FRAME",
			streamIndex: 0,
			interval: intakeBlack,
			reviewedAt: "2026-12-12T00:00:00.000Z",
		},
		{
			findingId: target.credentialId,
			ruleId: "AUDIO_SILENCE",
			streamIndex: 1,
			interval: silence,
			reviewedAt: "2026-12-12T00:00:00.000Z",
		},
	],
};
const reference = {
	id: reportId,
	direction: "INTAKE",
	status: "FINISHED",
	mode: "FULL",
	provenance: { target, runtime },
	targetSha256: target.sha256,
	structuralProbe: { observedVideoTimeline: timeline },
	signalSummary: {
		...scan,
		video: [{ ...scan.video[0], black: [intakeBlack] }],
	},
} as const;
const expected = {
	...retainedFindings,
	measurementSha256: verificationRequestSha256({
		provenance: reference.provenance,
		structuralProbe: reference.structuralProbe,
		signalSummary: reference.signalSummary,
	}),
};
const input = {
	profile: "STRICT_DUAL_FULL",
	jobId,
	organizationId,
	expected,
	reference,
	file: { sha256: target.sha256, bytes: expected.byteCount },
	outputAlgorithmVersion: target.algorithmVersion,
	outputTools: runtime,
	outputAnalysis: scan,
	outputTimeline: timeline,
} as const satisfies Parameters<typeof createObservedFileQcIntakeComparison>[0];

it("compares the original measured clock when only intake has a validated rounding proof", () => {
	const outputTimeline = {
		...timeline,
		timeBase: { num: 1, den: 1000 },
		frameCount: 96,
		lastPts: 3958,
		cadenceTicks: null,
	};
	const observedVideoTimeline = {
		...outputTimeline,
		quantizedCadence: {
			version: 1,
			frameRate: { num: 24, den: 1 },
			checkedFrames: 96,
		},
	};
	const structuralProbe = { observedVideoTimeline };
	const measurementSha256 = verificationRequestSha256({
		provenance: reference.provenance,
		signalSummary: reference.signalSummary,
		structuralProbe,
	});
	const same = {
		...input,
		reference: { ...reference, structuralProbe },
		expected: { ...expected, measurementSha256 },
		outputTimeline,
	};
	const result = (
		options: Parameters<typeof createObservedFileQcIntakeComparison>[0],
	) =>
		createObservedFileQcIntakeComparison(options)?.(
			"VIDEO_BLACK",
			"VIDEO_DEFECT",
			0,
			outputBlack,
			"ERROR",
		)?.status;
	expect(result(same)).toBe("MATCHED");
	expect(
		result({ ...same, outputTimeline: { ...outputTimeline, lastPts: 3959 } }),
	).not.toBe("MATCHED");
	expect(result({ ...same, expected })).not.toBe("MATCHED");
	expect(
		result({ ...same, file: { ...same.file, sha256: "f".repeat(64) } }),
	).not.toBe("MATCHED");
});

it("retains matched findings and their original severity in the measured output report", async () => {
	const comparison = createObservedFileQcIntakeComparison(input);
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "4" },
			streams: [
				{ index: 0, codec_type: "video", codec_name: "h264" },
				{ index: 1, codec_type: "audio", codec_name: "pcm_s16le", channels: 1 },
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Audio", Format: "PCM" },
				],
			},
		},
	);
	const report = await evaluateFileQcSignals({
		structure,
		analysis: scan,
		direction: "OUTPUT",
		requiresSignals: true,
		profile: qcProfileRulesSchema.parse({
			formatVersion: 1,
			standardProfile: input.profile,
		}),
		artifactConstraints: [],
		signal: new AbortController().signal,
		compareKnownIntakeFinding: comparison,
	});
	for (const ruleId of ["VIDEO_BLACK", "AUDIO_SILENCE"]) {
		expect(
			report.findings.find((finding) => finding.ruleId === ruleId),
		).toMatchObject({
			severity: "INFO",
			measured: {
				referenceComparison: {
					originalSeverity: "ERROR",
					effectiveSeverity: "INFO",
					matchedIntakeReportId: reportId,
					status: "MATCHED",
				},
			},
		});
	}
	expect(report.findings).toContainEqual(
		expect.objectContaining({
			ruleId: "VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE",
			severity: "ERROR",
		}),
	);
	expect(report.findingCounts.INFO).toBeGreaterThanOrEqual(2);
	expect(report.verdict).toBe("FAIL");
});

it("keeps silence severity when the exact decoded audio clock is absent or differs", () => {
	const track = scan.audio[0];
	if (!track) throw new Error("Missing fixture audio stream");
	for (const observedClock of [
		undefined,
		{ ...audioClock, firstPts: audioClock.firstPts + 1 },
		{ ...audioClock, endPts: audioClock.endPts + 1 },
		{ firstPts: 22_050, endPts: 176_400, sampleRate: 44_100 },
	]) {
		const compare = createObservedFileQcIntakeComparison({
			...input,
			outputAnalysis: { ...scan, audio: [{ ...track, observedClock }] },
		});
		expect(
			compare?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, silence, "ERROR"),
		).toBeNull();
		expect(
			compare?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, outputBlack, "ERROR"),
		).toMatchObject({ status: "MATCHED" });
	}
});

it("withholds comparison when missing or different intake measurements are replaced after admission", () => {
	const track = scan.audio[0];
	if (!track) throw new Error("Missing fixture audio stream");
	const admittedSignalSummary = {
		...reference.signalSummary,
		audio: [{ ...track, observedClock: undefined }],
	};
	const expectedAtAdmission = {
		...expected,
		measurementSha256: verificationRequestSha256({
			provenance: reference.provenance,
			structuralProbe: reference.structuralProbe,
			signalSummary: admittedSignalSummary,
		}),
	};
	const before = createObservedFileQcIntakeComparison({
		...input,
		expected: expectedAtAdmission,
		reference: { ...reference, signalSummary: admittedSignalSummary },
	});
	expect(
		before?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, silence, "ERROR"),
	).toBeNull();
	expect(
		before?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, outputBlack, "ERROR"),
	).toMatchObject({
		status: "MATCHED",
	});
	const after = createObservedFileQcIntakeComparison({
		...input,
		expected: expectedAtAdmission,
	});
	expect(
		after?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, silence, "ERROR")?.status,
	).not.toBe("MATCHED");

	const retainedMeasurements = {
		provenance: reference.provenance,
		structuralProbe: reference.structuralProbe,
		signalSummary: reference.signalSummary,
	};
	for (const original of [
		{ ...retainedMeasurements, signalSummary: null },
		{ ...retainedMeasurements, structuralProbe: {} },
		{
			...retainedMeasurements,
			provenance: {
				target,
				runtime: { ...runtime, ffmpegVersion: "prior-ffmpeg" },
			},
		},
	]) {
		expect(
			createObservedFileQcIntakeComparison({
				...input,
				expected: {
					...expected,
					measurementSha256: verificationRequestSha256(original),
				},
			}),
		).toBeUndefined();
	}
	expect(
		createObservedFileQcIntakeComparison({
			...input,
			expected: retainedFindings,
		}),
	).toBeUndefined();
});

it.each([
	["a manual association", { expected: null }],
	[
		"different bytes at the same cadence and size",
		{ file: { ...input.file, sha256: "d".repeat(64) } },
	],
	[
		"a different reference version",
		{
			reference: {
				...reference,
				provenance: {
					target: { ...target, objectVersion: "e".repeat(64) },
					runtime,
				},
			},
		},
	],
	["a different organization", { organizationId: findingId }],
	[
		"a structural-only reference",
		{ reference: { ...reference, mode: "FAST_STRUCTURAL" } },
	],
	[
		"an unmeasured source interval",
		{ reference: { ...reference, signalSummary: { ...scan, video: [] } } },
	],
	[
		"an independently different presentation clock",
		{ outputTimeline: { ...timeline, firstPts: 1, lastPts: 100 } },
	],
	[
		"an incomplete output scan",
		{ outputAnalysis: { ...scan, completed: false } },
	],
	[
		"a different tool build",
		{ outputTools: { ...runtime, ffmpegVersion: "other-ffmpeg" } },
	],
	["a standard output profile", { profile: "STANDARD_FULL_GUARD" }],
] as const)("retains black severity with %s", (_, changed) => {
	const compare = createObservedFileQcIntakeComparison({
		...input,
		...changed,
	});
	expect(
		compare?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, outputBlack, "ERROR")?.status,
	).not.toBe("MATCHED");
});

it("does not clear fatal, unapproved, partially covered or unmeasured-track observations", () => {
	const compare = createObservedFileQcIntakeComparison(input);
	expect(
		compare?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, outputBlack, "FATAL"),
	).toMatchObject({ status: "NOT_APPLICABLE", effectiveSeverity: "FATAL" });
	const longerBlack = {
		startMs: outputBlack.startMs,
		endMs: intakeBlack.endMs + 1,
	};
	const unaligned = createObservedFileQcIntakeComparison({
		...input,
		outputAnalysis: {
			...scan,
			video: [
				{
					...(scan.video[0] as FileQcAnalysis["video"][number]),
					black: [longerBlack],
				},
			],
			audio: [
				{
					...(scan.audio[0] as FileQcAnalysis["audio"][number]),
					observedEndMs: undefined,
					observedClock: undefined,
				},
			],
		},
	});
	expect(
		unaligned?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, longerBlack, "ERROR"),
	).toMatchObject({ status: "UNCOVERED", effectiveSeverity: "ERROR" });
	expect(
		unaligned?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, silence, "ERROR"),
	).toBeNull();
	const noReview = createObservedFileQcIntakeComparison({
		...input,
		expected: { ...expected, findings: [] },
	});
	expect(noReview).toBeUndefined();
});
