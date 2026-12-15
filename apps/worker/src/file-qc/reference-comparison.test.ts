import { qcProfileRulesSchema, verificationRequestSha256 } from "@bitovp/core";
import { expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import type { FileQcAnalysis } from "./parser";
import { createObservedFileQcIntakeComparison } from "./reference-comparison";
import { fileQcSceneSignature } from "./scene-signature";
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

const sourceBlack = { startMs: 520, endMs: 1240 };
const sourceSilence = { startMs: 1600, endMs: 3600 };
function transformed() {
	const original = structuredClone(scan);
	const v = original.video[0],
		a = original.audio[0];
	if (!v || !a) throw new Error("Missing source observations");
	v.black = [sourceBlack];
	v.freeze = [{ startMs: 600, endMs: 1200 }];
	v.lumaMeter = {
		first: 0,
		step: 1,
		values: Uint8Array.from({ length: 100 }, (_, i) =>
			i >= 13 && i < 31 ? 16 : 90 + ((i * 3) % 53),
		),
	};
	v.motionMeter = {
		first: 0,
		step: 1,
		values: Uint8Array.from({ length: 100 }, (_, i) =>
			i >= 13 && i < 31 ? 0 : 4,
		),
	};
	a.observedClock = { ...audioClock, firstPts: 0 };
	a.soundMeter = {
		first: 100,
		step: 100,
		values: new Uint8Array(40).fill(106),
	};
	a.soundMeter.values.fill(0, 19, 36);
	a.silence = [sourceSilence];
	const outputAnalysis = structuredClone(original);
	const outputVideo = outputAnalysis.video[0],
		outputAudio = outputAnalysis.audio[0];
	const y = outputVideo?.lumaMeter,
		motion = outputVideo?.motionMeter,
		sound = outputAudio?.soundMeter,
		clock = outputAudio?.observedClock;
	if (!outputVideo || !outputAudio || !y || !motion || !sound || !clock)
		throw new Error("Missing output observations");
	y.step = 512;
	y.values[50] = (y.values[50] ?? 0) - 1;
	motion.step = 512;
	const signalSummary = {
		...scan,
		video: [{ ...scan.video[0], black: v.black, freeze: v.freeze }],
		audio: [
			{ ...scan.audio[0], observedClock: a.observedClock, silence: a.silence },
		],
		sceneSignature: fileQcSceneSignature(original, undefined, timeline),
	};
	const retained = { ...reference, signalSummary };
	const options = {
		...input,
		reference: retained,
		profile: "FULL_SIGNAL_REVIEW" as const,
		expected: {
			...expected,
			measurementSha256: verificationRequestSha256({
				provenance: retained.provenance,
				structuralProbe: retained.structuralProbe,
				signalSummary,
			}),
			findings: expected.findings.map((f) => ({
				...f,
				interval:
					f.ruleId === "VIDEO_BLACK_FRAME" ? sourceBlack : sourceSilence,
			})),
		},
		file: { sha256: "e".repeat(64), bytes: 501 },
		outputTimeline: {
			...timeline,
			timeBase: { num: 1, den: 12800 },
			cadenceTicks: 512,
			lastPts: 99 * 512,
		},
		outputAnalysis,
	};
	return {
		options,
		original,
		v: outputVideo,
		y,
		motion,
		sound,
		clock,
		compare: () => createObservedFileQcIntakeComparison(options),
	};
}

it("retains byte-verified approvals with older scene evidence without allowing measured transfer", () => {
	const t = transformed();
	Object.assign(t.options.reference.signalSummary, {
		sceneSignature: { version: 1 },
	});
	const { provenance, structuralProbe, signalSummary } = t.options.reference;
	t.options.expected.measurementSha256 = verificationRequestSha256({
		provenance,
		structuralProbe,
		signalSummary,
	});
	const read = () =>
		t.compare()?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, sourceSilence, "ERROR");
	expect(read()?.status).toBe("UNVERIFIED");
	t.options.file = {
		sha256: target.sha256,
		bytes: t.options.expected.byteCount,
	};
	expect(read()).toMatchObject({ status: "MATCHED", basis: "SAME_BYTES" });
});

it("requires local picture and sound even when global samples miss an edit in a two-hour film", () => {
	const t = transformed();
	const video = t.original.video[0],
		audio = t.original.audio[0];
	if (
		!video?.lumaMeter ||
		!video.motionMeter ||
		!audio?.soundMeter ||
		!audio.observedClock
	)
		throw new Error("Missing full source");
	const frameCount = 180000;
	const long = { ...timeline, frameCount, lastPts: frameCount - 1 };
	const first = video.lumaMeter.values,
		motion = video.motionMeter.values;
	video.lumaMeter.values = Uint8Array.from(
		{ length: frameCount },
		(_, i) => first[i % 100] ?? 0,
	);
	video.motionMeter.values = Uint8Array.from(
		{ length: frameCount },
		(_, i) => motion[i % 100] ?? 0,
	);
	audio.soundMeter.values = new Uint8Array(72000).fill(106);
	audio.soundMeter.values.fill(0, 19, 36);
	audio.observedClock.endPts = 7200 * 48000;
	t.clock.endPts = audio.observedClock.endPts;
	t.y.values = video.lumaMeter.values.slice();
	t.motion.values = video.motionMeter.values.slice();
	t.sound.values = audio.soundMeter.values.slice();
	const signature = fileQcSceneSignature(
		t.original,
		new Map([[sourceBlack, { sceneReview: "CINEMATIC_FADE" }]]),
		long,
	);
	const { provenance, signalSummary: summary } = t.options.reference;
	const signalSummary = { ...summary, sceneSignature: signature };
	const structuralProbe = { observedVideoTimeline: long };
	const measurementSha256 = verificationRequestSha256({
		provenance,
		structuralProbe,
		signalSummary,
	});
	const compare = (approve: boolean) =>
		createObservedFileQcIntakeComparison({
			...t.options,
			reference: { ...t.options.reference, signalSummary, structuralProbe },
			expected: {
				...t.options.expected,
				measurementSha256,
				findings: approve ? t.options.expected.findings : [],
			},
			outputTimeline: {
				...t.options.outputTimeline,
				frameCount,
				lastPts: (frameCount - 1) * 512,
			},
		});
	const quiet = () =>
		compare(true)?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, sourceSilence, "ERROR");
	const fade = () =>
		compare(false)?.(
			"VIDEO_BLACK",
			"VIDEO_DEFECT",
			0,
			sourceBlack,
			"ERROR",
			"CINEMATIC_FADE",
		);
	expect(quiet()?.status).toBe("MATCHED");
	expect(fade()?.status).toBe("CINEMATIC_MATCH");
	t.y.values.fill(190, 40, 86);
	expect(quiet()).toMatchObject({
		status: "UNVERIFIED",
		effectiveSeverity: "ERROR",
	});
	t.y.values = video.lumaMeter.values.slice();
	t.motion.values.fill(35, 40, 86);
	expect(quiet()).toMatchObject({
		status: "UNVERIFIED",
		effectiveSeverity: "ERROR",
	});
	t.motion.values = video.motionMeter.values.slice();
	for (const [start, end] of [
		[9, 12],
		[5, 7],
		[12, 15],
	] as const) {
		t.sound.values.fill(82, start, end);
		expect(fade()).toMatchObject({
			status: "UNVERIFIED",
			effectiveSeverity: "ERROR",
		});
		expect(
			compare(true)?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, sourceBlack, "ERROR"),
		).toMatchObject({ status: "UNVERIFIED", effectiveSeverity: "ERROR" });
		t.sound.values.fill(106, start, end);
	}
	// Rounding -22.4 and -18.6 LUFS to 106 and 109 masks a 3.8 LU change.
	t.sound.values[10] = 109;
	expect(fade()).toMatchObject({
		status: "UNVERIFIED",
		effectiveSeverity: "ERROR",
	});
	t.sound.values.fill(0, 9, 12);
	expect(fade()).toMatchObject({
		status: "UNVERIFIED",
		effectiveSeverity: "ERROR",
	});
});

it("matches verified re-encodes across time bases only for exact approved intervals", () => {
	const t = transformed();
	const compare = t.compare();
	const matched = {
		status: "MATCHED",
		effectiveSeverity: "INFO",
		basis: "MEASURED_SIGNALS",
		matchedIntakeReportId: reportId,
	};
	expect(
		compare?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, { ...sourceBlack }, "ERROR"),
	).toMatchObject(matched);
	expect(
		compare?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, { ...sourceSilence }, "WARN"),
	).toMatchObject(matched);
	expect(
		compare?.(
			"VIDEO_FREEZE",
			"VIDEO_DEFECT",
			0,
			{ startMs: 600, endMs: 1200 },
			"ERROR",
		),
	).toMatchObject(matched);
	const extended = { startMs: 600, endMs: 1201 };
	t.v.freeze = [extended];
	expect(
		t.compare()?.("VIDEO_FREEZE", "VIDEO_DEFECT", 0, extended, "ERROR"),
	).toBeNull();
});

it.each([
	["new black", { startMs: 2000, endMs: 3000 }, "NEW"],
	[
		"one millisecond extension",
		{ ...sourceBlack, endMs: sourceBlack.endMs + 1 },
		"EXTENDED",
	],
	[
		"one millisecond delay",
		{ ...sourceBlack, startMs: sourceBlack.startMs + 1 },
		"UNVERIFIED",
	],
] as const)("keeps failure for %s and records its relation", (_, event, status) => {
	const t = transformed();
	t.v.black = [event];
	expect(
		t.compare()?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, event, "ERROR"),
	).toMatchObject({
		status,
		effectiveSeverity: "ERROR",
		matchedIntakeReportId: null,
	});
});

type Transformed = ReturnType<typeof transformed>;
it.each([
	[
		"source digest",
		(t: Transformed) => {
			t.options.expected.measurementSha256 = "d".repeat(64);
		},
	],
	[
		"source target",
		(t: Transformed) => {
			t.options.expected.target = { ...target, sha256: "f".repeat(64) };
		},
	],
	[
		"approval",
		(t: Transformed) => {
			t.options.expected.findings = [];
		},
	],
	[
		"clock",
		(t: Transformed) => {
			t.options.outputTimeline.lastPts++;
		},
	],
	[
		"missing signature",
		(t: Transformed) => {
			t.v.lumaMeter = undefined;
		},
	],
	[
		"flat picture",
		(t: Transformed) => {
			t.y.values.fill(16);
		},
	],
	[
		"audio dropout",
		(t: Transformed) => {
			t.sound.values[10] = 0;
		},
	],
	[
		"shifted audio clock",
		(t: Transformed) => {
			t.clock.firstPts++;
		},
	],
	[
		"changed luma",
		(t: Transformed) => {
			t.y.values[52] = 209;
		},
	],
	[
		"changed motion",
		(t: Transformed) => {
			t.motion.values[33] = 40;
		},
	],
	[
		"truncated signals",
		(t: Transformed) => {
			t.options.outputAnalysis.truncated.samples++;
		},
	],
	[
		"unknown video track",
		(t: Transformed) => {
			t.v.stream = 2;
		},
	],
	[
		"new tool version",
		(t: Transformed) => {
			t.options.outputTools = { ...runtime, ffmpegVersion: "unmatched" };
		},
	],
] as const)("withholds approval after a change in %s", (_, change) => {
	const t = transformed();
	change(t);
	const compare = t.compare();
	expect(
		compare?.("VIDEO_BLACK", "VIDEO_DEFECT", 0, sourceBlack, "ERROR")?.status,
	).not.toBe("MATCHED");
	expect(
		compare?.("AUDIO_SILENCE", "AUDIO_DEFECT", 1, sourceSilence, "ERROR")
			?.status,
	).not.toBe("MATCHED");
});

it("shows a missing audio mapping without transferring the source approval", () => {
	const t = transformed();
	const track = t.options.outputAnalysis.audio[0];
	if (!track) throw new Error("missing track");
	track.track = { ...track.track, stream: 2 };
	expect(
		t.compare()?.("AUDIO_SILENCE", "AUDIO_DEFECT", 2, sourceSilence, "ERROR"),
	).toEqual({
		status: "UNVERIFIED",
		originalSeverity: "ERROR",
		effectiveSeverity: "ERROR",
		matchedIntakeReportId: null,
	});
});

it("records an unapproved scene and never weakens an explicit output policy", async () => {
	const t = transformed();
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "4" },
			streams: [
				{ index: 0, codec_type: "video", codec_name: "h264" },
				{ index: 1, codec_type: "audio", codec_name: "aac", channels: 1 },
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Audio", Format: "AAC" },
				],
			},
		},
	);
	const evaluate = (rules: unknown[]) =>
		evaluateFileQcSignals({
			structure,
			analysis: t.options.outputAnalysis,
			direction: "OUTPUT",
			requiresSignals: true,
			profile: qcProfileRulesSchema.parse({
				formatVersion: 1,
				standardProfile: "FULL_SIGNAL_REVIEW",
				rules,
			}),
			artifactConstraints: [],
			signal: new AbortController().signal,
			compareKnownIntakeFinding: t.compare(),
		});
	const black = async (rules: unknown[] = []) =>
		(await evaluate(rules)).findings.find((f) => f.ruleId === "VIDEO_BLACK");
	expect(await black()).toMatchObject({
		severity: "INFO",
		measured: { referenceComparison: { status: "MATCHED" } },
	});
	expect(await black([{ id: "VIDEO_BLACK", severity: "ERROR" }])).toMatchObject(
		{ severity: "ERROR" },
	);
	t.options.expected.findings = [];
	expect(await black()).toMatchObject({
		severity: "ERROR",
		measured: { referenceComparison: { status: "UNAPPROVED" } },
	});
});

it("keeps independently measured matching fades distinct from an operator's approval", async () => {
	const t = transformed();
	t.options.expected.findings = [];
	const source = t.original.video[0]?.lumaMeter;
	if (!source) throw new Error("Missing source meter");
	for (const meter of [source, t.y]) {
		for (let i = 1; i < 12; i++) {
			meter.values[13 - i] = 16 + i * 5;
			meter.values[30 + i] = 16 + i * 5;
		}
	}
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "4" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "h264",
					avg_frame_rate: "25/1",
					width: 640,
					height: 360,
				},
				{
					index: 1,
					codec_type: "audio",
					codec_name: "aac",
					channels: 1,
					sample_rate: "48000",
				},
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Audio", Format: "AAC" },
				],
			},
		},
	);
	const common = {
		structure,
		requiresSignals: true,
		profile: qcProfileRulesSchema.parse({
			formatVersion: 1,
			standardProfile: "FULL_SIGNAL_REVIEW",
		}),
		artifactConstraints: [],
		signal: new AbortController().signal,
	};
	const intake = await evaluateFileQcSignals({
		...common,
		direction: "INTAKE",
		analysis: t.original,
		observedVideoTimeline: timeline,
	});
	expect(intake.signalSummary?.sceneSignature).toMatchObject({ fades: "C" });
	const current = {
		...t.options.reference,
		signalSummary: intake.signalSummary,
	};
	const measurementSha256 = verificationRequestSha256({
		provenance: current.provenance,
		structuralProbe: current.structuralProbe,
		signalSummary: current.signalSummary,
	});
	const compare = () =>
		createObservedFileQcIntakeComparison({
			...t.options,
			reference: current,
			expected: { ...t.options.expected, measurementSha256 },
		});
	const output = async () => {
		const report = await evaluateFileQcSignals({
			...common,
			direction: "OUTPUT",
			analysis: t.options.outputAnalysis,
			observedVideoTimeline: t.options.outputTimeline,
			compareKnownIntakeFinding: compare(),
		});
		return report.findings.find((f) => f.ruleId === "VIDEO_BLACK");
	};
	expect(await output()).toMatchObject({
		severity: "INFO",
		measured: {
			sceneReview: "CINEMATIC_FADE",
			referenceComparison: {
				status: "CINEMATIC_MATCH",
				basis: "MEASURED_SIGNALS",
				matchedIntakeReportId: reportId,
			},
		},
	});
	t.y.values.fill(100, 0, 13);
	expect(await output()).toMatchObject({ severity: "ERROR" });
});
