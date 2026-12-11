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
			"[0:2]idet@v0,split=4[vfull][vtap][vblack][vfreeze]",
		);
		expect(videoGraph).toContain(
			"[vfreeze]tpad=stop=1:stop_mode=clone,freezedetect@v0=n=-60dB:d=2000ms,nullsink",
		);
		expect(videoGraph).toContain(
			"[vtap]select='isnan(prev_selected_t)+gte(t-prev_selected_t,1)',cropdetect@v0=limit=0.09411765:round=2:reset=1:skip=0[vcrop]",
		);
		expect(videoGraph).toContain(
			"tpad=stop=1:stop_mode=add:color=white,blackdetect@v0=d=0:",
		);
		expect(videoGraph).toContain(
			"metadata@v0=mode=print:key=bitovp.qc.eof,nullsink",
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

	it("binds every named filter while preserving stream labels and sidecar names", () => {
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
			legacy.args.map((arg) => arg.replace(/@([av]\d+)/gu, `@$1_${suffix}`)),
		);
		expect(bound.video).toEqual(legacy.video);
		expect(bound.audioTracks).toEqual(legacy.audioTracks);
		expect(bound.phaseFiles).toEqual(legacy.phaseFiles);
		const series = buildFileQcCommand({
			...options,
			filterInstanceSuffix: suffix,
			rules: { ...options.rules, loudnessTimeSeries: true },
		});
		expect(series.loudnessStreams).toEqual([4]);
		expect(series.loudnessFiles).toEqual([
			{ index: 4, path: `${SCRATCH}/loudness-a0.txt` },
		]);
		expect(series.filterGraphs[1]).toContain(
			`ametadata=mode=delete,ebur128@a0_${suffix}=peak=true:framelog=quiet:metadata=1`,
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
			"[ain1]silencedetect@a1=n=-50dB:d=500ms,astats@a1=metadata=0:reset=0,aresample=osf=dbl,ametadata=mode=delete,ebur128@a1=peak=true:framelog=quiet:metadata=1,asplit=3[aout1][aloudness1][aphase_in1]",
		);
		expect(stereoGraph).toContain(
			"[aphase_in1]asetnsamples=n=44100:p=0,aphasemeter@a1=video=0:rate=1,ametadata=mode=print:key=lavfi.aphasemeter.phase:file=phase-a1.txt[aphase_out1]",
		);
		expect(otherAudioGraph).toContain(
			"[ain2]silencedetect@a2=n=-50dB:d=500ms,astats@a2=metadata=0:reset=0,aresample=osf=dbl,ametadata=mode=delete,ebur128@a2=peak=true:framelog=quiet:metadata=1,asplit=2[aout2][aloudness2]",
		);
		expect(otherAudioGraph).not.toContain("aphasemeter");
		expect(command.filterGraphs.join(";")).not.toContain(SCRATCH);
		expect(command.cwd).toBe(SCRATCH);
		expect(command.phaseFiles).toEqual([
			{ index: 4, tag: "a1", path: `${SCRATCH}/phase-a1.txt` },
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
		expect(command.phaseFiles).toEqual([]);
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

	it("requires a local path and refuses an input that is also a phase sidecar", () => {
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
		expect(() =>
			buildFileQcCommand({
				...BASE,
				inputPath: `${SCRATCH}/./phase-a0.txt`,
				probe: {
					videoStreams: [],
					audioStreams: [
						{
							index: 0,
							channels: 2,
							channelLayout: "stereo",
							isDolbyE: false,
							sampleRate: 48_000,
						},
					],
				},
				rules: { stereoPhase: true },
			}),
		).toThrow(/conflicts with a phase sidecar/);
	});
});
