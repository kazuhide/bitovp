import { createHash } from "node:crypto";
import { artifactConstraintSchema, qcProfileRulesSchema } from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import * as artifactRegex from "./artifact-regex";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { createFileQcParser, type FileQcParserOptions } from "./parser";
import { expectedRemediationCadence } from "./remediation-verification";
import { normalizeFileQcStructure } from "./structure";
import type { FileQcVideoTimeline } from "./timeline";

const video = {
	index: 0,
	codec_type: "video",
	codec_name: "mpeg4",
	width: 160,
	avg_frame_rate: "25/1",
};
const structure = normalizeFileQcStructure(
	{
		format: { format_name: "mov", duration: "12" },
		streams: [video],
	},
	{ media: { track: [{ "@type": "General", Format: "MPEG-4" }] } },
);

const profile = qcProfileRulesSchema.parse({
	formatVersion: 1,
	standardProfile: "STANDARD_FULL_GUARD",
	ignoreRegions: { headSec: 2 },
});
const signal = new AbortController().signal;
const pictureClock: FileQcVideoTimeline = {
	clock: "FILTER_PRESENTATION",
	streamIndex: 0,
	timeBase: { num: 1, den: 1000 },
	frameCount: 300,
	firstPts: 0,
	lastPts: 11960,
	cadenceTicks: 40,
};

function audioStructure(codec: string, format?: string, includeVideo = true) {
	return normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "12" },
			streams: [
				...(includeVideo ? [video] : []),
				{ index: 1, codec_type: "audio", codec_name: codec, channels: 2 },
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Audio", Format: format },
				],
			},
		},
	);
}

function measuredParser(options: Partial<FileQcParserOptions> = {}) {
	return createFileQcParser({
		audioTracks: [],
		videoTracks: [0],
		durationMs: 12_000,
		...options,
	});
}

type Evaluation = Parameters<typeof evaluateFileQcSignals>[0];
function evaluate(overrides: Partial<Evaluation>) {
	return evaluateFileQcSignals({
		structure,
		profile,
		signal,
		analysis: null,
		artifactConstraints: [],
		direction: "INTAKE",
		requiresSignals: true,
		...overrides,
	});
}

describe("File QC measured report", () => {
	it.each([
		["FULL_SIGNAL_REVIEW", "INTAKE", false, 6000, "WARN", "WARN"],
		["FULL_SIGNAL_REVIEW", "INTAKE", false, 6001, "WARN", "ERROR"],
		["FULL_SIGNAL_REVIEW", "INTAKE", true, 6000, "ERROR", "ERROR"],
		["FULL_SIGNAL_REVIEW", "OUTPUT", false, 6000, "ERROR", "ERROR"],
		["STANDARD_FULL_GUARD", "INTAKE", false, 6000, "ERROR", "ERROR"],
	] as const)("keeps every detection and reviews only sounded intake scenes (%s %s silence=%s end=%i)", async (standardProfile, direction, silent, endMs, black, freeze) => {
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const analysis = parser.finish();
		const a = analysis.audio[0],
			v = analysis.video[0];
		if (!a || !v) throw new Error("Expected video and audio");
		a.observedEndMs = 12000;
		a.loudnessSamples = [3500, 4500, 5500].map((atMs) => ({
			atMs,
			momentaryCentiLufs: -2050,
			shortTermCentiLufs: -2100,
			integratedCentiLufs: -2300,
		}));
		if (silent) a.silence.push({ startMs: 4000, endMs: 5000 });
		v.black.push({ startMs: 3000, endMs: 6000 });
		v.freeze.push({ startMs: 3200, endMs });
		const report = await evaluate({
			observedVideoTimeline: pictureClock,
			structure: audioStructure("pcm_s24le", "PCM"),
			analysis,
			profile: qcProfileRulesSchema.parse({
				formatVersion: 1,
				standardProfile,
			}),
			direction,
		});
		expect(
			report.findings.filter((f) => f.category === "VIDEO_DEFECT"),
		).toMatchObject([
			{ ruleId: "VIDEO_BLACK", severity: black },
			{ ruleId: "VIDEO_FREEZE", severity: freeze },
		]);
	});
	it.each([
		null,
		{ ...pictureClock, lastPts: 8960, frameCount: 225 },
		{ ...pictureClock, firstPts: 7000, frameCount: 125 },
		{ ...pictureClock, streamIndex: 2 },
	])("does not soften a padding-closed or leading blackout using longer audio %j", async (clock) => {
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start_pts:7000 black_end_pts:9000 tb=1/1000 close=padding\n",
		);
		parser.writeProgress("out_time_us=9050000\nprogress=end\n");
		const analysis = parser.finish(),
			a = analysis.audio[0];
		if (!a) throw new Error("Missing track");
		a.observedEndMs = 9050;
		a.loudnessSamples = [7500, 8500].map((atMs) => ({
			atMs,
			momentaryCentiLufs: -2100,
			shortTermCentiLufs: -2100,
			integratedCentiLufs: -2100,
		}));
		const report = await evaluate({
			structure: audioStructure("pcm_s24le", "PCM"),
			analysis,
			profile: qcProfileRulesSchema.parse({
				formatVersion: 1,
				standardProfile: "FULL_SIGNAL_REVIEW",
			}),
			observedVideoTimeline: clock,
		});
		expect(
			report.findings.find((f) => f.ruleId === "VIDEO_BLACK"),
		).toMatchObject({ severity: "ERROR", startSec: 7, endSec: 9 });
	});
	it("binds normalized CROP samples to the summary before compression", async () => {
		const parser = measuredParser({ requireActiveArea: true });
		parser.writeStderr(
			"[activeareadetect@v0 @ 0x111] [info] active=unknown reason=signal\n[activeareadetect@v0 @ 0x111] [info] pts:25 tb=1/25 size=160x96 active=160:64:0:16\n",
		);
		const analysis = parser.finish();
		const report = await evaluate({ analysis });
		const samples = [{ atMs: 1000, width: 160, height: 64, x: 0, y: 16 }];
		// PostgreSQL jsonb can return the same observation in a different key order.
		const reordered = await evaluate({
			analysis: {
				...analysis,
				video: analysis.video.map((track) => ({
					...track,
					cropSamples: [{ x: 0, y: 16, atMs: 1000, width: 160, height: 64 }],
				})),
			},
		});
		expect(reordered.signalSummary).toEqual(report.signalSummary);
		expect(report.timeSeries).toContainEqual({
			streamTag: "v0",
			metric: "CROP",
			intervalMs: 1000,
			samplesJson: samples,
		});
		expect(report.signalSummary).toMatchObject({
			video: [
				{
					cropSampleCount: 1,
					activeArea: {
						version: 1,
						observations: 2,
						unknown: { signal: 1, format: 0, clock: 0 },
						samplesSha256: createHash("sha256")
							.update(JSON.stringify(samples))
							.digest("hex"),
					},
				},
			],
		});
	});

	it("keeps excluded findings for audit and counts only active observations", async () => {
		const parser = createFileQcParser({
			audioTracks: [],
			videoTracks: [0],
			durationMs: 12000,
		});
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start:0 black_end:1 black_duration:1\n" +
				"[blackdetect@v0 @ 0x111] [info] black_start:4 black_end:6 black_duration:2\n",
		);
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluateFileQcSignals({
			structure,
			profile,
			signal,
			analysis: parser.finish(),
			artifactConstraints: [],
			direction: "INTAKE",
			requiresSignals: true,
		});
		expect(report).toMatchObject({
			verdict: "FAIL",
			findingCounts: { ERROR: 1, FATAL: 0 },
			findings: [
				{
					ruleId: "VIDEO_BLACK",
					ignoredByRegion: true,
					startSec: 0,
					endSec: 1,
				},
				{
					ruleId: "VIDEO_BLACK",
					ignoredByRegion: false,
					startSec: 4,
					endSec: 6,
				},
			],
		});
	});

	it("requires a complete signal scan and prevents an exclusion from clearing a fatal finding", async () => {
		const report = await evaluateFileQcSignals({
			structure,
			profile,
			signal,
			analysis: null,
			artifactConstraints: [],
			direction: "OUTPUT",
			requiresSignals: true,
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "MEDIA_SIGNAL_SCAN_INCOMPLETE",
				severity: "FATAL",
				ignoredByRegion: false,
			}),
		);
	});

	it("recommends the measured audio track only where the correction can be executed", async () => {
		const audio = normalizeFileQcStructure(
			{
				format: { format_name: "mov", duration: "12" },
				streams: [
					{
						index: 0,
						id: "1",
						codec_type: "audio",
						codec_name: "pcm_s24le",
						channels: 1,
						sample_rate: "48000",
					},
				],
			},
			{
				media: { track: [{ "@type": "Audio", ID: "1", Format: "PCM" }] },
			},
		);
		const rules = qcProfileRulesSchema.parse({
			formatVersion: 1,
			standardProfile: "STANDARD_FULL_GUARD",
			rules: [
				{
					id: "AUDIO_LOUDNESS_TARGET",
					severity: "ERROR",
					thresholds: { targetCentiLufs: -2300 },
				},
			],
		});
		const parser = createFileQcParser({
			audioTracks: [{ stream: 0, isDolbyE: false }],
			videoTracks: [],
			durationMs: 12000,
		});
		parser.writeStderr(
			"[ebur128@a0 @ 0x1] [info] Summary:\n  Integrated loudness:\n    I: -33.0 LUFS\n",
		);
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const input = {
			structure: audio,
			profile: rules,
			signal,
			analysis: parser.finish(),
			artifactConstraints: [],
			direction: "INTAKE" as const,
			requiresSignals: true,
		};
		const report = await evaluateFileQcSignals({
			...input,
			remediationEnabled: true,
		});
		expect(report.verdict).toBe("NEEDS_REMEDIATION");
		expect(report.recommendedActions).toEqual([
			{
				ruleIds: ["AUDIO_LOUDNESS_TARGET"],
				recipe: {
					kind: "LOUDNESS_2PASS_NORMALIZE",
					audioStreamIndex: 0,
					targetLufs: -23,
					truePeakDbtp: -2,
					targetLra: 7,
				},
			},
		]);
		await expect(evaluateFileQcSignals(input)).resolves.toMatchObject({
			verdict: "FAIL",
			recommendedActions: undefined,
		});
		const validation = await evaluateFileQcSignals({
			...input,
			direction: "OUTPUT",
			requiresMeasuredLoudness: true,
		});
		// The fixture includes integrated loudness but no true peak summary.
		expect(validation.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "AUDIO_LOUDNESS_UNMEASURED",
				severity: "ERROR",
				streamIndex: 0,
			}),
		);
	});

	it.each([
		{
			integrated: "-23.6",
			peak: "-2.1",
			range: "6.9",
			audioOrdinal: 0,
			verdict: "PASS",
		},
		{
			integrated: "-23.5",
			peak: "-2.1",
			range: "6.9",
			audioOrdinal: 0,
			verdict: "FAIL",
		},
		{
			integrated: "-24.0",
			peak: "-2.0",
			range: "6.9",
			audioOrdinal: 0,
			verdict: "FAIL",
		},
		{
			integrated: "-24.0",
			peak: "-2.1",
			range: "7.0",
			audioOrdinal: 0,
			verdict: "FAIL",
		},
		{
			integrated: "-24.0",
			peak: "-2.1",
			range: "6.9",
			audioOrdinal: 1,
			verdict: "FAIL",
		},
	])("checks conservative terminal evidence ($integrated LUFS, $peak dBTP, $range LU, track $audioOrdinal)", async ({
		integrated,
		peak,
		range,
		audioOrdinal,
		verdict,
	}) => {
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeStderr(
			`[ebur128@a0 @ 0x1] [info] Summary:\n  Integrated loudness:\n    I: ${integrated} LUFS\n\n  Loudness range:\n    LRA: ${range} LU\n\n  True peak:\n    Peak: ${peak} dBFS\n`,
		);
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluate({
			structure: audioStructure("pcm_s24le", "PCM"),
			analysis: parser.finish(),
			direction: "OUTPUT",
			requiresMeasuredLoudness: true,
			remediation: {
				recipes: [],
				cadence: null,
				loudness: [
					{ audioOrdinal, targetLufs: -24, maximumDbTp: -2, maximumLra: 7 },
				],
			},
		});
		expect(report.verdict).toBe(verdict);
		const finding = report.findings.find(
			(entry) => entry.ruleId === "REMEDIATION_LOUDNESS_TARGET",
		);
		if (verdict === "PASS") expect(finding).toBeUndefined();
		else
			expect(finding).toMatchObject({
				severity: "ERROR",
				ignoredByRegion: false,
			});
	});

	it("publishes each normalized v2 outcome and leaves unknown measurements unavailable", async () => {
		const rules = [
			{ id: "codec", path: "video.0.codec", expect: { regex: "^mpeg4$" } },
			{ id: "width", path: "video.0.width", expect: { eq: 160 } },
			{
				id: "height",
				path: "video.0.height",
				expect: { eq: null },
				severity: "INFO",
			},
			{
				id: "timecode",
				path: "timecode.container",
				expect: { eq: "01:00:00:00" },
				requireMeasured: false,
			},
		].map((rule) =>
			artifactConstraintSchema.parse({ ...rule, requirement: rule.id }),
		);
		const report = await evaluateFileQcSignals({
			structure,
			profile,
			signal,
			analysis: null,
			artifactConstraints: rules,
			direction: "OUTPUT",
			requiresSignals: false,
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toEqual([
			expect.objectContaining({
				ruleId: "height",
				category: "ARTIFACT_SPEC",
				severity: "ERROR",
			}),
		]);
		expect(report.signalSummary).toMatchObject({
			artifactConstraintResults: [
				{ id: "codec", outcome: "pass" },
				{ id: "width", outcome: "pass" },
				{ id: "height", outcome: "unmeasuredFail", severity: "INFO" },
				{ id: "timecode", outcome: "skippedOptional" },
			],
		});
	});

	it("fails an output if an advisory regex on a present fact could not be measured", async () => {
		const check = vi.spyOn(artifactRegex, "matchFileQcArtifactRegex");
		check.mockResolvedValueOnce(undefined);
		try {
			const report = await evaluate({
				direction: "OUTPUT",
				requiresSignals: false,
				artifactConstraints: [
					artifactConstraintSchema.parse({
						id: "codec",
						path: "video.0.codec",
						expect: { regex: "^mpeg4$" },
						requirement: "Preferred codec",
						severity: "INFO",
						requireMeasured: false,
					}),
				],
			});
			expect(check).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					video: [expect.objectContaining({ codec: "mpeg4" })],
				}),
				signal,
			);
			expect(report.verdict).toBe("FAIL");
			expect(report.signalSummary).toMatchObject({
				artifactConstraintResults: [{ id: "codec", outcome: "unmeasuredFail" }],
			});
			expect(report.findings).toMatchObject([
				{ ruleId: "codec", category: "ARTIFACT_SPEC", severity: "ERROR" },
			]);
		} finally {
			check.mockRestore();
		}
	});

	it("retains advisory severity for a measured DeliverySpec mismatch", async () => {
		const report = await evaluate({
			direction: "OUTPUT",
			requiresSignals: false,
			artifactConstraints: [
				artifactConstraintSchema.parse({
					id: "width",
					path: "video.0.width",
					expect: { eq: 1920 },
					requirement: "Preferred width",
					severity: "INFO",
				}),
			],
		});
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toMatchObject([
			{ ruleId: "width", severity: "INFO", category: "ARTIFACT_SPEC" },
		]);
	});

	it.each([
		"pcm_s24le",
		"s302m",
	])("reports a withheld %s payload despite a complete video scan", async (codec) => {
		const probe = audioStructure(codec);
		expect(probe.audio[0]).toMatchObject({
			skipAudioAnalysis: true,
			isDolbyE: null,
		});
		expect(probe.unresolvedDolbyE).toBe(false);
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluate({
			structure: probe,
			analysis: parser.finish(),
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "AUDIO_SIGNAL_EVIDENCE_UNAVAILABLE",
				severity: "ERROR",
				streamIndex: 1,
				ignoredByRegion: false,
			}),
		);
	});

	it("accepts a confirmed Dolby E-only file without a PCM scan", async () => {
		const probe = audioStructure("s302m", "Dolby E", false);
		expect(probe.audio[0]).toMatchObject({
			skipAudioAnalysis: true,
			isDolbyE: true,
		});
		const report = await evaluate({ structure: probe });
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toMatchObject([
			{ ruleId: "AUDIO_DOLBY_E_DETECTED", severity: "INFO", streamIndex: 1 },
		]);
	});

	it("permits unresolved audio when the intake profile requests structure only", async () => {
		const report = await evaluate({
			structure: audioStructure("pcm_s24le"),
			profile: { ...profile, standardProfile: "OUTPUT_FOCUSED" },
			requiresSignals: false,
		});
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toEqual([]);
	});

	it.each([
		"OUTPUT_FOCUSED",
		"STRICT_DUAL_FULL",
	] as const)("withholds an output pass when %s requires perceptual evidence", async (standardProfile) => {
		const parser = measuredParser();
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluate({
			profile: { ...profile, standardProfile },
			analysis: parser.finish(),
			direction: "OUTPUT",
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toMatchObject([
			{
				ruleId: "VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE",
				severity: "ERROR",
				ignoredByRegion: false,
			},
		]);
	});

	it("uses an all-frame rounded intake cadence only to compare counts with an exact standard output", async () => {
		const parser = measuredParser();
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const output: FileQcVideoTimeline = {
			clock: "FILTER_PRESENTATION",
			streamIndex: 0,
			timeBase: { num: 1, den: 24_000 },
			frameCount: 21_312,
			firstPts: 0,
			lastPts: 21_311_000,
			cadenceTicks: 1000,
		};
		const reference: FileQcVideoTimeline = {
			...output,
			timeBase: { num: 1, den: 1000 },
			lastPts: 887958,
			cadenceTicks: null,
			quantizedCadence: {
				version: 1,
				frameRate: { num: 24, den: 1 },
				checkedFrames: 21_312,
			},
		};
		const options: Partial<Evaluation> = {
			direction: "OUTPUT",
			analysis: parser.finish(),
			referenceRequested: true,
			referenceVideoTimeline: reference,
			observedVideoTimeline: output,
		};
		await expect(evaluate(options)).resolves.toMatchObject({
			verdict: "PASS",
			findings: [],
		});
		await expect(
			evaluate({
				...options,
				observedVideoTimeline: {
					...output,
					frameCount: 21_311,
					lastPts: 21_310_000,
				},
			}),
		).resolves.toMatchObject({
			verdict: "FAIL",
			findings: [
				{
					ruleId: "OUTPUT_DURATION_FRAME_DELTA",
					measured: { frameDelta: -1 },
				},
			],
		});
		for (const overrides of [
			{ referenceVideoTimeline: { ...reference, quantizedCadence: undefined } },
			{ remediation: { recipes: [], loudness: [], cadence: null } },
			{ observedVideoTimeline: reference },
			{
				observedVideoTimeline: { ...output, timeBase: { num: 1, den: 25_000 } },
			},
			{ profile: { ...profile, standardProfile: "STRICT_DUAL_FULL" } as const },
		]) {
			const report = await evaluate({ ...options, ...overrides });
			expect(report.findings.map((f) => f.ruleId)).toContain(
				"OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE",
			);
		}
	});

	it("permits a complete standard output when perceptual quality is by policy", async () => {
		const parser = measuredParser();
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluate({
			analysis: parser.finish(),
			direction: "OUTPUT",
		});
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toEqual([]);
	});

	it.each([
		{
			recipe: { kind: "HARD_TELECINE" },
			sourceFrames: 24,
			sourceRate: 24_000,
			outputFrames: 30,
			outputRate: 30_000,
			fieldOrder: "tt",
		},
		{
			recipe: { kind: "INVERSE_TELECINE", order: "tff" },
			sourceFrames: 60,
			sourceRate: 30_000,
			outputFrames: 48,
			outputRate: 24_000,
			fieldOrder: "progressive",
		},
	] as const)("compares an inherited reference on either measured $recipe.kind clock", async ({
		recipe,
		sourceFrames,
		sourceRate,
		outputFrames,
		outputRate,
		fieldOrder,
	}) => {
		const parser = measuredParser();
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const timeline = (frames: number, rate: number): FileQcVideoTimeline => ({
			clock: "FILTER_PRESENTATION",
			streamIndex: 0,
			timeBase: { num: 1, den: rate },
			firstPts: 0,
			lastPts: (frames - 1) * 1001,
			cadenceTicks: 1001,
			frameCount: frames,
		});
		const input: Partial<Evaluation> = {
			analysis: parser.finish(),
			direction: "OUTPUT",
			structure: normalizeFileQcStructure(
				{
					format: { format_name: "mov" },
					streams: [
						{
							...video,
							avg_frame_rate: `${outputRate}/1001`,
							field_order: fieldOrder,
						},
					],
				},
				{ media: { track: [] } },
			),
			remediation: {
				recipes: [recipe],
				loudness: [],
				cadence: expectedRemediationCadence(recipe, sourceFrames),
			},
			referenceRequested: true,
			observedVideoTimeline: timeline(outputFrames, outputRate),
		};

		await expect(
			evaluate({
				...input,
				referenceVideoTimeline: timeline(sourceFrames, sourceRate),
			}),
		).resolves.toMatchObject({ verdict: "PASS", findings: [] });
		const restoredReference = timeline(outputFrames, outputRate);
		await expect(
			evaluate({ ...input, referenceVideoTimeline: restoredReference }),
		).resolves.toMatchObject({ verdict: "PASS", findings: [] });
		await expect(
			evaluate({
				...input,
				referenceVideoTimeline: restoredReference,
				observedVideoTimeline: timeline(outputFrames - 1, outputRate),
			}),
		).resolves.toMatchObject({
			verdict: "FAIL",
			findings: [{ ruleId: "REMEDIATION_CADENCE_MISMATCH", severity: "ERROR" }],
		});
		for (const referenceVideoTimeline of [
			timeline(sourceFrames - 1, sourceRate),
			timeline(outputFrames - 1, outputRate),
			timeline(outputFrames, 25_000),
			null,
		]) {
			await expect(
				evaluate({ ...input, referenceVideoTimeline }),
			).resolves.toMatchObject({
				verdict: "FAIL",
				findings: [
					{
						ruleId: "REMEDIATION_REFERENCE_CADENCE_MISMATCH",
						severity: "ERROR",
					},
				],
			});
		}
	});

	it.each([
		null,
		5,
		6,
	])("uses the full sustained phase run when the next sample is at %s", async (nextSample) => {
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const analysis = parser.finish();
		const audio = analysis.audio[0];
		if (!audio) throw new Error("Expected stereo audio");
		audio.phaseSamples = Array.from({ length: 5 }, (_, second) => ({
			atMs: second * 1_000,
			correlationMilli: -900,
		}));
		if (nextSample !== null) {
			audio.phaseSamples.push({
				atMs: nextSample * 1_000,
				correlationMilli: nextSample === 5 ? 900 : -900,
			});
		}
		const report = await evaluate({
			structure: audioStructure("pcm_s24le", "PCM"),
			analysis,
		});
		expect(report.verdict).toBe("PASS_WITH_WARNINGS");
		expect(report.findings).toMatchObject([
			{
				ruleId: "AUDIO_PHASE_INVERTED",
				startSec: 0,
				endSec: 5,
				ignoredByRegion: false,
				measured: { remainingIntervals: [{ startMs: 2_000, endMs: 5_000 }] },
			},
		]);
	});

	it("clips sustained inversion to the measured audio track end before classifying it", async () => {
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: false }],
		});
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const analysis = parser.finish();
		const audio = analysis.audio[0];
		if (!audio) throw new Error("Expected stereo audio");
		audio.observedEndMs = 3_200;
		audio.phaseSamples = Array.from({ length: 4 }, (_, second) => ({
			atMs: second * 1_000,
			correlationMilli: -900,
		}));
		const report = await evaluate({
			structure: audioStructure("pcm_s24le", "PCM"),
			analysis,
			profile: {
				...profile,
				ignoreRegions: { ...profile.ignoreRegions, headSec: 3.2 },
			},
		});
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toMatchObject([
			{
				ruleId: "AUDIO_PHASE_INVERTED",
				startSec: 0,
				endSec: 3.2,
				ignoredByRegion: true,
			},
		]);
	});

	it("applies profile severity before evaluating ignore regions", async () => {
		const parser = measuredParser();
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start:0 black_end:1 black_duration:1\n",
		);
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const report = await evaluate({
			profile: {
				...profile,
				rules: [
					{
						id: "VIDEO_BLACK",
						severity: "FATAL",
						enabled: true,
						thresholds: {},
					},
				],
			},
			analysis: parser.finish(),
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findingCounts.FATAL).toBe(1);
		expect(report.findings).toMatchObject([
			{ ruleId: "VIDEO_BLACK", severity: "FATAL", ignoredByRegion: false },
		]);
	});

	it.each([
		"continue",
		"end",
	])("keeps a defect at the shortened declared tail when progress is %s", async (progress) => {
		const parser = measuredParser({ durationMs: 8_000 });
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start:7 black_end:8 black_duration:1\n",
		);
		parser.writeProgress(`out_time_us=10000000\nprogress=${progress}\n`);
		const report = await evaluate({
			profile: {
				...profile,
				ignoreRegions: { ...profile.ignoreRegions, tailSec: 1 },
			},
			analysis: parser.finish(),
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "VIDEO_BLACK",
				startSec: 7,
				endSec: 8,
				ignoredByRegion: false,
				measured: expect.objectContaining({
					tailRegionUnavailable: progress === "continue",
				}),
			}),
		);
	});

	it("withholds a tail exclusion when skipped Dolby E can extend past decoded video", async () => {
		const probe = audioStructure("s302m", "Dolby E");
		const dolby = probe.audio[0];
		if (!dolby) throw new Error("Expected Dolby E audio");
		probe.audio[0] = {
			...dolby,
			durationMs: 12_000,
			isDolbyE: true,
			skipAudioAnalysis: true,
		};
		const parser = measuredParser({
			audioTracks: [{ stream: 1, isDolbyE: true }],
			durationMs: 12_000,
		});
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start:7 black_end:8 black_duration:1\n",
		);
		parser.writeProgress("out_time_us=8000000\nprogress=end\n");
		const report = await evaluate({
			structure: probe,
			profile: {
				...profile,
				ignoreRegions: { ...profile.ignoreRegions, tailSec: 1 },
			},
			analysis: parser.finish(),
		});
		expect(report.verdict).toBe("FAIL");
		expect(report.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "VIDEO_BLACK",
				startSec: 7,
				endSec: 8,
				ignoredByRegion: false,
				measured: expect.objectContaining({ tailRegionUnavailable: true }),
			}),
		);
	});

	it("keeps a defect at the observed tail as an ignored audit finding", async () => {
		const parser = measuredParser({ durationMs: 8_000 });
		parser.writeStderr(
			"[blackdetect@v0 @ 0x111] [info] black_start:7 black_end:8 black_duration:1\n",
		);
		parser.writeProgress("out_time_us=8000000\nprogress=end\n");
		const report = await evaluate({
			profile: {
				...profile,
				ignoreRegions: { ...profile.ignoreRegions, tailSec: 1 },
			},
			analysis: parser.finish(),
		});
		expect(report.verdict).toBe("PASS");
		expect(report.findings).toMatchObject([
			{ ruleId: "VIDEO_BLACK", startSec: 7, endSec: 8, ignoredByRegion: true },
		]);
	});
});
