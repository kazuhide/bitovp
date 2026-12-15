import {
	type FileQcVideoTimeline,
	qcProfileRulesSchema,
	type StandardFileQcProfile,
} from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { createFileQcParser } from "./parser";
import { gradualEdge } from "./scene-context";
import { createLumaMeter, createSoundMeter } from "./scene-meter";
import { normalizeFileQcStructure } from "./structure";

it.each([
	50, 60,
])("does not count flat shoulders as a fade at %i fps", (rate) => {
	const ramp = (before: number, after: number) =>
		Uint8Array.from([
			...Array(before).fill(35),
			35,
			43,
			49,
			56,
			63,
			...Array(after).fill(63),
		]);
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 22 }),
			fc.integer({ min: 5, max: 28 }),
			(before, after) => {
				const frames = ramp(before, after);
				const period = 1000 / rate;
				expect(gradualEdge({ frames, period }, 0, 1)).toBe(false);
				expect(
					gradualEdge(
						{ frames: frames.reverse(), period },
						frames.length - 1,
						-1,
					),
				).toBe(false);
			},
		),
	);
	expect(
		gradualEdge(
			{
				frames: Uint8Array.from([35, 38, 42, 44, 47, 49, 52, 57, 61, 65]),
				period: 1000 / rate,
			},
			0,
			1,
		),
	).toBe(true);
});

const video = {
	index: 0,
	codec_type: "video",
	codec_name: "h264",
	avg_frame_rate: "25/1",
	width: 1280,
	height: 720,
};
const probe = (audio = true) =>
	normalizeFileQcStructure(
		{
			format: { format_name: "mov", duration: "12" },
			streams: [
				video,
				...(audio
					? [
							{
								index: 1,
								codec_type: "audio",
								codec_name: "pcm_s16le",
								channels: 2,
								sample_rate: "48000",
							},
						]
					: []),
			],
		},
		{
			media: {
				track: [
					{ "@type": "General", Format: "MPEG-4" },
					{ "@type": "Video", Format: "AVC" },
					...(audio ? [{ "@type": "Audio", Format: "PCM" }] : []),
				],
			},
		},
	);

function scene(standardProfile: StandardFileQcProfile = "STANDARD_FULL_GUARD") {
	const parser = createFileQcParser({
		videoTracks: [0],
		audioTracks: [{ stream: 1, isDolbyE: false }],
		durationMs: 12000,
	});
	parser.writeProgress("out_time_us=12000000\nprogress=end\n");
	const analysis = parser.finish(),
		v = analysis.video[0],
		a = analysis.audio[0];
	if (!v || !a) throw new Error("Missing scene fixture");
	const luma = Uint8Array.from({ length: 300 }, (_, i) =>
		Math.min(116, 16 + Math.max(75 - i, i - 149, 0) * 5),
	);
	const motion = Uint8Array.from({ length: 300 }, (_, i) =>
		i > 75 && i < 150 ? 0 : 5,
	);
	const sound = new Uint8Array(120).fill(106);
	v.lumaMeter = { first: 0, step: 40, values: luma };
	v.motionMeter = { first: 0, step: 40, values: motion };
	v.black.push({ startMs: 3000, endMs: 6000 });
	v.freeze.push({ startMs: 3200, endMs: 6000 });
	a.observedEndMs = 12000;
	a.observedClock = { firstPts: 0, endPts: 576000, sampleRate: 48000 };
	a.soundMeter = { first: 100, step: 100, values: sound };
	const clock: FileQcVideoTimeline = {
		clock: "FILTER_PRESENTATION",
		streamIndex: 0,
		timeBase: { num: 1, den: 1000 },
		frameCount: 300,
		firstPts: 0,
		lastPts: 11960,
		cadenceTicks: 40,
	};
	const profile = qcProfileRulesSchema.parse({
		formatVersion: 1,
		standardProfile,
	});
	const evaluate = (
		overrides: Partial<Parameters<typeof evaluateFileQcSignals>[0]> = {},
	) =>
		evaluateFileQcSignals({
			structure: probe(),
			profile,
			analysis,
			requiresSignals: true,
			observedVideoTimeline: clock,
			artifactConstraints: [],
			direction: "INTAKE",
			signal: new AbortController().signal,
			...overrides,
		});
	return { v, a, clock, analysis, luma, motion, sound, profile, evaluate };
}
type Fixture = ReturnType<typeof scene>;
const decisions = (report: Awaited<ReturnType<Fixture["evaluate"]>>) =>
	report.findings
		.filter((f) =>
			["VIDEO_BLACK", "VIDEO_FREEZE", "AUDIO_SILENCE"].includes(f.ruleId),
		)
		.map((f) => f.severity);

describe("measured scene context", () => {
	it.each([
		"STANDARD_FULL_GUARD",
		"FULL_SIGNAL_REVIEW",
	] as const)("requires a two-sided sounded fade for Info under %s", async (profile) => {
		const { evaluate, v } = scene(profile);
		const report = await evaluate();
		expect(decisions(report)).toEqual(["INFO", "INFO"]);
		expect(
			report.findings.find((f) => f.ruleId === "VIDEO_BLACK"),
		).toMatchObject({
			startSec: 3,
			endSec: 6,
			measured: {
				sceneReview: "CINEMATIC_FADE",
				sceneEvidence: {
					continuousPts: true,
					fadeIn: true,
					fadeOut: true,
					sound: "PRESENT",
					overlapMs: 0,
				},
			},
		});
		expect(report.signalSummary?.sceneSignature).toBeDefined();
		expect(JSON.stringify(report.signalSummary)).not.toMatch(
			/lumaMeter|motionMeter|soundMeter/u,
		);
		v.freeze = [{ startMs: 3200, endMs: 6001 }];
		expect(decisions(await evaluate())).toEqual(["INFO", "ERROR"]);
	});
	it("recognizes an opening only with two measured rises and a subsecond limit", async () => {
		const { v, luma, sound, evaluate } = scene();
		v.freeze = [];
		v.black = [{ startMs: 0, endMs: 520 }];
		luma.set(
			Uint8Array.from({ length: 32 }, (_, i) =>
				Math.max(16, 34 + (i - 12) * 3),
			),
		);
		sound.set(
			[
				-121, -121, -121, -52, -51, -52, -52, -51, -51, -50, -49, -48, -48, -47,
			].map((x) => 128 + x),
		);
		expect(
			(await evaluate()).findings.find((f) => f.ruleId === "VIDEO_BLACK"),
		).toMatchObject({
			severity: "INFO",
			measured: {
				sceneReview: "OPENING_FADE",
				sceneEvidence: { soundFade: true },
			},
		});
		sound.fill(0);
		expect(decisions(await evaluate())).toEqual(["ERROR"]);
		sound.fill(106);
		expect(decisions(await evaluate())).toEqual(["WARN"]);
	});
	it("allows a smooth dip below -50 LUFS but preserves a quiet finding independently", async () => {
		const { a, sound, evaluate } = scene();
		sound.fill(66, 29, 59);
		sound.set(
			[
				-55, -57, -59, -61, -63, -65, -67, -69, -72, -75, -78, -81, -84, -87,
				-84, -70, -61, -55, -52, -50, -49, -47,
			].map((x) => 128 + x),
			44,
		);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO"]);
		a.silence.push({ startMs: 3000, endMs: 6000 });
		// Keep the recovery below the threshold until this silence ends.
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "WARN"]);
		sound.fill(0, 38, 58);
		const result = await evaluate();
		expect(decisions(result)).toEqual(["WARN", "WARN", "WARN"]);
		expect(
			result.findings.find((f) => f.ruleId === "VIDEO_FREEZE"),
		).toMatchObject({
			durationSec: 2.8,
			measured: { sceneEvidence: { overlapMs: 2800 } },
		});
	});
	it("retains review for a moving, low-level sound bed followed by resolved sound", async () => {
		const { a, motion, sound, evaluate } = scene();
		a.silence.push({ startMs: 8000, endMs: 10500 });
		motion.fill(0, 200, 265);
		for (let i = 201; i < 265; i += 15) motion[i] = 1;
		sound.set(
			[-56, -57, -57, -58, -58, -58, -59, -58, -57, -57, -56, -56].map(
				(x) => 128 + x,
			),
			67,
		);
		sound.fill(68, 79, 105);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "WARN"]);
		sound.fill(0, 67, 80);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "ERROR"]);
	});
	it.each([
		"abrupt",
		"one side",
	] as const)("retains an operator warning on %s cuts despite continuous clocks", async (kind) => {
		const { luma, evaluate } = scene();
		luma.fill(116, 0, 75);
		if (kind === "abrupt") luma.fill(116, 150);
		expect(decisions(await evaluate())).toEqual(["WARN", "WARN"]);
	});
	it("retains errors on abrupt black with silence and reviews coincident silence only with a measured fade and sound before and after", async () => {
		const { a, sound, luma, evaluate } = scene();
		a.silence.push({ startMs: 3000, endMs: 6000 });
		sound.fill(0, 33, 60);
		expect(decisions(await evaluate())).toEqual(["WARN", "WARN", "WARN"]);
		luma.fill(116, 0, 75);
		expect(decisions(await evaluate())).toEqual(["ERROR", "ERROR", "ERROR"]);
	});
	it("reviews quiet over moving picture but preserves tail loss, frozen picture and overlap errors", async () => {
		const { a, motion, sound, evaluate } = scene();
		a.silence.push({ startMs: 8000, endMs: 11000 });
		sound.fill(0, 83, 110);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "WARN"]);
		motion.fill(0);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "ERROR"]);
		motion.fill(5);
		sound.fill(0, 110);
		expect(decisions(await evaluate())).toEqual(["INFO", "INFO", "ERROR"]);
		a.silence = [{ startMs: 5500, endMs: 11000 }];
		expect(decisions(await evaluate())).toEqual(["ERROR", "ERROR", "ERROR"]);
	});
	it.each([
		[
			"unknown clock",
			(f: Fixture) => {
				f.clock.cadenceTicks = null;
			},
		],
		[
			"wrong media stream",
			(f: Fixture) => {
				f.clock.streamIndex = 7;
			},
		],
		[
			"sample count",
			(f: Fixture) => {
				f.v.lumaMeter = { first: 0, step: 40, values: f.luma.subarray(0, 299) };
			},
		],
		[
			"rate mismatch",
			(f: Fixture) => {
				f.clock.timeBase.den = 1001;
			},
		],
		[
			"one millisecond skew",
			(f: Fixture) => {
				f.v.black = [{ startMs: 3001, endMs: 6000 }];
			},
		],
		[
			"missing meter",
			(f: Fixture) => {
				f.v.lumaMeter = undefined;
			},
		],
		[
			"reversed clock",
			(f: Fixture) => {
				f.v.lumaMeter = { first: 0, step: -40, values: f.luma };
			},
		],
		[
			"undecodable",
			(f: Fixture) => {
				f.analysis.decodeErrors.count++;
			},
		],
		[
			"truncated",
			(f: Fixture) => {
				f.analysis.truncated.samples++;
			},
		],
		[
			"incomplete",
			(f: Fixture) => {
				f.analysis.completed = false;
			},
		],
		[
			"missing audio clock",
			(f: Fixture) => {
				f.a.observedClock = undefined;
			},
		],
		[
			"missing sound",
			(f: Fixture) => {
				f.a.soundMeter = undefined;
			},
		],
		[
			"one quiet integration",
			(f: Fixture) => {
				f.sound[44] = 78;
			},
		],
		[
			"custom severity",
			(f: Fixture) => {
				f.profile.rules.push({
					id: "VIDEO_BLACK",
					enabled: true,
					severity: "ERROR",
					thresholds: {},
				});
			},
		],
		[
			"custom threshold",
			(f: Fixture) => {
				f.profile.rules.push({
					id: "AUDIO_SILENCE",
					enabled: true,
					severity: "ERROR",
					thresholds: { minimumMs: 1000 },
				});
			},
		],
		[
			"ignore regions",
			(f: Fixture) => {
				f.profile.ignoreRegions.headSec = 1;
			},
		],
	] as const)("never softens observations with %s", async (_, change) => {
		const f = scene();
		change(f);
		expect(decisions(await f.evaluate())).toEqual(["ERROR", "ERROR"]);
	});
	it("does not inherit an intake inference in a strict or standalone output report", async () => {
		expect(decisions(await scene("STRICT_DUAL_FULL").evaluate())).toEqual([
			"ERROR",
			"ERROR",
		]);
		expect(
			decisions(
				await scene("FULL_SIGNAL_REVIEW").evaluate({ direction: "OUTPUT" }),
			),
		).toEqual(["ERROR", "ERROR"]);
	});
	it.each([
		[true, "ERROR", 0, false],
		[true, "FATAL", 0, false],
		[false, "ERROR", 0, true],
		[true, "WARN", 0, true],
		[true, "ERROR", 1, true],
	] as const)("requires an explicit, measured, binding video-only specification (%s, %s, %s)", async (requireMeasured, severity, eq, missing) => {
		const { evaluate } = scene("FULL_SIGNAL_REVIEW");
		const result = await evaluate({
			direction: "OUTPUT",
			structure: probe(false),
			referenceRequested: true,
			referenceAudioTracks: 1,
			artifactConstraints: [
				{
					id: "VIDEO_ONLY",
					requirement: "Video-only rendition",
					path: "container.audioStreamCount",
					expect: { eq },
					severity,
					requireMeasured,
				},
			],
		});
		expect(
			result.findings.some((f) => f.ruleId === "OUTPUT_AUDIO_MISSING"),
		).toBe(missing);
		if (!missing)
			expect(result.findings.some((f) => f.category === "ARTIFACT_SPEC")).toBe(
				false,
			);
	});
	it.each(
		[
			[
				{ "@type": "General" },
				{ "@type": "Video" },
				{ "@type": "Audio", Format: "AAC" },
			],
			[{ "@type": "General", AudioCount: "1" }, { "@type": "Video" }],
			[{ "@type": "General" }],
			[],
		].map((tracks) => ({ tracks })),
	)("rejects a disputed or incomplete video-only inventory %j", async ({
		tracks,
	}) => {
		const { evaluate } = scene("FULL_SIGNAL_REVIEW");
		const structure = normalizeFileQcStructure(
			{ format: { format_name: "mov", duration: "12" }, streams: [video] },
			{ media: { track: tracks } },
		);
		expect(structure.container.audioStreamCount).toBeUndefined();
		const result = await evaluate({
			direction: "OUTPUT",
			structure,
			referenceRequested: true,
			referenceAudioTracks: 1,
			artifactConstraints: [
				{
					id: "VIDEO_ONLY",
					requirement: "Video-only rendition",
					path: "container.audioStreamCount",
					expect: { eq: 0 },
					severity: "ERROR",
					requireMeasured: true,
				},
			],
		});
		expect(
			result.findings.some((f) => f.ruleId === "OUTPUT_AUDIO_MISSING"),
		).toBe(true);
		expect(result.findings.some((f) => f.category === "ARTIFACT_SPEC")).toBe(
			true,
		);
	});
	it("never measures zero audio from two empty inventories or cover art alone", () => {
		for (const streams of [
			[],
			[{ ...video, disposition: { attached_pic: 1 } }],
		]) {
			const structure = normalizeFileQcStructure(
				{ format: {}, streams },
				{
					media: {
						track: [
							{ "@type": "General" },
							...streams.map(() => ({ "@type": "Video" })),
						],
					},
				},
			);
			expect(structure.container.audioStreamCount).toBeUndefined();
		}
	});
	it("reports an output missing the source audio stream even when manually disabled", async () => {
		const { evaluate, profile } = scene("FULL_SIGNAL_REVIEW");
		profile.rules.push({
			id: "OUTPUT_AUDIO_MISSING",
			enabled: false,
			severity: "INFO",
			thresholds: {},
		});
		const report = await evaluate({
			structure: probe(false),
			direction: "OUTPUT",
			referenceRequested: true,
			referenceAudioTracks: 1,
		});
		expect(report.findings).toContainEqual(
			expect.objectContaining({
				ruleId: "OUTPUT_AUDIO_MISSING",
				severity: "ERROR",
			}),
		);
	});
});

it("rejects missing, duplicated, reordered and mixed-instance FFmpeg metadata", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 118 }),
			fc.constantFrom("gap", "duplicate", "instance", "clock"),
			(at, kind) => {
				const meter = createLumaMeter();
				for (let i = 0; i < 120; i++) {
					if (i === at && kind === "gap") continue;
					const pointer = i === at && kind === "instance" ? "0x1" : "0x2";
					meter.observe(
						pointer,
						`frame:${i} pts:${i * 40 + Number(i === at && kind === "clock")} pts_time:${i / 25}`,
					);
					meter.observe(pointer, "lavfi.signalstats.YAVG=28.1");
					if (i === at && kind === "duplicate")
						meter.observe(pointer, "lavfi.signalstats.YAVG=28.1");
				}
				expect(meter.finish()).toBeUndefined();
			},
		),
		{ numRuns: 200, seed: 6085 },
	);
});

it("requires each EBU window and the terminal count before trusting sound", () => {
	const meter = createSoundMeter();
	for (let i = 1; i <= 120; i++) meter.observe(i * 100, -2300);
	expect(meter.finish(120)?.values.length).toBe(120);
	expect(meter.finish(121)).toBeUndefined();
	meter.observe(12200, -2300);
	expect(meter.finish(121)).toBeUndefined();
});

function bedScene(
	kind: "quiet" | "black" | "fade",
	name?: StandardFileQcProfile,
) {
	const source = scene(name);
	const { v, a, sound, luma, evaluate } = source;
	const structure = probe();
	if (!structure.audio[0]) throw Error("Missing audio stream");
	structure.audio[0].channelLayout = "stereo";
	const values = new Int16Array(120).fill(-2100);
	a.stereoBed = { firstEndMs: 100, values };
	if (kind === "quiet") {
		v.black = [];
		v.freeze = [];
		a.silence.push({ startMs: 8000, endMs: 11000 });
		sound.fill(66, 79, 110);
		sound.set([64, 62, 61, 62, 64], 86);
		values.fill(-6000, 80, 110);
	} else if (kind === "black") {
		v.black = [{ startMs: 3000, endMs: 3800 }];
		v.freeze = [];
		luma.fill(116);
		luma.fill(19, 75, 95);
		luma.set([103, 88, 63, 32], 71);
		sound.set([109, 112, 114, 116, 117, 116, 115, 114, 113, 111, 109], 29);
	} else {
		a.silence.push({ startMs: 3000, endMs: 6000 });
		sound.fill(66, 29, 59);
		sound.set(
			[
				-55, -57, -59, -61, -63, -65, -67, -69, -72, -75, -78, -81, -84, -87,
				-84, -70, -61, -55, -52, -50, -49, -47,
			].map((x) => 128 + x),
			44,
		);
		values.fill(-8000, 30, 60);
	}
	const run = (opts: Parameters<typeof evaluate>[0] = {}) =>
		evaluate({ structure, ...opts });
	return { ...source, values, structure, run };
}

describe("standard intake scene evidence", () => {
	it("keeps the measured interval but distinguishes a changing low-level bed from a mute", async () => {
		const { run } = bedScene("quiet");
		const report = await run();
		expect(
			report.findings.find((f) => f.ruleId === "AUDIO_SILENCE"),
		).toMatchObject({
			severity: "INFO",
			startSec: 8,
			endSec: 11,
			measured: {
				sceneReview: "LOW_LEVEL_AUDIO",
				sceneEvidence: {
					sound: "PRESENT",
					stereoFloorCentiDbTp: -6000,
					levelSpanLu: 5,
					pairedFade: false,
				},
			},
		});
		expect(JSON.stringify(report.signalSummary)).not.toMatch(
			/stereoBed|soundMeter/u,
		);
	});
	it("requires uninterrupted L/R evidence in every intersecting block, even at partial boundaries", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 79, max: 110 }),
				fc.integer({ min: -32768, max: -7501 }),
				async (i, floor) => {
					const { a, values, run } = bedScene("quiet");
					a.silence[0] = { startMs: 7999, endMs: 11001 };
					expect(decisions(await run())).toEqual(["INFO"]);
					values[i] = floor;
					expect(decisions(await run())).toEqual(["WARN"]);
				},
			),
			{ numRuns: 64 },
		);
	});
	it("withholds the note on missing, misaligned, flat, or ambiguous observations", async () => {
		const { a, sound, run, structure, clock } = bedScene("quiet");
		const bed = a.stereoBed;
		if (!bed) throw Error("Missing bed");
		delete a.stereoBed;
		expect(decisions(await run())).toEqual(["WARN"]);
		a.stereoBed = { ...bed, firstEndMs: 200 };
		expect(decisions(await run())).toEqual(["WARN"]);
		a.stereoBed = { ...bed, values: bed.values.slice(1) };
		expect(decisions(await run())).toEqual(["WARN"]);
		a.stereoBed = bed;
		expect(
			decisions(
				await run({ observedVideoTimeline: { ...clock, cadenceTicks: null } }),
			),
		).toEqual(["ERROR"]);
		expect(decisions(await run({ structure: probe() }))).toEqual(["WARN"]);
		if (!structure.audio[0]) throw Error("Missing audio stream");
		structure.audio[0].sampleRate = 44100;
		expect(decisions(await run())).toEqual(["WARN"]);
		structure.audio[0].sampleRate = 48000;
		sound.fill(66, 79, 110);
		expect(decisions(await run())).toEqual(["WARN"]);
	});
	it("requires the verified acoustic fade for the deeper floor", async () => {
		const { run, sound, values } = bedScene("fade");
		const report = await run();
		expect(decisions(report)).toEqual(["INFO", "INFO", "INFO"]);
		expect(
			report.findings.find((f) => f.ruleId === "VIDEO_BLACK")?.measured,
		).toMatchObject({
			sceneReview: "CINEMATIC_FADE",
			sceneEvidence: { sound: "PRESENT", lowLevelOverlap: true },
		});
		values[49] = -32768;
		expect(decisions(await run())).toEqual(["INFO", "INFO", "WARN"]);
		values[49] = -8000;
		sound.fill(66, 29, 59);
		sound.set([63, 61, 64], 42);
		expect(decisions(await run())).toEqual(["WARN", "WARN", "WARN"]);
	});
	it("requires both an actual visual ramp and a localized audio accent for a short transition", async () => {
		const { run, v, luma, values, sound } = bedScene("black");
		const report = await run();
		expect(
			report.findings.find((f) => f.ruleId === "VIDEO_BLACK"),
		).toMatchObject({
			severity: "INFO",
			measured: {
				sceneReview: "SOUNDED_TRANSITION",
				sceneEvidence: {
					audioAccent: true,
					visualRamp: true,
					continuousPts: true,
				},
			},
		});
		expect(report.signalSummary?.sceneSignature).toMatchObject({ fades: "-" });
		v.freeze.push({ startMs: 2500, endMs: 3500 });
		expect(decisions(await run())[0]).not.toBe("INFO");
		v.freeze = [];
		values[32] = -32768;
		expect(decisions(await run())).toEqual(["WARN"]);
		values[32] = -2100;
		luma.fill(116, 71, 75);
		expect(decisions(await run())).toEqual(["WARN"]);
		luma.set([103, 88, 63, 32], 71);
		sound.fill(106);
		expect(decisions(await run())).toEqual(["WARN"]);
	});
	it.each([
		"quiet",
		"black",
	] as const)("preserves stronger settings, references and outputs for %s", async (kind) => {
		for (const [p, level] of [
			["FULL_SIGNAL_REVIEW", "WARN"],
			["STRICT_DUAL_FULL", "ERROR"],
		] as const)
			expect(decisions(await bedScene(kind, p).run())).toEqual([level]);
		const { run, profile } = bedScene(kind);
		expect(decisions(await run({ referenceRequested: true }))).toEqual([
			"WARN",
		]);
		expect(decisions(await run({ direction: "OUTPUT" }))).toEqual(["ERROR"]);
		expect(decisions(await run({ requiresSignals: false }))).toEqual(["WARN"]);
		profile.rules.push({
			id: "AUDIO_TRUE_PEAK",
			enabled: true,
			severity: "WARN",
			thresholds: { maximumCentiDbTp: -100 },
		});
		expect(decisions(await run())).toEqual(["WARN"]);
	});
});
