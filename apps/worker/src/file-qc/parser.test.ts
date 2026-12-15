import { describe, expect, it } from "vitest";
import {
	assessFileQcTelecine,
	checkFileQcFieldOrderAgreement,
	createFileQcParser,
	type FileQcIdetCounts,
	type FileQcParserEvent,
	inferFileQcScanOrder,
	leanFileQcSignals,
} from "./parser";

function row(instance: string, message: string, address = "0x111"): string {
	return `[${instance} @ ${address}] [info] ${message}\n`;
}

function idet(instance: string, counts: FileQcIdetCounts, address = "0x111") {
	return [
		row(
			instance,
			`Repeated Fields: Neither: ${counts.repeatNeither} Top: ${counts.repeatTop} Bottom: ${counts.repeatBottom}`,
			address,
		),
		row(
			instance,
			"Single frame detection: TFF: 1000 BFF: 0 Progressive: 0 Undetermined: 0",
			address,
		),
		row(
			instance,
			`Multi frame detection: TFF: ${counts.tff} BFF: ${counts.bff} Progressive: ${counts.progressive} Undetermined: ${counts.undetermined}`,
			address,
		),
	].join("");
}

const ZERO: FileQcIdetCounts = {
	tff: 0,
	bff: 0,
	progressive: 0,
	undetermined: 0,
	repeatNeither: 0,
	repeatTop: 0,
	repeatBottom: 0,
};

const tracks = {
	durationMs: 6000,
	minimumFreezeMs: 1,
	audioTracks: [
		{ stream: 7, isDolbyE: false },
		{ stream: 2, isDolbyE: true },
		{ stream: 4, isDolbyE: false },
	],
	videoTracks: [0],
};

describe("streaming File QC observations", () => {
	it("retains a complete audio clock only from unique first and EOF receipts for that track", () => {
		const filterInstanceSuffix = "01".repeat(16);
		const first = row(
			`ashowinfo@a0_${filterInstanceSuffix}`,
			"n:0 pts:17640 pts_time:0.4 fmt:s16 channels:1 chlayout:mono rate:44100 nb_samples:1024 checksum:00000000 plane_checksums: [ 00000000 ]",
		);
		const end = `ametadata@a0_${filterInstanceSuffix}`;
		const header = row(end, "frame:0 pts:149940 pts_time:3.4");
		const marker = row(end, "bitovp.qc.eof=yes");
		const measured = { firstPts: 17_640, endPts: 149_940, sampleRate: 44_100 };
		for (const [trace, completed, terminal, expected] of [
			[first + header + marker, true, true, measured],
			[header + marker, true, true, undefined],
			[first + header, true, true, undefined],
			[first + first + header + marker, true, true, undefined],
			[first + header + marker + marker, true, true, undefined],
			[
				first + header + row(end, "bitovp.qc.eof=yes", "0x222"),
				true,
				true,
				undefined,
			],
			[first + header + marker, false, true, undefined],
			[first + header + marker, true, false, undefined],
		] as const) {
			const parser = createFileQcParser({
				durationMs: 4_000,
				captureAudioClock: true,
				filterInstanceSuffix,
				audioTracks: [
					{ stream: 5, isDolbyE: false },
					{ stream: 9, isDolbyE: false },
				],
				videoTracks: [],
			});
			parser.writeStderr(trace);
			if (terminal) parser.writeProgress("out_time_us=4000000\nprogress=end\n");
			const { audio } = parser.finish({ completed });
			expect(audio.map(({ observedClock }) => observedClock)).toEqual([
				expected,
				undefined,
			]);
		}
	});

	it("accepts only matching named instances and keeps logical stream ordinals", () => {
		const filterInstanceSuffix = "01".repeat(16);
		const otherSuffix = "23".repeat(16);
		const parser = createFileQcParser({ ...tracks, filterInstanceSuffix });
		parser.writeStderr(
			[
				row(`freezedetect@v0_${otherSuffix}`, "freeze_start: 1"),
				row("blackdetect@v0", "black_start:1 black_end:2 black_duration:1"),
				row(`freezedetect@v0_${filterInstanceSuffix}`, "freeze_start: 2"),
				row(
					`metadata@v0_${filterInstanceSuffix}`,
					"frame:0 pts:5000 pts_time:5",
				),
				row(`metadata@v0_${filterInstanceSuffix}`, "bitovp.qc.eof=yes"),
				row(`metadata@v0_${otherSuffix}`, "frame:0 pts:3000 pts_time:3"),
				row(`metadata@v0_${otherSuffix}`, "bitovp.qc.eof=yes"),
				row("silencedetect@a1", "silence_start: 1"),
				row(`silencedetect@a1_${filterInstanceSuffix}`, "silence_start: 3"),
				row(`silencedetect@a1_${otherSuffix}`, "silence_end: 4"),
				row(`silencedetect@a1_${filterInstanceSuffix}`, "silence_end: 5"),
			].join(""),
		);
		const result = leanFileQcSignals(parser.finish());
		expect(result.video[0]).toMatchObject({
			stream: 0,
			freeze: [{ startMs: 2000, endMs: 5000 }],
			black: [],
		});
		expect(result.audio[2]).toMatchObject({
			track: { stream: 4 },
			silence: [{ startMs: 3000, endMs: 5000 }],
		});
	});

	it("exposes transient stereo blocks only for completed single-track scene scans", () => {
		const trace =
			row(
				"ebur128@a0",
				"t:0.1 M:-20.1 S:-26.1 I:-26.1 LUFS FTPK: -1.0 -3.0 dBFS TPK: -1.0 -3.0 dBFS",
			) +
			row("ametadata@a0", "frame:0 pts:4800 pts_time:0.1") +
			row("ametadata@a0", "bitovp.qc.eof=yes") +
			row("ebur128@a0", "Summary:") +
			"\n  Integrated loudness:\n    I: -26.1 LUFS\n    Threshold: -35.0 LUFS\n\n" +
			"  Loudness range:\n    LRA: 1.1 LU\n    Threshold: -45.0 LUFS\n" +
			"    LRA low: -26.0 LUFS\n    LRA high: -24.9 LUFS\n\n" +
			"  True peak:\n    Peak: -1.0 dBFS\n\n  File QC windows: 1\n";
		for (const [captureScene, tracks, terminal] of [
			[true, 1, true],
			[false, 1, true],
			[true, 2, true],
			[true, 1, false],
		] as const) {
			const parser = createFileQcParser({
				durationMs: 100,
				captureScene,
				audioTracks: Array.from({ length: tracks }, (_, i) => ({
					stream: 7 + i,
					isDolbyE: false,
				})),
				videoTracks: [],
				channelCounts: { 7: 2 },
				loudnessStreams: [7],
				loudnessTimeSeries: true,
			});
			parser.writeStderr(trace);
			if (terminal) parser.writeProgress("out_time_us=100000\nprogress=end\n");
			const track = parser.finish().audio[0];
			if (terminal) expect(track?.channelReview?.windows).toBe(1);
			if (terminal && captureScene && tracks === 1)
				expect(track?.stereoBed).toEqual({
					firstEndMs: 100,
					values: new Int16Array([-300]),
				});
			else expect(track).not.toHaveProperty("stereoBed");
		}
	});

	it("requires complete terminal loudness and window coverage for every measured track", () => {
		const filterInstanceSuffix = "01".repeat(16);
		const options = {
			...tracks,
			filterInstanceSuffix,
			loudnessStreams: [4, 7],
			loudnessTimeSeries: true,
		};
		const instance = (ordinal: number) =>
			`ebur128@a${ordinal}_${filterInstanceSuffix}`;
		const summary = (
			ordinal: number,
			integrated: number,
			peak: number,
			windows: number,
		) =>
			row(instance(ordinal), "Summary:") +
			"\n  Integrated loudness:\n" +
			`    I:         ${integrated} LUFS\n` +
			"    Threshold: -35.0 LUFS\n\n  Loudness range:\n" +
			"    LRA:        1.1 LU\n    Threshold: -45.0 LUFS\n" +
			"    LRA low:   -26.0 LUFS\n    LRA high:  -24.9 LUFS\n\n" +
			`  True peak:\n    Peak:      ${peak} dBFS\n\n  File QC windows: ${windows}\n`;
		const first = summary(1, -26.1, -11.9, 2);
		const second = summary(2, -16.3, -2.4, 1);
		const firstFrame = row(
			instance(1),
			"t: 0.1 TARGET:-23 LUFS M:-20.100 S:-26.100 I:-26.100 LUFS",
		);
		const otherFrame = row(
			instance(2),
			"t: 0.3 TARGET:-23 LUFS M:-10.100 S:-16.300 I:-16.300 LUFS",
		);
		const latestFrame = row(
			instance(1),
			"t: 0.2 TARGET:-23 LUFS M:-20.111 S:-26.101 I:-26.126 LUFS",
		);
		const frames = firstFrame + otherFrame + latestFrame;
		const progress = "out_time_us=6000000\nprogress=end\n";

		const complete = createFileQcParser(options);
		complete.writeStderr(frames + first + second);
		complete.writeProgress(progress);
		const result = complete.finish();
		expect(result.completed).toBe(true);
		expect(result.audio[2]).toMatchObject({
			loudness: { integratedCentiLufs: -2610, truePeakCentiDbTp: -1190 },
			loudnessSamples: [{ atMs: 200, integratedCentiLufs: -2613 }],
		});
		expect(result.audio[0]).toMatchObject({
			loudness: { integratedCentiLufs: -1630, truePeakCentiDbTp: -240 },
			loudnessSamples: [{ atMs: 300, integratedCentiLufs: -1630 }],
		});

		for (const stderr of [
			frames +
				first.replace("\n\n  True peak:", "Channel: 1\n\n  True peak:") +
				second,
			firstFrame + otherFrame + first + second,
			frames + first.replace(/\n\n {2}File QC windows: \d+\n$/u, "\n") + second,
		]) {
			const interrupted = createFileQcParser(options);
			interrupted.writeStderr(stderr);
			interrupted.writeProgress(progress);
			const incomplete = interrupted.finish();
			expect(incomplete.completed).toBe(false);
			expect(
				incomplete.audio.map(({ loudness, loudnessSamples }) => [
					loudness,
					loudnessSamples,
				]),
			).toEqual([
				[null, []],
				[null, []],
				[null, []],
			]);
			expect(incomplete.processErrors.evidence).toContainEqual(
				expect.objectContaining({
					message: "FFmpeg did not emit complete loudness evidence",
				}),
			);
		}
	});

	it("separates sparse global audio inputs using ordinals before Dolby E exclusion", () => {
		const events: FileQcParserEvent[] = [];
		const parser = createFileQcParser({
			...tracks,
			onEvent: (event) => events.push(event),
		});
		parser.writeStderr(
			[
				row("silencedetect@a0", "silence_start: 1"),
				row("silencedetect@a2", "silence_start: 2.25"),
				row("silencedetect@a1", "silence_start: 3"),
				row("silencedetect@a2", "silence_end: 4.5 | silence_duration: 2.25"),
				row("silencedetect@a8", "silence_start: 1"),
				row("silencedetect@v0", "silence_start: 1"),
				row("blackdetect@a1", "black_start:1 black_end:5 black_duration:4"),
				row("blackdetect@v0", "black_start:2 black_end:3 black_duration:1"),
			].join(""),
		);
		const result = parser.finish();
		expect(
			result.audio.map(({ track, silence }) => [track.stream, silence]),
		).toEqual([
			[7, [{ startMs: 2250, endMs: 4500 }]],
			[2, []],
			[4, [{ startMs: 3000, endMs: 6000 }]],
		]);
		expect(result.video[0]?.black).toEqual([{ startMs: 2000, endMs: 3000 }]);
		expect(events).toEqual([
			{ audio: { stream: 7, signal: { silenceStart: { atMs: 2250 } } } },
			{ audio: { stream: 4, signal: { silenceStart: { atMs: 3000 } } } },
			{ audio: { stream: 7, signal: { silenceEnd: { atMs: 4500 } } } },
			{
				video: {
					stream: 0,
					signal: {
						blackInterval: { interval: { startMs: 2000, endMs: 3000 } },
					},
				},
			},
		]);
	});

	it("selects the last nonzero complete idet summary per pointer", () => {
		const parser = createFileQcParser(tracks);
		const real = {
			...ZERO,
			progressive: 42,
			repeatNeither: 42,
			undetermined: 8,
		};
		parser.writeStderr(idet("idet@v0", ZERO) + idet("idet@v0", real));
		parser.writeStderr(idet("idet@v0", ZERO, "0x222") + idet("idet@v0", ZERO));
		parser.writeStderr(
			row(
				"idet@v0",
				"Multi frame detection: TFF: 9999 BFF: 0 Progressive: 0 Undetermined: 0",
				"0x333",
			),
		);
		expect(parser.finish().video[0]?.idet).toEqual([
			{ pointer: "0x111", counts: real },
			{ pointer: "0x222", counts: ZERO },
		]);
	});

	it("preserves unprefixed and same-instance-prefixed loudness sections without attribution to another stream", () => {
		const parser = createFileQcParser(tracks);
		const trace = [
			row("ebur128@a1", "Summary:"),
			"\n  Integrated loudness:\n    I: -21.1 LUFS\n    Threshold: -31.1 LUFS\n",
			"\n  Loudness range:\n    LRA: 1.2 LU\n    Threshold: -41.1 LUFS\n    LRA low: -22.3 LUFS\n    LRA high: -21.1 LUFS\n",
			"\n  True peak:\n    Peak: -18.1 dBFS\n",
			row("ebur128@a2", "Summary:", "0x222"),
			row("ebur128@a2", "  Integrated loudness:", "0x222"),
			"    I: -70.0 LUFS\n  True peak:\n    Peak: -inf dBFS",
		]
			.join("")
			.replaceAll("\n", "\r\n");
		const bytes = Buffer.from(trace);
		for (let offset = 0; offset < bytes.length; offset += 7) {
			parser.writeStderr(bytes.subarray(offset, offset + 7));
		}
		const { audio } = parser.finish();
		expect(audio[0]?.loudness).toMatchObject({
			integratedCentiLufs: -7000,
			rangeCentiLu: null,
			truePeakCentiDbTp: null,
			truePeakIsNegativeInfinity: true,
		});
		expect(audio[1]?.loudness).toBeNull();
		expect(audio[2]?.loudness).toMatchObject({
			integratedCentiLufs: -2110,
			integratedThresholdCentiLufs: -3110,
			rangeCentiLu: 120,
			rangeLowCentiLufs: -2230,
			rangeHighCentiLufs: -2110,
			rangeThresholdCentiLufs: -4110,
			truePeakCentiDbTp: -1810,
		});
	});

	it("separates astats by track, pointer, channel and overall and preserves exact digital silence", () => {
		const parser = createFileQcParser(tracks);
		parser.writeStderr(
			[
				row("astats@a1", "Channel: 1"),
				row("astats@a2", "Channel: 2", "0x222"),
				row("astats@a1", "RMS level dB: -inf"),
				row("astats@a1", "DC offset: -0.01"),
				row("astats@a1", "Bit depth: 22/24/24/24"),
				row("astats@a2", "Peak count: 41.000000", "0x222"),
				row("astats@a1", "Peak count: 999", "0x333"),
				row("astats@a1", "Number of NaNs: 0"),
				row("astats@a1", "Channel: 2"),
				row("astats@a1", "RMS level dB: -23.05"),
				row("astats@a1", "Overall"),
				row("astats@a1", "Number of samples: 48000"),
				row("astats@a1", "Number of Infs: 1.000000"),
			].join(""),
		);
		const result = parser.finish();
		expect(result.audio[0]?.channels).toMatchObject([
			{ channel: 2, stats: { peakCount: 41, rmsCentiDb: null } },
		]);
		expect(result.audio[2]?.channels).toMatchObject([
			{
				channel: 1,
				stats: {
					rmsCentiDb: null,
					rmsIsNegativeInfinity: true,
					dcOffsetMicro: -10000,
					bitDepth: [22, 24, 24, 24],
					peakCount: null,
					nanCount: 0,
				},
			},
			{
				channel: 2,
				stats: {
					rmsCentiDb: -2305,
					rmsIsNegativeInfinity: false,
					dcOffsetMicro: null,
					nanCount: null,
				},
			},
		]);
		expect(result.audio[2]?.overall).toMatchObject({
			sampleCount: 48000,
			infCount: 1,
			nanCount: null,
		});
		expect(
			leanFileQcSignals(result).audio[2]?.channels[0]?.stats,
		).not.toHaveProperty("rmsIsNegativeInfinity");
	});

	it("consumes empty intervals and clips positive ranges while retaining late EOF openings", () => {
		const parser = createFileQcParser({ ...tracks, minimumBlackMs: 100 });
		parser.writeStderr(
			[
				row("freezedetect@v0", "freeze_start: 6"),
				row("freezedetect@v0", "freeze_start: 0.100"),
				row("freezedetect@v0", "freeze_end: 0.100"),
				row("freezedetect@v0", "freeze_start: 1"),
				row("freezedetect@v0", "freeze_end: 0.9"),
				row("freezedetect@v0", "lavfi.freezedetect.freeze_end: 1.2"),
				row("freezedetect@v0", "lavfi.freezedetect.freeze_start: 5.9"),
				row("silencedetect@a1", "silence_start: 5.95"),
				row("silencedetect@a1", "silence_end: 7.1"),
				row("blackdetect@v0", "black_start:5.9 black_end:8 black_duration:2.1"),
			].join(""),
		);
		const result = parser.finish();
		expect(result.video[0]?.freeze).toEqual([
			{ startMs: 1000, endMs: 1200 },
			{ startMs: 5900, endMs: 6000 },
		]);
		expect(result.video[0]?.black).toEqual([{ startMs: 5900, endMs: 6000 }]);
		expect(result.audio[2]?.silence).toEqual([{ startMs: 5950, endMs: 6000 }]);
	});

	it("uses successful terminal progress as the observed duration only when the header lacks duration", () => {
		const parser = createFileQcParser({ ...tracks, durationMs: null });
		parser.writeStderr(
			[
				row("freezedetect@v0", "freeze_start: 15"),
				row("freezedetect@v0", "freeze_start: 2"),
				row("blackdetect@v0", "black_start:9 black_end:12 black_duration:3"),
				row("silencedetect@a1", "silence_start: 1"),
				row("silencedetect@a1", "silence_end: 1.2"),
				row("silencedetect@a1", "silence_start: 7"),
			].join(""),
		);
		parser.writeProgress("out_time_us=10000000\nspeed=1.24x\nprogress=end");
		const result = parser.finish();
		expect(result.durationMs).toBe(10000);
		expect(result.video[0]?.freeze).toEqual([{ startMs: 2000, endMs: 10000 }]);
		expect(result.video[0]?.black).toEqual([{ startMs: 9000, endMs: 10000 }]);
		expect(result.audio[2]?.silence).toEqual([
			{ startMs: 1000, endMs: 1200 },
			{ startMs: 7000, endMs: 10000 },
		]);
		expect(result.progress).toEqual({
			outTimeUs: 10000000,
			speed: 1.24,
			ended: true,
		});
	});

	it("caps the estimated video EOF and uses each audio track's own EOF", () => {
		const parser = createFileQcParser({
			...tracks,
			videoTrackEndsMs: { 0: 4500 },
			audioTrackEndsMs: { 4: 3750, 7: 4250 },
		});
		parser.writeStderr(
			row("freezedetect@v0", "freeze_start: 2") +
				row("silencedetect@a1", "silence_start: 3") +
				row("silencedetect@a2", "silence_start: 4") +
				row("metadata@v0", "frame:0 pts:5000 pts_time:5") +
				row("metadata@v0", "bitovp.qc.eof=yes") +
				row("ametadata@a2", "frame:0 pts:4800 pts_time:4.8") +
				row("ametadata@a2", "bitovp.qc.eof=yes"),
		);
		const result = parser.finish();
		expect(result.video[0]?.freeze).toEqual([{ startMs: 2000, endMs: 4500 }]);
		expect(result.audio[2]?.silence).toEqual([{ startMs: 3000, endMs: 3750 }]);
		expect(result.audio[0]).toMatchObject({
			silence: [{ startMs: 4000, endMs: 4800 }],
			openSilenceAtMs: null,
		});
	});

	it("rechecks minimum black and freeze durations against the bounded EOF", () => {
		const parser = createFileQcParser({
			...tracks,
			minimumBlackMs: 500,
			minimumFreezeMs: 500,
			videoTrackEndsMs: { 0: 1481 },
		});
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start:1 black_end:1.52 black_duration:0.52",
			) +
				row("freezedetect@v0", "freeze_start: 1") +
				row("metadata@v0", "frame:0 pts:1520 pts_time:1.52") +
				row("metadata@v0", "bitovp.qc.eof=yes"),
		);
		expect(parser.finish().video[0]).toMatchObject({ black: [], freeze: [] });
	});

	it("applies the black threshold to observed duration before rounding endpoints", () => {
		const parser = createFileQcParser({ ...tracks, durationMs: 120_002_000 });
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start:120000.0004 black_end:120000.4999 black_duration:0.4995",
			) +
				row(
					"blackdetect@v0",
					"black_start:120001.000 black_end:120001.500 black_duration:0.500",
				),
		);
		expect(parser.finish().video[0]?.black).toEqual([
			{ startMs: 120_001_000, endMs: 120_001_500 },
		]);
		const fractionalSecond = createFileQcParser({
			...tracks,
			minimumBlackMs: 1001,
		});
		fractionalSecond.writeStderr(
			row(
				"blackdetect@v0",
				"black_start:2 black_end:3.001 black_duration:1.001",
			),
		);
		expect(fractionalSecond.finish().video[0]?.black).toEqual([
			{ startMs: 2000, endMs: 3001 },
		]);
	});

	it("rechecks a clipped video interval before rounding a fractional start", () => {
		const parser = createFileQcParser({
			...tracks,
			minimumBlackMs: 500,
			minimumFreezeMs: 500,
			videoTrackEndsMs: { 0: 1500 },
		});
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start:1.0004 black_end:1.5594 black_duration:0.559",
			) +
				row("freezedetect@v0", "freeze_start: 1.0004") +
				row("metadata@v0", "frame:0 pts:15594 pts_time:1.5594") +
				row("metadata@v0", "bitovp.qc.eof=yes"),
		);
		expect(parser.finish().video[0]).toMatchObject({ black: [], freeze: [] });
	});

	it("withholds video duration when a required exact end marker is unavailable", () => {
		const parser = createFileQcParser({
			...tracks,
			minimumFreezeMs: 500,
			requireExactVideoEnd: true,
		});
		parser.writeStderr(
			row(
				"freezedetect@v0",
				"lavfi.freezedetect.freeze_start_pts: 1000 tb=1/1000",
			) +
				row("metadata@v0", "frame:0 pts:1520 pts_time:1.52") +
				row("metadata@v0", "bitovp.qc.eof=yes") +
				row("tpad@v0", "Decoded video frame end: pts=1481 tb=1/0"),
		);
		parser.writeProgress("out_time_us=3000000\nprogress=end\n");
		expect(parser.finish()).toMatchObject({
			completed: false,
			video: [{ stream: 0, freeze: [], openFreezeAtMs: 1_000 }],
			processErrors: {
				count: 1,
				evidence: [
					{ message: "FFmpeg did not emit a decoded video frame end" },
				],
			},
		});
	});

	it("keeps measured video intervals beyond a shorter container duration", () => {
		const parser = createFileQcParser({
			...tracks,
			durationMs: 8_000,
			minimumFreezeMs: 500,
			requireExactVideoEnd: true,
		});
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start_pts:9000 black_end_pts:10000 tb=1/1000",
			) +
				row(
					"freezedetect@v0",
					"lavfi.freezedetect.freeze_start_pts: 9000 tb=1/1000",
				) +
				row("tpad@v0", "Decoded video frame end: pts=10000 tb=1/1000"),
		);
		expect(parser.finish()).toMatchObject({
			completed: true,
			video: [
				{
					stream: 0,
					black: [{ startMs: 9000, endMs: 10000 }],
					freeze: [{ startMs: 9000, endMs: 10000 }],
				},
			],
		});
	});

	it("uses exact endpoints for closed, clipped and open video intervals", () => {
		for (const tail of [false, true]) {
			for (const { origin, rate, ticks, endMs } of [
				{ origin: 90005, rate: 90000, ticks: 44964, endMs: null },
				{ origin: 90005, rate: 90000, ticks: 45000, endMs: 1500 },
				{ origin: 90005, rate: 90000, ticks: 45090, endMs: 1501 },
				{ origin: 270005, rate: 90000, ticks: 45000, endMs: 3500 },
				{ origin: 10_000_005, rate: 10_000_000, ticks: 4_999_999, endMs: null },
				{ origin: 10_000_005, rate: 10_000_000, ticks: 5_000_000, endMs: 1500 },
			]) {
				const parser = createFileQcParser({
					...tracks,
					minimumBlackMs: 500,
					minimumFreezeMs: 500,
					requireExactVideoEnd: true,
				});
				const end = origin + ticks;
				// The black interval is clipped at video EOF in the tail case.
				parser.writeStderr(
					row(
						"blackdetect@v0",
						`black_start_pts:${origin} black_end_pts:${tail ? end + 4000 : end} tb=1/${rate}`,
					) +
						row(
							"freezedetect@v0",
							`lavfi.freezedetect.freeze_start_pts: ${origin} tb=1/${rate}`,
						) +
						(tail
							? ""
							: row(
									"freezedetect@v0",
									`lavfi.freezedetect.freeze_end_pts: ${end} tb=1/${rate}`,
								)) +
						row(
							"tpad@v0",
							`Decoded video frame end: pts=${tail ? end : end + 4000} tb=1/${rate}`,
						),
				);
				const expected =
					endMs === null
						? []
						: [{ startMs: Math.round((origin / rate) * 1000), endMs }];
				expect(parser.finish()).toMatchObject({
					completed: true,
					video: [{ black: expected, freeze: expected, openFreezeAtMs: null }],
				});
			}
		}
	});

	it("marks a scan incomplete when native interval timing is missing", () => {
		const parser = createFileQcParser({
			...tracks,
			requireExactVideoEnd: true,
		});
		parser.writeStderr(
			row(
				"freezedetect@v0",
				"lavfi.freezedetect.freeze_start_pts: -9223372036854775808 tb=1/90000",
			) + row("tpad@v0", "Decoded video frame end: pts=135005 tb=1/90000"),
		);
		expect(parser.finish()).toMatchObject({
			completed: false,
			processErrors: {
				evidence: [
					{ message: "FFmpeg did not emit exact video interval boundaries" },
				],
			},
		});
	});

	it("preserves the newest eligible sample in the final bucket before a fallback EOF", () => {
		const parser = createFileQcParser({ ...tracks, durationMs: null });
		parser.writeStderr(
			row("ebur128@a1", "t: 1.0 TARGET:-23 LUFS M:-23.0 S:-26.0 I:-24.0 LUFS") +
				row(
					"ebur128@a1",
					"t: 1.79999 TARGET:-23 LUFS M:-23.0 S:-26.0 I:-24.2 LUFS",
				) +
				row(
					"ebur128@a1",
					"t: 1.7 TARGET:-23 LUFS M:-23.0 S:-26.0 I:-24.1 LUFS",
				) +
				row(
					"ebur128@a1",
					"t: 1.9 TARGET:-23 LUFS M:-23.0 S:-26.0 I:-24.3 LUFS",
				),
		);
		parser.writeProgress("out_time_us=1800000\nprogress=end\n");
		expect(parser.finish().audio[2]?.loudnessSamples).toMatchObject([
			{ atMs: 1700, integratedCentiLufs: -2410 },
		]);
	});

	it("rejects whole-file completion after an FFmpeg graph reconfiguration", () => {
		for (const reason of [
			" because video parameters changed to yuv420p, 320x192",
			" because display matrix changed",
			" because downmix medatata changed",
			" because hwaccel changed",
			"",
		]) {
			const parser = createFileQcParser(tracks);
			parser.writeStderr(
				row("freezedetect@v0", "freeze_start: 1") +
					`[fc#1 @ 0xabc] [info] Reconfiguring filter graph${reason}\n` +
					row("freezedetect@v0", "freeze_end: 2") +
					row("blackdetect@v0", "black_start:4 black_end:6 black_duration:2"),
			);
			parser.writeProgress("out_time_us=6000000\nprogress=end\n");
			const result = parser.finish({ completed: true });
			expect(result.completed, reason).toBe(false);
			expect(result.processErrors).toMatchObject({
				count: 1,
				evidence: [{ message: "FFmpeg reconfigured the File QC filter graph" }],
			});
			expect(result.video[0]).toMatchObject({
				openFreezeAtMs: 1000,
				freeze: [],
				black: [],
			});
		}
	});

	it("leaves unmatched endpoints open on missing terminal duration or interrupted processing", () => {
		for (const completed of [false, true]) {
			const parser = createFileQcParser({
				...tracks,
				durationMs: completed ? null : 6000,
			});
			parser.writeStderr(
				row("freezedetect@v0", "freeze_start: 4") +
					row("silencedetect@a2", "silence_start: 5"),
			);
			parser.writeProgress("out_time_us=5400000\nprogress=continue\n");
			const result = parser.finish({ completed });
			expect(result.durationMs).toBe(completed ? null : 6000);
			expect(result.video[0]).toMatchObject({
				freeze: [],
				openFreezeAtMs: 4000,
			});
			expect(result.audio[0]).toMatchObject({
				silence: [],
				openSilenceAtMs: 5000,
			});
		}
	});

	it("does not substitute a previous progress block for a missing terminal clock", () => {
		const parser = createFileQcParser({
			...tracks,
			durationMs: null,
			limits: { lineLength: 128 },
		});
		parser.writeStderr(
			row("freezedetect@v0", "lavfi.freezedetect.freeze_start: 0.5"),
		);
		parser.writeProgress("out_time_us=1000000\nprogress=continue\n");
		parser.writeProgress(`out_time_us=${"9".repeat(150)}\nprogress=end\n`);
		const result = parser.finish();
		expect(result.progress).toMatchObject({ outTimeUs: 1000000, ended: true });
		expect(result.truncated.progressLines).toBe(1);
		expect(result.durationMs).toBeNull();
		expect(result.video[0]).toMatchObject({ openFreezeAtMs: 500, freeze: [] });
	});

	it.each([
		"activeareadetect",
		"bitovp_active_area",
	])("accepts only bound %s observations and checks rational EOF across clocks", (filter) => {
		const suffix = "12".repeat(16);
		const parser = createFileQcParser({
			...tracks,
			filterInstanceSuffix: suffix,
			requireExactVideoEnd: true,
			requireActiveArea: true,
		});
		const tag = `${filter}@v0_${suffix}`;
		parser.writeStderr(
			[
				row(`${filter}@v0`, "pts:1 tb=1/1000 size=160x96 active=160:96:0:0"),
				row(
					`${filter}@v0_${"34".repeat(16)}`,
					"pts:2 tb=1/1000 size=160x96 active=160:96:0:0",
				),
				row(tag, "active=unknown reason=signal"),
				row(tag, "active=unknown reason=format"),
				row(tag, "active=unknown reason=clock"),
				row(tag, "pts:90001 tb=1/90000 size=160x96 active=160:64:0:16"),
				row(tag, "pts:1001 tb=1/1000 size=160x96 active=160:96:0:0"),
				row(`tpad@v0_${suffix}`, "Decoded video frame end: pts=1001 tb=1/1000"),
			].join(""),
		);
		const result = parser.finish();
		expect(result.completed).toBe(true);
		expect(result.video[0]?.cropSamples).toEqual([
			{ atMs: 1000, width: 160, height: 64, x: 0, y: 16 },
		]);
		expect(result.video[0]?.activeArea).toEqual({
			version: 1,
			observations: 5,
			unknown: { signal: 1, format: 1, clock: 1 },
		});
	});

	it("never fabricates a full frame from a missing, malformed or out-of-range measurement", () => {
		for (const line of [
			"",
			"pts:1 tb=1/1000 size=160x96 active=160:96:2:0",
			"pts:1 tb=1/1000 size=160x96 active=160:96:0:2",
			"pts:1 tb=1/1000 size=160x96 active=159:96:0:0",
			"pts:1 tb=1/1000 size=160x96 active=0:96:0:0",
			"pts:1 tb=1/0 size=160x96 active=160:96:0:0",
			"pts:9223372036854775808 tb=1/1000 size=160x96 active=160:96:0:0",
		]) {
			const parser = createFileQcParser({ ...tracks, requireActiveArea: true });
			if (line) parser.writeStderr(row("activeareadetect@v0", line));
			const result = parser.finish();
			expect(result.completed).toBe(false);
			expect(result.video[0]?.cropSamples).toEqual([]);
			expect(result.processErrors.count).toBeGreaterThan(0);
		}
	});

	it("withdraws active-area receipts when presentation coverage cannot be verified", () => {
		const parser = createFileQcParser({ ...tracks, requireActiveArea: true });
		parser.writeStderr(
			row(
				"activeareadetect@v0",
				"pts:10 tb=1/25 size=160x96 active=160:64:0:16",
			) +
				"[mov,mp4,m4a,3gp,3g2,mj2 @ 0x22] [warning] File QC video presentation unverified: stream=0\n",
		);
		const result = parser.finish();
		expect(result.video[0]?.cropSamples).toEqual([]);
		expect(result.video[0]?.activeArea).toBeUndefined();
	});

	it("retains one latest observation per second and caps series without manufacturing data", () => {
		const parser = createFileQcParser({ ...tracks, limits: { samples: 2 } });
		parser.writeStderr(
			[
				row(
					"activeareadetect@v0",
					"pts:1 tb=1/10 size=160x90 active=160:90:0:0",
				),
				row(
					"activeareadetect@v0",
					"pts:7 tb=1/10 size=160x90 active=144:80:8:6",
				),
				row(
					"activeareadetect@v0",
					"pts:3 tb=1/10 size=160x90 active=128:72:16:10",
				),
				row(
					"activeareadetect@v0",
					"pts:12 tb=1/10 size=160x90 active=144:80:8:6",
				),
				row(
					"activeareadetect@v0",
					"pts:21 tb=1/10 size=160x90 active=144:80:8:6",
				),
				row(
					"ebur128@a1",
					"t: 0.1  TARGET:-23 LUFS   M:-inf S:-120.7 I: -70.0 LUFS LRA: 0.0 LU",
				),
				row(
					"ebur128@a1",
					"t: 0.9  TARGET:-23 LUFS   M:-22.2 S:-120.7 I: -23.5 LUFS LRA: 0.0 LU",
				),
			].join(""),
		);
		const result = parser.finish();
		expect(result.video[0]?.cropSamples).toEqual([
			{ atMs: 700, width: 144, height: 80, x: 8, y: 6 },
			{ atMs: 1200, width: 144, height: 80, x: 8, y: 6 },
		]);
		expect(result.truncated.samples).toBe(1);
		expect(result.audio[2]?.loudnessSamples).toEqual([
			{
				atMs: 900,
				momentaryCentiLufs: -2220,
				shortTermCentiLufs: -12070,
				integratedCentiLufs: -2350,
			},
		]);
	});

	it("retains crops through the decoded video end beyond the declared duration", () => {
		const parser = createFileQcParser({
			...tracks,
			durationMs: 8_000,
			videoTrackEndsMs: { 0: 8_000 },
			requireExactVideoEnd: true,
			phaseStreams: [{ stream: 4, samplesPerWindow: 48_000 }],
		});
		parser.writeStderr(
			row(
				"activeareadetect@v0",
				"pts:7000 tb=1/1000 size=160x90 active=160:90:0:0",
			) +
				row(
					"activeareadetect@v0",
					"pts:9000 tb=1/1000 size=160x90 active=144:80:8:6",
				) +
				row(
					"activeareadetect@v0",
					"pts:10000 tb=1/1000 size=160x90 active=128:72:16:10",
				) +
				row("ebur128@a1", "t:7.5 M:-20.0 S:-21.0 I:-22.0 LUFS") +
				row("ebur128@a1", "t:9.5 M:-20.0 S:-21.0 I:-22.0 LUFS") +
				row("tpad@v0", "Decoded video frame end: pts=10000 tb=1/1000") +
				row("ametadata@p1", "frame:0 pts:360000 pts_time:7.5") +
				row("ametadata@p1", "lavfi.aphasemeter.phase=1") +
				row("ametadata@p1", "frame:1 pts:456000 pts_time:9.5") +
				row("ametadata@p1", "lavfi.aphasemeter.phase=1") +
				row("ametadata@a1", "frame:4 pts:504000 pts_time:10.5") +
				row("ametadata@a1", "bitovp.qc.eof=yes") +
				row("astats@a1", "Overall") +
				row("astats@a1", "Number of samples: 96000"),
		);
		parser.writeProgress("out_time_us=12000000\nprogress=end\n");
		const result = parser.finish();
		expect(result).toMatchObject({ completed: true, durationMs: 8_000 });
		expect(result.video[0]?.cropSamples).toEqual([
			{ atMs: 7_000, width: 160, height: 90, x: 0, y: 0 },
			{ atMs: 9_000, width: 144, height: 80, x: 8, y: 6 },
		]);
		expect(result.audio[2]?.loudnessSamples.map(({ atMs }) => atMs)).toEqual([
			7_500,
		]);
		expect(result.audio[2]?.phaseSamples).toEqual([
			{ atMs: 7_500, correlationMilli: 1_000 },
			{ atMs: 9_500, correlationMilli: 1_000 },
		]);
	});

	it("compares crop frame PTS with the exact decoded end before rounding", () => {
		const parser = createFileQcParser({
			...tracks,
			requireExactVideoEnd: true,
		});
		parser.writeStderr(
			row(
				"activeareadetect@v0",
				"pts:10006 tb=1/10000 size=160x90 active=144:80:8:6",
			) +
				row(
					"activeareadetect@v0",
					"pts:10009 tb=1/10000 size=160x90 active=128:72:16:10",
				) +
				row("tpad@v0", "Decoded video frame end: pts=10009 tb=1/10000"),
		);
		const result = parser.finish();
		expect(result.completed).toBe(true);
		expect(result.video[0]?.cropSamples).toEqual([
			{ atMs: 1_001, width: 144, height: 80, x: 8, y: 6 },
		]);
	});

	it("keeps the crop fallback when no decoded video end is available", () => {
		for (const requireExactVideoEnd of [false, true]) {
			const parser = createFileQcParser({
				...tracks,
				durationMs: 8_000,
				requireExactVideoEnd,
			});
			parser.writeStderr(
				row(
					"activeareadetect@v0",
					"pts:7000 tb=1/1000 size=160x90 active=160:90:0:0",
				) +
					row(
						"activeareadetect@v0",
						"pts:9000 tb=1/1000 size=160x90 active=144:80:8:6",
					),
			);
			parser.writeProgress("out_time_us=10000000\nprogress=end\n");
			const result = parser.finish();
			expect(result.completed).toBe(!requireExactVideoEnd);
			expect(result.video[0]?.cropSamples).toEqual([
				{ atMs: 7_000, width: 160, height: 90, x: 0, y: 0 },
			]);
		}
	});

	it("associates interleaved phase windows with their decoded audio tracks", () => {
		const parser = createFileQcParser({
			...tracks,
			phaseStreams: [
				{ stream: 7, samplesPerWindow: 48_000 },
				{ stream: 4, samplesPerWindow: 44_100 },
			],
		});
		const firstHalf = row("ametadata@p2", "frame:0 pts:0 pts_time:0");
		parser.writeStderr(firstHalf.slice(0, 14));
		parser.writeStderr(
			firstHalf.slice(14) +
				row("ametadata@p1", "frame:0 pts:0 pts_time:0") +
				row("ametadata@p2", "lavfi.aphasemeter.phase=1") +
				row("ametadata@p1", "lavfi.aphasemeter.phase=-0.923") +
				row("ametadata@p0", "lavfi.aphasemeter.phase=-1") +
				row("ametadata@p2", "frame:1 pts:48000 pts_time:1") +
				row("ametadata@p2", "lavfi.aphasemeter.phase=0.25") +
				row("astats@a2", "Overall") +
				row("astats@a2", "Number of samples: 48001") +
				row("ametadata@a2", "frame:3 pts:48001 pts_time:1.000021") +
				row("ametadata@a2", "bitovp.qc.eof=yes") +
				row("ametadata@a1", "frame:2 pts:44100 pts_time:1") +
				row("ametadata@a1", "bitovp.qc.eof=yes") +
				row("astats@a1", "Overall") +
				row("astats@a1", "Number of samples: 44100"),
		);
		const result = parser.finish();
		expect(result.completed).toBe(true);
		expect(result.audio.map(({ phaseSamples }) => phaseSamples)).toEqual([
			[
				{ atMs: 0, correlationMilli: 1000 },
				{ atMs: 1000, correlationMilli: 250 },
			],
			[],
			[{ atMs: 0, correlationMilli: -923 }],
		]);
	});

	it.each([
		["lost final window", ""],
		[
			"truncated final window",
			row("ametadata@p1", "frame:1 pts:44100 pts_time:1"),
		],
		["unpaired value", row("ametadata@p1", "lavfi.aphasemeter.phase=-1")],
		[
			"out-of-order window",
			row("ametadata@p1", "frame:2 pts:44100 pts_time:1") +
				row("ametadata@p1", "lavfi.aphasemeter.phase=-1"),
		],
	])("withholds incomplete stereo phase evidence for %s", (_case, incomplete) => {
		const parser = createFileQcParser({
			...tracks,
			phaseStreams: [{ stream: 4, samplesPerWindow: 44_100 }],
		});
		parser.writeStderr(
			row("ametadata@p1", "frame:0 pts:0 pts_time:0") +
				row("ametadata@p1", "lavfi.aphasemeter.phase=1") +
				incomplete +
				row("ametadata@a1", "frame:2 pts:44101 pts_time:1.000023") +
				row("ametadata@a1", "bitovp.qc.eof=yes") +
				row("astats@a1", "Overall") +
				row("astats@a1", "Number of samples: 44101"),
		);
		const result = parser.finish();
		expect(result.completed).toBe(false);
		expect(result.audio[2]?.phaseSamples).toEqual([]);
		expect(result.processErrors.evidence).toEqual([
			expect.objectContaining({
				message: "FFmpeg did not emit complete stereo phase evidence",
			}),
		]);
	});

	it("rejects a swallowed overlong line and counts truncation without joining its tail to another block", () => {
		const parser = createFileQcParser({
			...tracks,
			limits: { lineLength: 128, intervals: 1 },
		});
		parser.writeStderr(
			row("ebur128@a1", "Summary:") +
				"  Integrated loudness:\n    I: -21.0 LUFS\n  ",
		);
		parser.writeStderr("x".repeat(1000));
		parser.writeStderr("  True peak:\n    Peak: -99.0 dBFS\n");
		parser.writeStderr(
			[
				row("silencedetect@a1", "silence_start: 1"),
				row("silencedetect@a1", "silence_end: 2"),
				row("silencedetect@a1", "silence_start: 3"),
				row("silencedetect@a1", "silence_end: 4"),
			].join(""),
		);
		const result = parser.finish();
		expect(result.audio[2]?.loudness).toMatchObject({
			integratedCentiLufs: -2100,
			truePeakCentiDbTp: null,
		});
		expect(result.audio[2]?.silence).toEqual([{ startMs: 1000, endMs: 2000 }]);
		expect(result.truncated).toMatchObject({
			stderrLines: 1,
			intervals: 1,
			progressLines: 0,
			phaseLines: 0,
		});
	});

	it("withholds whole-file EOF after an input fault even when FFmpeg drains the decoded prefix", () => {
		for (const diagnostic of [
			"[in#0/mov @ 0xabc] [error] Error during demuxing: Invalid data found when processing input",
			"[in#0/mov @ 0xabc] [warning] corrupt input packet in stream 0",
			"[out#0/null @ 0xabc] [error] Output failed",
		]) {
			const parser = createFileQcParser({
				...tracks,
				requireExactVideoEnd: true,
				minimumFreezeMs: 500,
			});
			parser.writeStderr(
				row(
					"freezedetect@v0",
					"lavfi.freezedetect.freeze_start_pts: 1000 tb=1/1000",
				) +
					diagnostic +
					"\n" +
					row("tpad@v0", "Decoded video frame end: pts=2000 tb=1/1000"),
			);
			parser.writeProgress("out_time_us=2000000\nprogress=end\n");
			const result = parser.finish({ completed: true });
			expect(result).toMatchObject({
				completed: false,
				video: [{ freeze: [], openFreezeAtMs: 1000 }],
			});
			expect(result.decodeErrors.count + result.processErrors.count).toBe(1);
		}
	});

	it("emits an EOF black interval only after a successful native scan", () => {
		for (const inputFailed of [false, true]) {
			const events: FileQcParserEvent[] = [];
			const parser = createFileQcParser({
				...tracks,
				requireExactVideoEnd: true,
				minimumBlackMs: 500,
				onEvent: (event) => events.push(event),
			});
			parser.writeStderr(
				row("blackdetect@v0", "black_start_pts:0 black_end_pts:750 tb=1/1000") +
					row("tpad@v0", "Decoded video frame end: pts=2000 tb=1/1000") +
					row(
						"blackdetect@v0",
						"black_start_pts:1000 black_end_pts:2000 tb=1/1000",
					),
			);
			expect(events).toEqual([]);
			if (inputFailed)
				parser.writeStderr("[in#0/mov @ 0x1] [error] Error during demuxing\n");
			parser.writeProgress("out_time_us=2000000\nprogress=end\n");
			const result = parser.finish({ completed: true });
			const intervals = [
				{ startMs: 0, endMs: 750 },
				...(inputFailed ? [] : [{ startMs: 1_000, endMs: 2_000 }]),
			];
			expect(result.completed).toBe(!inputFailed);
			expect(result.video[0]?.black).toEqual(intervals);
			expect(
				events.filter(
					(event) => "video" in event && "blackInterval" in event.video.signal,
				),
			).toEqual(
				intervals.map((interval) => ({
					video: { stream: 0, signal: { blackInterval: { interval } } },
				})),
			);
		}
	});

	it("retains intervals closed by real frames when terminal timing is unavailable", () => {
		const events: FileQcParserEvent[] = [];
		const parser = createFileQcParser({
			...tracks,
			requireExactVideoEnd: true,
			onEvent: (event) => events.push(event),
		});
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start_pts:0 black_end_pts:750 tb=1/1000 close=frame",
			) +
				row(
					"blackdetect@v0",
					"black_start_pts:1000 black_end_pts:2000 tb=1/1000 close=padding",
				),
		);
		parser.writeProgress("out_time_us=2000000\nprogress=end\n");
		const interval = { startMs: 0, endMs: 750 };
		const result = parser.finish();
		expect(result.completed).toBe(false);
		expect(result.video[0]?.black).toEqual([interval]);
		expect(events).toContainEqual({
			video: { stream: 0, signal: { blackInterval: { interval } } },
		});
		expect(
			events.filter(
				(event) => "video" in event && "blackInterval" in event.video.signal,
			),
		).toHaveLength(1);
	});

	it("discards closed intervals from an unverified edit and retains the other stream's evidence", () => {
		const events: FileQcParserEvent[] = [];
		const parser = createFileQcParser({
			...tracks,
			requireExactVideoEnd: true,
			videoTracks: [0, 3],
			onEvent: (event) => events.push(event),
		});
		for (const filter of ["blackdetect@v0", "blackdetect@v1"]) {
			parser.writeStderr(
				row(
					filter,
					"black_start_pts:0 black_end_pts:750 tb=1/1000 close=frame",
				),
			);
		}
		const receipt =
			"[in#0 @ 0x111] [warning] File QC video presentation unverified: stream=3\n";
		parser.writeStderr(receipt.repeat(2));
		parser.writeProgress("out_time_us=2000000\nprogress=end\n");
		const interval = { startMs: 0, endMs: 750 };
		const result = parser.finish();
		expect(result).toMatchObject({
			completed: false,
			video: [
				{ stream: 0, black: [interval] },
				{ stream: 3, black: [] },
			],
			decodeErrors: { count: 0 },
			processErrors: { count: 1 },
		});
		expect(events).toEqual([
			{ video: { stream: 0, signal: { blackInterval: { interval } } } },
		]);
	});

	it("keeps terminal video unverified when an audio receipt is missing", () => {
		const parser = createFileQcParser({
			...tracks,
			requireExactVideoEnd: true,
			loudnessStreams: [7],
		});
		parser.writeStderr(
			row(
				"blackdetect@v0",
				"black_start_pts:0 black_end_pts:750 tb=1/1000 close=frame",
			) +
				row(
					"blackdetect@v0",
					"black_start_pts:1000 black_end_pts:2000 tb=1/1000 close=padding",
				) +
				row("tpad@v0", "Decoded video frame end: pts=2000 tb=1/1000"),
		);
		parser.writeProgress("out_time_us=2000000\nprogress=end\n");
		const result = parser.finish();
		expect(result).toMatchObject({
			completed: false,
			video: [{ black: [{ startMs: 0, endMs: 750 }] }],
		});
		expect(result.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "FFmpeg did not emit complete loudness evidence",
			}),
		);
	});

	it("recognizes real severity tokens, keeps sample bytes split within Unicode, and caps decode evidence", () => {
		const events: FileQcParserEvent[] = [];
		const parser = createFileQcParser({
			...tracks,
			privatePaths: ["/tmp/bitovp private/source.mov"],
			onEvent: (event) => events.push(event),
		});
		parser.writeProgress("out_time_us=1234567\n");
		const first = Buffer.from(
			"[vist#0:0/h264 @ 0x1] [fatal] decoding frame 🎬 from /tmp/bitovp private/source.mov\n",
		);
		for (const byte of first) parser.writeStderr(Uint8Array.of(byte));
		parser.writeStderr("[info] [error] decoding misleading metadata\n");
		parser.writeStderr("[out#0/null @ 0x1] [error] output failed\n");
		parser.writeStderr(
			"[h264 @ 0x1] [error] Invalid NAL unit size\n".repeat(205),
		);
		const result = parser.finish();
		expect(result.decodeErrors.count).toBe(206);
		expect(result.decodeErrors.evidence).toHaveLength(200);
		expect(result.decodeErrors.evidence[0]).toEqual({
			level: "FATAL",
			atMs: 1235,
			message: "decoding frame 🎬 from [LOCAL_MEDIA]",
		});
		expect(result.processErrors.count).toBe(1);
		expect(events).toHaveLength(206);
		expect(parser.finish()).toBe(result);
		expect(() => parser.writeStderr("late output")).toThrow("finished");
	});
});

describe("measurement evidence for field order", () => {
	it("rejects ties and low confidence and compares every established declaration", () => {
		expect(inferFileQcScanOrder(ZERO, 10)).toBeNull();
		expect(inferFileQcScanOrder({ ...ZERO, tff: 8, bff: 8 }, 10)).toBeNull();
		expect(inferFileQcScanOrder({ ...ZERO, tff: 8, bff: 2 }, 81)).toBeNull();
		expect(inferFileQcScanOrder({ ...ZERO, tff: 8, bff: 2 }, 80)).toBe("TFF");
		const tff = { ...ZERO, tff: 8 };
		expect(
			checkFileQcFieldOrderAgreement({
				containerDecl: "BFF",
				streamDecl: "TFF",
				idetCounts: tff,
				minConfidencePct: 80,
			}),
		).toEqual({ containerDecl: "BFF", streamDecl: "TFF", measured: "TFF" });
		expect(
			checkFileQcFieldOrderAgreement({
				containerDecl: "TFF",
				streamDecl: null,
				idetCounts: tff,
				minConfidencePct: 80,
			}),
		).toBeNull();
	});

	it("describes the repeated fields and treats mixed-field hard telecine as a candidate", () => {
		expect(
			assessFileQcTelecine(
				{
					...ZERO,
					tff: 30,
					bff: 10,
					progressive: 60,
					repeatNeither: 85,
					repeatTop: 15,
				},
				150,
			),
		).toEqual({
			interlacedRatio: 0.4,
			progressiveRatio: 0.6,
			tffShare: 0.75,
			repeatedRatio: 0.15,
			telecine: "SOFT",
		});
		expect(
			assessFileQcTelecine(
				{ ...ZERO, tff: 40, progressive: 60, repeatNeither: 100 },
				150,
			).telecine,
		).toBe("POSSIBLE_HARD");
		expect(
			assessFileQcTelecine({ ...ZERO, tff: 40, progressive: 60 }, 150).telecine,
		).toBeNull();
	});
});
