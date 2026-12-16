import fc from "fast-check";
import { expect, it } from "vitest";
import { createFileQcParser } from "../parser";
import { measurement } from "./math";
import { ShadowSession } from "./session";
import { type TrackSpec, WireTrack } from "./wire";

// Rev 4 §4.2 reference vectors. B2 is an independent 5.1 track.
const [
	videoInit,
	black,
	videoDone,
	audioInit,
	low,
	audioDone,
	surroundInit,
	mute,
	drop,
	surroundDone,
] = [
	"vqc_init ver=1 stream=0 cfg=a1b2c3d4 w=32 h=16 depth=8 range=mpeg trc=bt709 inferred=0 tb=1/24000",
	"vqc_black seq=0 cfg=a1b2c3d4 start_pts=240000 end_pts=294000 tb=1/24000 close=frame frames=54 sub_ppm=0 legal_ppm=1000000 near_ppm=0 ent_milli=0 bc_milli=1000 gdiff_milli=228 pre_u=idx pre_s=1 pre_n=8 pre_sx=28 pre_sxx=140 pre_sy=2395 pre_syy=992215 pre_sxy=4988 pre_y0=594 pre_yn=36 pre_ya=0 pre_mono=1000 pre_adj=1 pre_det=0 pre_dur_us=291667 post_u=idx post_s=1 post_n=8 post_sx=28 post_sxx=140 post_sy=2395 post_syy=992215 post_sxy=11777 post_y0=36 post_yn=594 post_ya=0 post_mono=1000 post_adj=1 post_det=0 post_dur_us=291667",
	"vqc_done ver=1 stream=0 cfg=a1b2c3d4 ok=1 reason=none first_pts=0 end_pts=312000 tb=1/24000 frames=312 emitted=1 c_dropped=0 clock_anom=0 color_chg=0",
	"aqc_init ver=1 stream=1 cfg=e5f60718 ch=1 layout=mono sr=48000 fft=1024 hop=512 low_min_ms=2000",
	"aqc_low seq=0 origin_pts=12 start_s=483840 end_s=582144 sr=48000 close=frame hops=192 zero_s=0 sub_s=0 floor_st=ok floor_pre=-3284 floor_in=-3284 rms_in=-5600 hum=none pre_n=13 pre_sx=78 pre_sxx=650 pre_sy=107380 pre_syy=893529000 pre_sxy=609700 pre_y0=9400 pre_yn=7120 pre_ya=6400 pre_ya_inf=0 pre_mono=1000 pre_adj=1 pre_dur_us=128000 post_n=13 post_sx=78 post_sxx=650 post_sy=107380 post_syy=893529000 post_sxy=678860 post_y0=7120 post_yn=9400 post_ya=6400 post_ya_inf=0 post_mono=1000 post_adj=1 post_dur_us=128000",
	"aqc_done ver=1 stream=1 cfg=e5f60718 ok=1 reason=none origin_pts=12 end_pts=599564 sr=48000 samples=599552 total_zero_s=0 emitted=1 c_dropped=0 nonfinite=0 clock_anom=0",
	"aqc_init ver=1 stream=1 cfg=b7c8d9e0 ch=6 layout=5.1 sr=48000 fft=1024 hop=512 low_min_ms=2000",
	"aqc_mute seq=0 origin_pts=12 start_s=960 end_s=3360 sr=48000 close=frame zero_s=2400 sub_s=0 pre_rms=-2200 step_drop=1 ar_st=ok ar_spike=9116 ar_clamped=0",
	"aqc_ch_drop seq=1 origin_pts=12 start_s=24000 end_s=120000 sr=48000 close=frame ch=2 role=FC ref_role=FL_FR win_cnt=19 rms_ch=-inf rms_ref=-1950 zero_s=96000",
	"aqc_done ver=1 stream=1 cfg=b7c8d9e0 ok=1 reason=none origin_pts=12 end_pts=240012 sr=48000 samples=240000 total_zero_s=2400 emitted=2 c_dropped=0 nonfinite=0 clock_anom=0",
] as const;
const mono: TrackSpec = {
	detector: "AUDIOQC",
	streamIndex: 1,
	tag: "a9000",
	channels: 1,
	layout: "mono",
	sr: 48000,
};
const video: TrackSpec = { detector: "VIDEOQC", streamIndex: 0, tag: "v9" };
const surround: TrackSpec = { ...mono, channels: 6, layout: "5.1" };
function parse(spec: TrackSpec, ...rows: string[]) {
	const track = new WireTrack(spec);
	for (const row of rows) track.observe("0x1", row);
	return track;
}
it("reconstructs exact pre/post regressions and keeps distinct 5.1 phenomena", () => {
	for (const track of [
		parse(video, videoInit, black, videoDone),
		parse(mono, audioInit, low, audioDone),
	]) {
		expect(track.reason).toBeNull();
		expect(track.events).toMatchObject([
			{ preClass: "FADE", postClass: "FADE", missingFeatures: [] },
		]);
		expect(track.done).not.toBeNull();
	}
	const t = parse(surround, surroundInit, mute, drop, surroundDone);
	expect(t.reason).toBeNull();
	expect(t.events).toMatchObject([
		{ ar_spike: "9116" },
		{ role: "FC", win_cnt: "19" },
	]);
	expect(t.spans).toHaveLength(0);
});

it("rejects range, count, clock and config contradictions and pointer changes", () => {
	for (const [init, record, last] of [
		[videoInit, black, videoDone.replace("c_dropped=0", "c_dropped=1")],
		[videoInit, black.replace("seq=0", "seq=1"), videoDone],
		[videoInit, black.replace("post_n=8", "post_n=0"), videoDone],
		[videoInit, black.replace("end_pts=294000", "end_pts=312001"), videoDone],
		[
			videoInit,
			black.replace("pre_dur_us=291667", "pre_dur_us=120000"),
			videoDone,
		],
		[videoInit, black, videoDone.replace("color_chg=0", "color_chg=1")],
		[videoInit, black, videoDone.replace("clock_anom=0", "clock_anom=1")],
		[videoInit, black, videoDone.replace("emitted=1", "emitted=0")],
		[videoInit, black, videoDone.replace("a1b2c3d4", "bbbbbbbb")],
	] as const)
		expect(parse(video, init, record, last).reason).not.toBeNull();
	const t = parse(mono, audioInit);
	t.observe("0x2", low);
	expect(t.reason).toBe("invalid_record");
	for (const [init, record, last] of [
		[audioInit, low, audioDone.replace("nonfinite=0", "nonfinite=1")],
		[audioInit, low.replace("hops=192", "hops=193"), audioDone],
		[audioInit, low.replace("origin_pts=12", "origin_pts=-12"), audioDone],
		[audioInit, low, audioDone.replace("end_pts=599564", "end_pts=599563")],
		[
			audioInit,
			low,
			audioDone.replace("total_zero_s=0", "total_zero_s=599553"),
		],
		[audioInit.replace("layout=mono", "layout=stereo"), low, audioDone],
	] as const)
		expect(parse(mono, init, record, last).reason).not.toBeNull();
	fc.assert(
		fc.property(fc.integer({ min: 2310, max: 2450 }), (n) => {
			const row = mute
				.replace("end_s=3360", `end_s=${960 + n}`)
				.replace("zero_s=2400", `zero_s=${n}`);
			expect(!parse(surround, surroundInit, row).reason).toBe(n >= 2400);
		}),
	);
});
it.each([
	[0, "COMPLETE", 0],
	[3200, "COMPLETE", 0],
	[3500, "TRUNCATED_AT_CAP", 0],
	[3500, "INVALID_OR_INCOMPLETE", 1],
] as const)("counts %i events without masking a late clock fault (%s)", (count, state, fault) => {
	const track = parse(surround, surroundInit);
	const emitted = Math.min(3200, count);
	for (let i = 0; i < emitted; i++)
		track.observe(
			"0x1",
			mute
				.replace("seq=0", `seq=${i}`)
				.replace("start_s=960", `start_s=${3000 * i}`)
				.replace("end_s=3360", `end_s=${3000 * i + 2400}`),
		);
	track.observe(
		"0x1",
		surroundDone
			.replace("240012", "12000012")
			.replace("samples=240000", "samples=12000000")
			.replace("total_zero_s=2400", `total_zero_s=${count * 2400}`)
			.replace("emitted=2", `emitted=${emitted}`)
			.replace("c_dropped=0", `c_dropped=${count - emitted}`)
			.replace("clock_anom=0", `clock_anom=${fault}`),
	);
	expect(measurement(!!track.reason, track.cDropped)).toBe(state);
});

const suffix = "01".repeat(16);
const tag = `[audioqc@a9000_${suffix} @ 0x123] [info] `;
const ebu = `[ebur128@a0_${suffix} @ 0x111] [info] `;
const summary =
	ebu +
	"t: 0.1 TARGET:-23 LUFS M:-20.100 S:-26.100 I:-26.100 LUFS\n" +
	ebu +
	"Summary:\n\n  Integrated loudness:\n    I:         -26.1 LUFS\n    Threshold: -35.0 LUFS\n\n  Loudness range:\n    LRA:        1.1 LU\n    Threshold: -45.0 LUFS\n    LRA low:   -26.0 LUFS\n    LRA high:  -24.9 LUFS\n\n  True peak:\n    Peak:      -11.9 dBFS\n\n  File QC windows: 1\n";
function stream(
	log: string,
	widths: number[],
	enabled = true,
	completed = true,
) {
	const shadow = enabled
		? new ShadowSession({
				ffmpegVersion: "fileqc17",
				suffix,
				tracks: [mono],
				minimumBlackMs: 500,
				minimumSilenceMs: 2000,
				captureAudioClock: false,
				loudness: true,
			})
		: undefined;
	const parser = createFileQcParser({
		shadow,
		durationMs: 6000,
		audioTracks: [{ stream: 1, isDolbyE: false }],
		videoTracks: [],
		filterInstanceSuffix: suffix,
		loudnessStreams: [1],
		loudnessTimeSeries: true,
	});
	const bytes = Buffer.from(log);
	for (let i = 0, j = 0; i < bytes.length; j++) {
		const end = i + (widths[j % widths.length] ?? 1);
		parser.writeStderr(bytes.subarray(i, end));
		i = end;
	}
	parser.writeProgress("out_time_us=6000000\nprogress=end\n");
	const result = parser.finish({ completed });
	return { result, shadow };
}
it("routes overlong and interrupted shadow records before mutating v2 summaries, across chunk boundaries", async () => {
	const base = stream(summary, [9999], false).result;
	expect(base.audio[0]?.loudness?.integratedCentiLufs).toBe(-2610);
	const oversized = `${tag + "a".repeat(8193)}\n`;
	const injected = summary.replace(
		"    LRA:",
		`${tag}\n${tag}${audioInit}\n${oversized}    LRA:`,
	);
	const mixed = injected.replaceAll("\n", "\r\n");
	expect(stream(mixed, [1]).result).toStrictEqual(base);
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 1, max: 9000 }), {
				minLength: 1,
				maxLength: 10,
			}),
			(widths) => {
				expect(stream(mixed, widths).result).toStrictEqual(base);
			},
		),
		{ numRuns: 60 },
	);
	expect(
		stream(`${summary + "a".repeat(8200)}\n`, [7]).result.truncated.stderrLines,
	).toBe(1);
	for (const [input, reason] of [
		[mixed, "overlong_line"],
		[`${summary + tag + audioInit}\n`, "incomplete_receipt"],
		[`${tag + audioInit}\n${tag}${audioDone}`, "invalid_line"],
	] as const) {
		const { result, shadow } = stream(input, [1, 10, 2]);
		const stored = await shadow?.build(result, null);
		expect(stored).toMatchObject({
			overallStatus: "INVALID_OR_INCOMPLETE",
			receiptsJson: { streams: [{ reason }] },
			reconciliationJson: { streams: [{ unevaluableStreams: 1 }] },
		});
	}
});

it("preserves the active stats block and failure receipt even if the native filter degraded", async () => {
	const stats = `[astats@a0_${suffix} @ 0x121] [info] `;
	const base = `${summary + stats}Overall\n${stats}Number of samples: 4800\n${stats}Number of NaNs: 0\n${stats}Number of Infs: 0\n`;
	const mixed = base.replace(
		"Overall\n",
		`Overall\n${tag}${audioInit}\n${tag}${audioDone.replace("ok=1 reason=none", "ok=0 reason=clock_discontinuity")}\n`,
	);
	const { shadow, result } = stream(mixed, [1]);
	expect(result).toStrictEqual(stream(base, [20000], false).result);
	expect(result.audio[0]?.overall?.sampleCount).toBe(4800);
	expect((await shadow?.build(result, null))?.receiptsJson).toMatchObject({
		streams: [{ reason: "clock_discontinuity", done: { ok: "0" } }],
	});
});

it("requires a full window trace, valid summary and completed process", async () => {
	const frame = summary.slice(0, summary.indexOf("\n") + 1),
		block = summary
			.slice(frame.length)
			.replace("File QC windows: 1", "File QC windows: 30");
	const data = Array.from({ length: 30 }, (_, i) =>
		frame.replace("0.1", String((i + 1) / 10)),
	).join("");
	const astats = `[astats@a0_${suffix} @ 0x121] [info] `;
	const prefix = `${astats}Overall\n${astats}Number of samples: 144000\n`;
	for (const [input, completed, status] of [
		[data + block, true, "MEASURED"],
		[
			frame.replace("S:-26.100", "S:oops") + data + block,
			true,
			"LOG_INCOMPLETE",
		],
		[data + block + block, true, "LOG_INCOMPLETE"],
		[data + block, false, "LOG_INCOMPLETE"],
	] as const) {
		const { shadow, result } = stream(prefix + input, [25], true, completed);
		const stored = await shadow?.build(result, null);
		expect(stored?.receiptsJson).toMatchObject({
			streams: [{ shortTerm: { status } }],
		});
	}
});

it("rejects partial astats and fractional overall nonfinite counters as digital-zero proof", async () => {
	for (const partial of [true, false]) {
		const shadow = new ShadowSession({
			ffmpegVersion: "fileqc17",
			suffix,
			tracks: [mono],
			minimumBlackMs: 500,
			minimumSilenceMs: 2000,
			captureAudioClock: true,
			loudness: false,
		});
		const parser = createFileQcParser({
			shadow,
			durationMs: 3000,
			audioTracks: [{ stream: 1, isDolbyE: false }],
			videoTracks: [],
			filterInstanceSuffix: suffix,
		});
		const done = audioDone
			.replace("origin_pts=12", "origin_pts=0")
			.replace("end_pts=599564", "end_pts=144000")
			.replace("samples=599552", "samples=144000")
			.replace("emitted=1", "emitted=0");
		const stats = `[astats@a0_${suffix} @ 0x123] [info] `;
		parser.writeStderr(
			`${tag + audioInit}\n${tag}${partial ? done : done.replace("ok=1 reason=none", "ok=0 reason=nonfinite").replace("nonfinite=0", "nonfinite=1")}\n${stats}Channel: 1\n${stats}Number of NaNs: ${partial ? "0" : "1"}\n${stats}Overall\n${stats}Number of samples: ${partial ? 48000 : 144000}\n${stats}Peak level dB: -inf\n${stats}Number of NaNs: ${partial ? 0 : 0.5}\n`,
		);
		parser.writeProgress("out_time_us=3000000\nprogress=end\n");
		const result = parser.finish();
		const a = result.audio[0];
		if (!a) throw Error("missing track");
		a.observedClock = { sampleRate: 48000, firstPts: 0, endPts: 144000 };
		expect((await shadow.build(result, null)).receiptsJson).toMatchObject({
			streams: [{ allDigitalZero: "UNKNOWN", status: "INVALID_OR_INCOMPLETE" }],
		});
	}
});

it("retains comparison for a complete track if only its neighbor lost silence intervals", async () => {
	const shadow = new ShadowSession({
		ffmpegVersion: "fileqc17",
		suffix,
		tracks: [mono, { ...mono, tag: "a9001", streamIndex: 2 }],
		minimumBlackMs: 500,
		minimumSilenceMs: 3000,
		captureAudioClock: false,
		loudness: false,
	});
	const parser = createFileQcParser({
		shadow,
		durationMs: 15000,
		audioTracks: [1, 2].map((stream) => ({ stream, isDolbyE: false })),
		videoTracks: [],
		filterInstanceSuffix: suffix,
		limits: { intervals: 1 },
	});
	for (let i = 0; i < 2; i++) {
		const stats = `[astats@a${i}_${suffix} @ 0x123] [info] `;
		const marks = tag.replace("a9000", `a900${i}`);
		const log = `${marks + audioInit}\n${marks}${low}\n${marks}${audioDone}\n`;
		parser.writeStderr(
			`${log.replaceAll("stream=1", `stream=${1 + i}`) + stats}Overall\n${stats}Number of samples: 599552\n`,
		);
	}
	const detect = `[silencedetect@a1_${suffix} @ 0x123] [info] `;
	parser.writeStderr(
		`${detect}silence_start: 0\n${detect}silence_end: 4 | silence_duration: 4\n${detect}silence_start: 5\n${detect}silence_end: 9 | silence_duration: 4\n`,
	);
	parser.writeProgress("out_time_us=15000000\nprogress=end\n");
	const result = parser.finish();
	expect(result.truncated.intervals).toBe(1);
	expect((await shadow.build(result, null)).reconciliationJson).toMatchObject({
		streams: [
			{ streamIndex: 1, v2Count: 0, conserved: true, reconcileMinMs: 3000 },
			{
				streamIndex: 2,
				v2Count: null,
				unevaluableStreams: 1,
				reconcileMinMs: 3000,
			},
		],
	});
});

it("keeps a known v2 black count on shadow failure and withholds an incomplete count", async () => {
	for (const completed of [true, false]) {
		const shadow = new ShadowSession({
			ffmpegVersion: "fileqc17",
			suffix,
			tracks: [video],
			minimumBlackMs: 500,
			minimumSilenceMs: 2000,
			captureAudioClock: false,
			loudness: false,
		});
		const parser = createFileQcParser({
			shadow,
			durationMs: 10000,
			videoTracks: [0],
			audioTracks: [],
			filterInstanceSuffix: suffix,
			requireExactVideoEnd: true,
		});
		parser.writeStderr(
			"[blackdetect@v0_" +
				suffix +
				" @ 0x11] [info] black_start_pts:1200 black_end_pts:3800 tb=1/1000\n[tpad@v0_" +
				suffix +
				" @ 0x12] [info] Decoded video frame end: pts=10000 tb=1/1000\n",
		);
		parser.writeProgress("out_time_us=10000000\nprogress=end\n");
		const analysis = parser.finish({ completed });
		if (completed) expect(analysis.video[0]?.black).toHaveLength(1);
		const stored = await shadow.build(analysis, null);
		expect(stored).toMatchObject({
			overallStatus: "INVALID_OR_INCOMPLETE",
			reconciliationJson: {
				streams: [{ unevaluableStreams: 1, v2Count: completed ? 1 : null }],
			},
		});
	}
});

it("requires explicit zero nonfinite counters for the astats fallback", async () => {
	const stats = `[astats@a0_${suffix} @ 0x123] [info] `;
	for (const [nan, expected] of [
		["0", "TRUE"],
		["0.5", "UNKNOWN"],
		["1", "UNKNOWN"],
		["", "UNKNOWN"],
	] as const) {
		const { shadow, result } = stream(
			summary +
				stats +
				"Overall\n" +
				stats +
				"Number of samples: 4800\n" +
				stats +
				"Peak level dB: -inf\n" +
				stats +
				"Number of Infs: 0\n" +
				stats +
				"Number of NaNs: " +
				nan +
				"\n",
			[512],
		);
		expect(result.completed).toBe(true);
		const a = result.audio[0];
		if (!a) throw Error("missing track");
		a.observedClock = { sampleRate: 48000, firstPts: 0, endPts: 4800 };
		expect((await shadow?.build(result, null))?.receiptsJson).toMatchObject({
			streams: [{ allDigitalZero: expected }],
		});
	}
});
it("never counts a span whose edge validation failed", () => {
	for (const track of [
		parse(video, videoInit, black.replace("post_n=8", "post_n=0")),
		parse(mono, audioInit, low.replace("post_n=13", "post_n=0")),
	]) {
		expect(track.reason).toBe("invalid_record");
		expect(track.events).toHaveLength(0);
		expect(track.spans).toHaveLength(0);
	}
});
it("keeps the final v2 count when short black spans exhaust only comparison storage", async () => {
	const shadow = new ShadowSession({
		ffmpegVersion: "fileqc17",
		suffix,
		tracks: [video],
		minimumBlackMs: 500,
		minimumSilenceMs: 2000,
		captureAudioClock: false,
		loudness: false,
	});
	const parser = createFileQcParser({
		shadow,
		durationMs: 10000,
		videoTracks: [0],
		audioTracks: [],
		minimumBlackMs: 500,
		filterInstanceSuffix: suffix,
		requireExactVideoEnd: true,
	});
	const blackRow = (start: number, end: number) =>
		`[blackdetect@v0_${suffix} @ 0x11] [info] black_start_pts:${start} black_end_pts:${end} tb=1/1000\n`;
	for (let i = 0; i < 3201; i++) parser.writeStderr(blackRow(2 * i, 2 * i + 1));
	parser.writeStderr(
		blackRow(7000, 8000) +
			`[tpad@v0_${suffix} @ 0x12] [info] Decoded video frame end: pts=10000 tb=1/1000\n`,
	);
	parser.writeProgress("out_time_us=10000000\nprogress=end\n");
	const analysis = parser.finish();
	expect(analysis.video[0]?.black).toHaveLength(1);
	const stored = await shadow.build(analysis, null);
	expect(stored.reconciliationJson).toMatchObject({
		streams: [{ unevaluableStreams: 1, v2Count: 1 }],
	});
});
