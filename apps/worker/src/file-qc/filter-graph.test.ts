import { describe, expect, it } from "vitest";
import { buildFileQcCommand, type FileQcProbe } from "./filter-graph";

const SCRATCH = "/tmp/file qc 'work': [lanes]";
const BASE = {
	inputPath: `${SCRATCH}/input.mp4`,
	scratchDir: SCRATCH,
	probe: { videoStreams: [{ index: 2 }], audioStreams: [] },
} satisfies Parameters<typeof buildFileQcCommand>[0];

describe("File QC FFmpeg command", () => {
	it("decodes one input and maps each analysis terminal with quiet stdout", () => {
		const command = buildFileQcCommand({ ...BASE, threads: 2 });
		const [videoGraph] = command.filterGraphs;
		expect(command.video).toEqual({ index: 2, tag: "v0" });
		expect(videoGraph).toContain(
			"[0:2]split=2[vtap][vscan];[vscan]idet@v0,split=3[vfull][vblack][vfreeze]",
		);
		expect(videoGraph).toContain(
			"[vfreeze]tpad=stop=1:stop_mode=clone:stop_from_frame_duration=1,freezedetect@v0=n=-60dB:d=2000ms:log_pts=1,nullsink",
		);
		expect(videoGraph).toContain("[vtap]activeareadetect@v0[vcrop]");
		expect(videoGraph).toContain(
			"[vblack]tpad@v0=stop=1:stop_mode=add:color=white:stop_from_frame_duration=1,blackdetect@v0=d=0:pix_th=0.10:pic_th=0.98:log_pts=1,nullsink",
		);
		expect(command.args.filter((item) => item === "-i")).toHaveLength(1);
		const argv = command.args;
		expect(
			argv.slice(argv.indexOf("-threads"), argv.indexOf("-i") + 2),
		).toEqual([
			"-threads",
			"2",
			"-filter_complex_threads",
			"1",
			"-protocol_whitelist",
			"file",
			"-format_whitelist",
			expect.stringContaining("mxf"),
			"-err_detect",
			"explode",
			"-noautorotate",
			"-i",
			BASE.inputPath,
		]);
		expect(argv.slice(0, 7)).toEqual([
			"-hide_banner",
			"-nostdin",
			"-nostats",
			"-loglevel",
			"repeat+level+info",
			"-progress",
			"pipe:1",
		]);
		expect(argv.slice(argv.indexOf("-filter_complex"))).toEqual([
			"-filter_complex",
			videoGraph,
			"-map",
			"[vfull]",
			"-map",
			"[vcrop]",
			"-fps_mode",
			"passthrough",
			"-f",
			"null",
			"-",
		]);
	});

	it("uses historical filter names only for exact installed revisions", () => {
		const deployed = "n8.1.3-34-ga35157abb9-fileqc14-lgpl1";
		const intermediate = "n9.1-0-g74e4393595-fileqc15-lgpl1";
		const suffix = "01".repeat(16);
		const graphs = (ffmpegVersion?: string) =>
			buildFileQcCommand({
				...BASE,
				probe: {
					...BASE.probe,
					audioStreams: [
						{
							index: 1,
							channels: 2,
							channelLayout: "stereo",
							sampleRate: 48000,
							isDolbyE: false,
						},
					],
				},
				ffmpegVersion,
				rules: { stereoPhase: true, loudnessTimeSeries: true },
				filterInstanceSuffix: suffix,
			}).filterGraphs;
		const modern = graphs();
		expect(modern[0]).toContain(`[vtap]activeareadetect@v0_${suffix}[vcrop]`);
		expect(modern[1]).toContain(":log_measurements=1");
		expect(modern[1]?.match(/:log_instance=1/gu)).toHaveLength(3);
		const oldLogging = modern[1]
			?.replaceAll(":log_instance=", ":log_qc=")
			.replace(":log_measurements=", ":framelog_qc=");
		expect(graphs(deployed)).toEqual([
			modern[0]?.replace("activeareadetect@", "bitovp_active_area@"),
			oldLogging,
		]);
		expect(graphs(intermediate)).toEqual([modern[0], oldLogging]);
		for (const version of [
			"n9.1-0-g74e4393595-fileqc16-lgpl1",
			`${deployed}-other`,
			`${intermediate}-other`,
		]) {
			expect(graphs(version)).toEqual(modern);
		}
	});

	it("binds every named filter while preserving stream labels", () => {
		const options = {
			...BASE,
			probe: {
				...BASE.probe,
				audioStreams: [
					{
						index: 4,
						channels: 2,
						channelLayout: "stereo",
						sampleRate: 48000,
						isDolbyE: false,
					},
				],
			},
			rules: { stereoPhase: true },
		};
		const suffix = "0123456789abcdef".repeat(2);
		const legacy = buildFileQcCommand(options);
		const bound = buildFileQcCommand({
			...options,
			filterInstanceSuffix: suffix,
		});
		expect(bound.args).toEqual(
			legacy.args.map((arg) =>
				arg
					.replace(/@([avp]\d+)/gu, `@$1_${suffix}`)
					.replace("framelog=quiet", "framelog=quiet:log_measurements=1")
					.replace(
						/(astats@[^=]+)=metadata=0:reset=0/gu,
						"$1=metadata=0:reset=0:log_instance=1",
					)
					.replace(
						/(ametadata@.*?=mode=print:key=[^,;[\s]+)/gu,
						"$1:log_instance=1",
					),
			),
		);
		expect(bound.video).toEqual(legacy.video);
		expect(bound.audioTracks).toEqual(legacy.audioTracks);
		expect(bound.phaseStreams).toEqual(legacy.phaseStreams);
		const series = buildFileQcCommand({
			...options,
			filterInstanceSuffix: suffix,
			rules: { ...options.rules, loudnessTimeSeries: true },
		});
		expect(series.loudnessStreams).toEqual([4]);
		expect(series.filterGraphs[1]).toContain(
			`ebur128@a0_${suffix}=peak=true:framelog=info:log_measurements=1`,
		);
		expect(series.outputs).toEqual(legacy.outputs);
		expect(() =>
			buildFileQcCommand({
				...options,
				filterInstanceSuffix: suffix.toUpperCase(),
			}),
		).toThrow(/filter instance suffix/);
	});

	it("drains each track in its own graph and measures phase for known L/R only", () => {
		const command = buildFileQcCommand({
			...BASE,
			probe: {
				videoStreams: [{ index: 2 }],
				audioStreams: [
					{
						index: 6,
						channels: 2,
						channelLayout: "2 channels (FC+LFE)",
						isDolbyE: false,
					},
					{
						index: 4,
						channels: 2,
						channelLayout: "stereo",
						sampleRate: 44100,
						isDolbyE: false,
					},
					{ index: 1, isDolbyE: true },
				],
			},
			rules: {
				stereoPhase: true,
				minimumSilenceMs: 500,
				loudnessTimeSeries: true,
			},
		});
		const [videoGraph, stereoGraph, otherAudioGraph] = command.filterGraphs;
		expect(command.audioTracks).toEqual([
			{ index: 1, tag: "a0", isDolbyE: true },
			{ index: 4, tag: "a1", isDolbyE: false },
			{ index: 6, tag: "a2", isDolbyE: false },
		]);
		expect(
			command.filterGraphs.map((graph) => graph.match(/\[0:\d+\]/gu)),
		).toEqual([["[0:2]"], ["[0:4]"], ["[0:6]"]]);
		expect(command.args.filter((item) => item === "-i")).toHaveLength(1);
		const graphStart = command.args.indexOf("-filter_complex");
		expect(command.args.slice(graphStart, graphStart + 6)).toEqual([
			"-filter_complex",
			videoGraph,
			"-filter_complex",
			stereoGraph,
			"-filter_complex",
			otherAudioGraph,
		]);
		expect(stereoGraph).toContain(
			"[ain1]silencedetect@a1=n=-50dB:d=500ms,astats@a1=metadata=0:reset=0,aresample=osf=dbl,ebur128@a1=peak=true:framelog=info:log_measurements=1[aout1]",
		);
		expect(stereoGraph).toContain(
			"[aphase_in1]asettb=expr=1/sr,asetnsamples=n=44100:p=0,aphasemeter@a1=video=0:rate=1,ametadata@p1=mode=print:key=lavfi.aphasemeter.phase[aphase_out1]",
		);
		expect(otherAudioGraph).toContain(
			"[ain2]silencedetect@a2=n=-50dB:d=500ms,astats@a2=metadata=0:reset=0,aresample=osf=dbl,ebur128@a2=peak=true:framelog=info:log_measurements=1[aout2]",
		);
		expect(otherAudioGraph).not.toContain("aphasemeter");
		expect(command.filterGraphs.join(";")).not.toContain(SCRATCH);
		expect(command.cwd).toBe(SCRATCH);
		expect(command.phaseStreams).toEqual([
			{ stream: 4, samplesPerWindow: 44_100 },
		]);
		expect(command.outputs).toEqual([
			"[vfull]",
			"[vcrop]",
			"[aout1]",
			"[aphase_out1]",
			"[aout2]",
		]);
	});

	it("retains the ordinal of unresolved audio without marking it Dolby E", () => {
		const command = buildFileQcCommand({
			...BASE,
			probe: {
				videoStreams: [{ index: 0 }],
				audioStreams: [
					{ index: 4, channels: 1, isDolbyE: false },
					{ index: 1, isDolbyE: false, excludeFromAnalysis: true },
					{ index: 2, isDolbyE: true },
				],
			},
		});
		expect(command.audioTracks).toEqual([
			{ index: 1, tag: "a0", isDolbyE: false },
			{ index: 2, tag: "a1", isDolbyE: true },
			{ index: 4, tag: "a2", isDolbyE: false },
		]);
		expect(command.filterGraphs.join(";")).not.toMatch(/\[0:[12]\]/);
		expect(command.filterGraphs[1]).toContain("[ain2]silencedetect@a2");
		expect(command.outputs).toEqual(["[vfull]", "[vcrop]", "[aout2]"]);
	});

	it("supports audio-only analysis when the video track is attached cover art", () => {
		const command = buildFileQcCommand({
			...BASE,
			probe: {
				videoStreams: [{ index: 0, attachedPicture: true }],
				audioStreams: [{ index: 1, channels: 2, isDolbyE: false }],
			},
			rules: { stereoPhase: true },
		});
		expect(command.video).toBeNull();
		expect(command.filterGraphs[0]).toContain(
			"[ain0]silencedetect@a0=n=-50dB:d=2000ms,astats@a0=metadata=0:reset=0,aresample=osf=dbl,ebur128@a0=peak=true:framelog=quiet[aout0]",
		);
		expect(command.outputs).toEqual(["[aout0]"]);
		expect(command.args).not.toContain("-fps_mode");
		expect(command.phaseStreams).toEqual([]);
	});

	it("uses only the field-order and requested loudness filters for a targeted scan", () => {
		const probe: FileQcProbe = {
			videoStreams: [{ index: 2 }],
			audioStreams: [{ index: 4, channels: 2, isDolbyE: false }],
		};
		expect(
			buildFileQcCommand({ ...BASE, probe, rules: { signalScan: "TARGETED" } })
				.filterGraphs[1],
		).toContain("[ain0]ebur128@a0=peak=true:framelog=quiet[aout0]");
		expect(
			buildFileQcCommand({
				...BASE,
				probe,
				rules: { signalScan: "TARGETED", loudness: false },
			}).filterGraphs,
		).toEqual(["[0:2]idet@v0[vfull]"]);
	});

	it("keeps native-format audio stats on full scans with loudness disabled", () => {
		const command = buildFileQcCommand({
			...BASE,
			probe: {
				videoStreams: [],
				audioStreams: [{ index: 1, channels: 2, isDolbyE: false }],
			},
			rules: { loudness: false },
		});
		expect(command.args).not.toContain("-noautorotate");
		expect(command.filterGraphs[0]).toContain(
			"[ain0]silencedetect@a0=n=-50dB:d=2000ms,astats@a0=metadata=0:reset=0,aresample=osf=dbl[aout0]",
		);
	});

	it("isolates s64 native sample statistics before the silence conversion", () => {
		const command = buildFileQcCommand({
			...BASE,
			probe: {
				videoStreams: [],
				audioStreams: [
					{ index: 1, channels: 1, isDolbyE: false, codec: "pcm_s64le" },
				],
			},
		});
		const [audioGraph] = command.filterGraphs;
		expect(audioGraph).toContain("[0:1]asplit=3[ain0][aeof0][astats_in0]");
		expect(audioGraph).toContain(
			"[astats_in0]astats@a0=metadata=0:reset=0,aresample=osf=dbl,anullsink",
		);
		expect(audioGraph).toContain("[ain0]aresample=osf=dbl,silencedetect@a0=");
		expect(audioGraph).toContain(
			"ametadata@a0=mode=print:key=bitovp.qc.eof,anullsink",
		);
		expect(command.outputs).toEqual(["[aout0]"]);
	});

	it("limits the decoded audio tracks after Dolby E exclusion", () => {
		const streams = Array.from({ length: 17 }, (_, index) => ({
			index,
			channels: 1,
			isDolbyE: index === 0,
		}));
		const probe = { videoStreams: [], audioStreams: streams };
		const command = buildFileQcCommand({ ...BASE, probe });
		expect(command.audioTracks).toHaveLength(17);
		expect(command.outputs).toHaveLength(16);
		expect(command.outputs[0]).toBe("[aout1]");
		expect(() =>
			buildFileQcCommand({
				...BASE,
				probe: {
					...probe,
					audioStreams: streams.map((stream) => ({
						...stream,
						isDolbyE: false,
					})),
				},
			}),
		).toThrow(/at most 16/);
	});

	it.each([
		[{}, { signalScan: "STRUCTURE_ONLY" }, /signal scan/],
		[{}, { signalScan: "TARGETED", stereoPhase: true }, /Incompatible/],
		[{}, { loudness: false, loudnessTimeSeries: true }, /Incompatible/],
		[{}, { minimumBlackMs: 0 }, /integer milliseconds/],
		[{}, { minimumFreezeMs: Number.NaN }, /integer milliseconds/],
		[{ videoStreams: [{ index: -1 }] }, {}, /stream indices/],
		[{ videoStreams: [{ index: 2 }, { index: 3 }] }, {}, /one video stream/],
		[
			{ audioStreams: [{ index: 2, channels: 2, isDolbyE: false }] },
			{},
			/unique global input stream indices/,
		],
		[
			{
				audioStreams: [
					{ index: 6, channels: 2, channelLayout: "stereo", isDolbyE: false },
				],
			},
			{ stereoPhase: true },
			/audio sample rate/,
		],
		[
			{ audioStreams: [{ index: 6, channels: 0, isDolbyE: false }] },
			{},
			/channel count/,
		],
		[
			{ videoStreams: [], audioStreams: [{ index: 6, isDolbyE: true }] },
			{},
			/no applicable input stream/,
		],
	] as const)("rejects unsupported probe %o and rules %o", (probe, rules, message) => {
		expect(() =>
			buildFileQcCommand({
				...BASE,
				probe: { ...BASE.probe, ...probe },
				rules,
			}),
		).toThrow(message);
	});

	it("requires absolute local paths and positive decoder thread counts", () => {
		expect(() =>
			buildFileQcCommand({
				...BASE,
				inputPath: "https://media.example/file.mp4",
			}),
		).toThrow(/absolute local path/);
		expect(() =>
			buildFileQcCommand({ ...BASE, scratchDir: "scratch" }),
		).toThrow(/absolute local path/);
		expect(() => buildFileQcCommand({ ...BASE, threads: 0 })).toThrow(
			/decoder threads/,
		);
	});
});

it("adds only named, supported FULL taps and preserves existing audio fanout on legacy and targeted scans", () => {
	const attachedPicture = { index: 1, attachedPicture: true };
	const probe = {
		videoStreams: [attachedPicture, { index: 0 }],
		audioStreams: [
			{
				index: 2,
				channels: 2,
				channelLayout: "stereo",
				sampleRate: 48000,
				isDolbyE: false,
			},
			{ index: 3, channels: 2, isDolbyE: true },
			{
				index: 4,
				channels: 6,
				channelLayout: "5.1",
				sampleRate: 48000,
				isDolbyE: false,
			},
			{ index: 5, channels: 2, isDolbyE: false, excludeFromAnalysis: true },
		],
	};
	const suffix = "01".repeat(16);
	const build = (v: number, shadow: boolean, signalScan: "TARGETED" | "FULL") =>
		buildFileQcCommand({
			...BASE,
			probe,
			filterInstanceSuffix: suffix,
			ffmpegVersion: `n9.1-0-g74e4393595-fileqc${v}-lgpl1`,
			rules: {
				signalScan,
				shadow,
				captureScene: signalScan === "FULL",
				loudnessTimeSeries: true,
				stereoPhase: signalScan === "FULL",
			},
		});
	expect(build(16, true, "FULL")).toEqual(build(16, false, "FULL"));
	expect(build(17, true, "TARGETED")).toEqual(build(17, false, "TARGETED"));
	const enabled = build(17, true, "FULL"),
		disabled = build(17, false, "FULL");
	expect(enabled.shadowTracks.map((t) => t.streamIndex)).toEqual([0, 2, 4]);
	expect(enabled.args.filter((a) => a === "-i")).toHaveLength(1);
	expect(
		enabled.filterGraphs.join(";").match(/quiet_missing_end=1/g),
	).toHaveLength(1);
	expect(enabled.filterGraphs.join(";")).toContain(
		"[apair2_0][apair2_1][wave2][ashadow2]",
	);
	expect(disabled.filterGraphs.join(";")).not.toMatch(
		/quiet_missing_end|audioqc|videoqc/,
	);
	expect(enabled.outputs).toEqual(disabled.outputs);
});
