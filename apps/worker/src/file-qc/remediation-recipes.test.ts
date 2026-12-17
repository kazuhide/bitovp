import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDecodedOrder } from "./remediation-decoded-video";
import {
	buildRemediationCommand,
	buildRemediationLoudnessAnalysis,
	parseRemediationLoudnessStats,
	type RemediationRecipe,
	remediationRecipeSchema,
	type VerifiedRemediationInput,
} from "./remediation-recipes";
import { normalizeFileQcStructure } from "./structure";

function media(
	streams: Record<string, unknown>[],
	path = "/native qc/source secret.mov",
): VerifiedRemediationInput {
	return {
		path,
		structure: normalizeFileQcStructure(
			{ streams, format: { format_name: "mov" } },
			{
				media: {
					track: streams
						.filter(({ codec_type }) => codec_type === "audio")
						.map(({ index, codec_name }) => ({
							"@type": "Audio",
							ID: String(index),
							Format: codec_name === "pcm_s16le" ? "PCM" : "E-AC-3",
						})),
				},
			},
		),
	};
}

const video = {
	index: 0,
	codec_type: "video",
	codec_name: "h264",
	pix_fmt: "yuv420p",
	avg_frame_rate: "30000/1001",
	r_frame_rate: "30000/1001",
	width: 720,
	height: 480,
	sample_aspect_ratio: "8:9",
	display_aspect_ratio: "4:3",
	field_order: "progressive",
};
const audio = {
	index: 1,
	id: "0x1",
	codec_type: "audio",
	codec_name: "pcm_s16le",
	sample_rate: "48000",
	channels: 2,
};
const outputPath = "/native qc/result.mov";
const loudness = {
	kind: "LOUDNESS_2PASS_NORMALIZE",
	targetLufs: -24,
	truePeakDbtp: -2,
	targetLra: 7,
} as const;
const stats = {
	inputI: -33,
	inputTruePeak: -20.12,
	inputLra: 0,
	inputThreshold: -43,
	targetOffset: 0.03,
};

function compile(input: VerifiedRemediationInput, recipe: RemediationRecipe) {
	return buildRemediationCommand({ input, outputPath, recipe });
}

describe("File QC remediation recipes", () => {
	beforeEach(() => {
		vi.stubEnv("BITOVP_AVC_ENCODER", "h264_nvenc");
		vi.stubEnv("BITOVP_VAAPI_DEVICE", undefined);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("accepts only validated arguments and a distinct absolute output", () => {
		const input = media([video]);
		const recipe = { kind: "REMUX_TIMECODE", timecode: "00:00:00;00" } as const;
		expect(() =>
			buildRemediationCommand({
				input,
				outputPath: "/native qc/./other/../source secret.mov",
				recipe,
			}),
		).toThrow("different local file");
		expect(() =>
			buildRemediationCommand({
				input: { ...input, path: "https://example.test/source.mov" },
				outputPath,
				recipe,
			}),
		).toThrow("absolute local path");
		expect(
			remediationRecipeSchema.safeParse({
				kind: "INVERSE_TELECINE",
				order: "tff,scale=1:1",
			}).success,
		).toBe(false);
		expect(
			remediationRecipeSchema.safeParse({
				...recipe,
				timecode: "00:00:00;00;extra",
			}).success,
		).toBe(false);
		expect(
			remediationRecipeSchema.safeParse({
				kind: "NORMALIZE_INTERMEDIATE_CODEC",
				codec: "https://example.test/codec",
			}).success,
		).toBe(false);
	});

	it("uses one named loudness measurement and changes just the selected track", () => {
		const input = media([video, audio, { ...audio, index: 3, id: "0x3" }]);
		expect(() =>
			buildRemediationLoudnessAnalysis({ input, recipe: loudness }),
		).toThrow("identified decodable audio track");
		const recipe = { ...loudness, audioStreamIndex: 3 };
		const analysis = buildRemediationLoudnessAnalysis({ input, recipe });
		expect(analysis.args).toContain("0:3");
		expect(analysis.args).toContain(
			"loudnorm@remediation=I=-24:TP=-2:LRA=7:print_format=json",
		);
		expect(analysis.args.slice(-3)).toEqual(["-f", "null", "-"]);
		expect(analysis.redactedArgv).toContain("<local-input>");
		const applied = buildRemediationCommand({
			input,
			outputPath,
			recipe,
			loudnessStats: stats,
		});
		expect(applied.args).toContain("-n");
		expect(applied.args).toContain("-filter:a:1");
		expect(applied.loudnessAudioOrdinal).toBe(1);
		expect(applied.args).toContain("-c:a:1");
		expect(applied.args).not.toContain("-c:v:0");
		expect(applied.args).toContain("0:1");
		expect(applied.args).toContain("0:3");
		expect(applied.args).toContain(
			"loudnorm@remediation=I=-24:TP=-2:LRA=7:measured_I=-33:measured_TP=-20.12:measured_LRA=0:measured_thresh=-43:offset=0.03:linear=true:print_format=json",
		);
		expect(applied.redactedArgv).not.toContain(input.path);
		expect(applied.redactedArgv.at(-1)).toBe("<local-output>");
		expect(() => compile(input, recipe)).toThrow("pass-one measurement");
		const atmos = media([{ ...audio, codec_name: "eac3" }]);
		atmos.structure.audio = atmos.structure.audio.map((track) => ({
			...track,
			hasAtmos: true,
		}));
		expect(() =>
			buildRemediationLoudnessAnalysis({ input: atmos, recipe: loudness }),
		).toThrow("identified decodable audio track");
	});

	it("requires the named finite measurement and rejects ambiguous summaries", () => {
		const body = JSON.stringify(
			{
				input_i: "-33.00",
				input_tp: "-20.12",
				input_lra: "0.00",
				input_thresh: "-43.00",
				target_offset: "0.03",
			},
			null,
			2,
		);
		const log = `[loudnorm@remediation @ 0x123] [info] \r\n${body}\r\n`;
		expect(parseRemediationLoudnessStats(log)).toEqual(stats);
		expect(() => parseRemediationLoudnessStats(body)).toThrow(
			"one loudness measurement",
		);
		expect(() => parseRemediationLoudnessStats(log + log)).toThrow(
			"one loudness measurement",
		);
		expect(() =>
			parseRemediationLoudnessStats(log.replace("-33.00", "-inf")),
		).toThrow("finite loudness");
	});

	it("adds a centered pillarbox using the measured display aspect ratio", () => {
		const input = media([video, audio]);
		const recipe = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		expect(compile(input, recipe).args).toContainEqual(
			expect.stringContaining(
				"scale=1440:1080:flags=lanczos,pad=1920:1080:(ow-iw)/2:0:color=black,setsar=sar=1/1:max=65535,",
			),
		);
		expect(() => compile(input, { ...recipe, width: 1280 })).toThrow(
			"narrower",
		);
		expect(() =>
			compile(media([{ ...video, codec_name: undefined }]), recipe),
		).toThrow("unidentified stream codec");
	});

	it.each([
		"h264",
		"prores",
		"rawvideo",
	])("requires independent order evidence before processing untagged %s", (codec_name) => {
		const input = media([
			{ ...video, codec_name, field_order: "unknown", nb_frames: "4" },
		]);
		const track = input.structure.video[0];
		if (!track) throw new Error("Missing fixture track");
		const canvas = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		const intra = {
			kind: "NORMALIZE_INTERMEDIATE_CODEC",
			codec: "H264_INTRA_8BIT",
		} as const;
		for (const recipe of [canvas, intra]) {
			expect(() => compile(input, recipe)).toThrow(/source field order/u);
		}
		recordDecodedOrder(track, { scanOrder: "BFF", frameCount: 4 });
		for (const recipe of [canvas, intra]) {
			const result = compile(input, recipe);
			expect(result.avcTarget?.order).toBe("BFF");
			expect(result.args).toContainEqual(
				expect.stringMatching(/:interl=1.*setfield=bff/u),
			);
		}
		vi.stubEnv("BITOVP_AVC_ENCODER", "h264_videotoolbox");
		expect(() => compile(input, canvas)).toThrow(/cannot encode/u);
	});

	it.each([
		["Interlaced", "PROGRESSIVE", "progressive"],
		["Progressive", "BFF", "bb"],
		["Mixed", "TFF", "tt"],
	] as const)("rejects %s scan type when the decoded or declared order is %s", (ScanType, scanOrder, field_order) => {
		vi.stubEnv("BITOVP_AVC_ENCODER", "h264_videotoolbox");
		const input = media([video]);
		input.structure = normalizeFileQcStructure(
			{
				streams: [{ ...video, field_order: undefined }],
				format: { format_name: "mov" },
			},
			{ media: { track: [{ "@type": "Video", ScanType }] } },
		);
		const track = input.structure.video[0];
		if (!track) throw new Error("Missing fixture track");
		expect(track.scanType).toBe(ScanType);
		expect(track.containerScanOrder).toBeNull();
		expect(track.bitstreamScanOrder).toBeNull();
		expect(() =>
			recordDecodedOrder(track, { scanOrder, frameCount: 4 }),
		).toThrow(/field order differs/u);
		const canvas = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		expect(() => compile(input, canvas)).toThrow(/source field order/u);
		const tagged = media([{ ...video, field_order }]);
		const primary = tagged.structure.video[0];
		if (!primary) throw new Error("Missing fixture track");
		primary.scanType = ScanType;
		expect(() => compile(tagged, canvas)).toThrow(/Conflicting scan-order/u);
	});

	it("requires decoded evidence on an untagged progressive-only encoder", () => {
		vi.stubEnv("BITOVP_AVC_ENCODER", "h264_vaapi");
		vi.stubEnv("BITOVP_VAAPI_DEVICE", "/dev/dri/renderD129");
		const input = media([{ ...video, field_order: undefined }]);
		const track = input.structure.video[0];
		if (!track) throw new Error("Missing fixture track");
		const canvas = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		expect(() => compile(input, canvas)).toThrow(/source field order/u);
		recordDecodedOrder(track, { scanOrder: "PROGRESSIVE", frameCount: 4 });
		expect(compile(input, canvas).avcTarget?.order).toBe("PROGRESSIVE");
	});

	it("requires the exact telecine cadence and preserves the field order contract", () => {
		const ntsc = media([video]);
		expect(() =>
			compile(ntsc, { kind: "INVERSE_TELECINE", order: "bff" }),
		).toThrow("verified 3:2 cadence");
		expect(() => compile(ntsc, { kind: "HARD_TELECINE" })).toThrow(
			"24000/1001",
		);
		const film = media([
			{ ...video, avg_frame_rate: "24000/1001", r_frame_rate: "24000/1001" },
		]);
		const telecined = compile(film, { kind: "HARD_TELECINE" });
		expect(telecined.args).toContainEqual(
			expect.stringMatching(
				/^telecine=pattern=23:first_field=top,.*setfield=tff$/u,
			),
		);
		expect(telecined.args).toContain("+ilme+ildct");
		expect(telecined.args).toContain("-write_tmcd");
	});

	it.each([
		["H264_INTRA_8BIT", "nv16", "yuv422p", "tt", "tff"],
		["H264_INTRA_10BIT", "p210le", "yuv422p10le", "bb", "bff"],
	] as const)("requires strict 4:2:2 surfaces and the NVENC intra mode for %s", (codec, surface, pixelFormat, field_order, order) => {
		const input = media([
			{ ...video, disposition: { attached_pic: 1 } },
			audio,
			{ ...video, index: 2, field_order },
		]);
		const result = compile(input, {
			kind: "NORMALIZE_INTERMEDIATE_CODEC",
			codec,
		});
		const arg = (name: string) => {
			const i = result.args.indexOf(`-${name}:v:1`);
			expect(i).toBeGreaterThan(-1);
			return result.args[i + 1];
		};
		expect(arg("c")).toBe("h264_nvenc");
		expect(arg("profile")).toBe("high422");
		expect(arg("g")).toBe("0");
		expect(arg("bf")).toBe("0");
		expect(arg("maxrate")).toBe("100M");
		expect(arg("bufsize")).toBe("100M");
		expect(arg("filter")).toContain(`format=${surface},setfield=${order}`);
		expect(arg("pix_fmt")).toBe(`+${surface}`);
		expect(arg("flags")).toBe("+ilme+ildct");
		expect(result.avcTarget).toMatchObject({
			pixelFormat,
			intra: true,
			order: order.toUpperCase(),
		});
		expect(result.args).not.toContain("-c:v:0");
		expect(result.args.join(" ")).not.toMatch(/x264|openh264|x265/iu);
	});

	it.each([
		"h264_vaapi",
		"h264_videotoolbox",
	])("rejects unsupported formats on %s without choosing a different encoder", (backend) => {
		vi.stubEnv("BITOVP_AVC_ENCODER", backend);
		if (backend === "h264_vaapi")
			vi.stubEnv("BITOVP_VAAPI_DEVICE", "/dev/dri/renderD129");
		const recipe = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		const { args } = compile(media([video]), recipe);
		expect(args).toContain(backend);
		if (backend === "h264_vaapi") {
			expect(args.indexOf("/dev/dri/renderD129")).toBeGreaterThan(0);
			expect(args.indexOf("/dev/dri/renderD129")).toBeLessThan(
				args.indexOf("-i"),
			);
			expect(args).toContainEqual(
				expect.stringMatching(/format=nv12,hwupload$/u),
			);
		} else {
			expect(args).toContain("-allow_sw:v:0");
			expect(args[args.indexOf("-allow_sw:v:0") + 1]).toBe("0");
		}
		for (const delta of [
			{ pix_fmt: "yuv420p10le" },
			{ pix_fmt: "yuv422p" },
			{ field_order: "tt" },
		]) {
			expect(() => compile(media([{ ...video, ...delta }]), recipe)).toThrow(
				/cannot encode/u,
			);
		}
		expect(() =>
			compile(media([video]), {
				kind: "NORMALIZE_INTERMEDIATE_CODEC",
				codec: "H264_INTRA_8BIT",
			}),
		).toThrow(/cannot encode/u);
	});

	it("selects High 10 via strict P010 and refuses interlaced 4:4:4 on NVENC", () => {
		const recipe = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		const high10 = compile(
			media([{ ...video, pix_fmt: "yuv420p10le" }]),
			recipe,
		);
		expect(high10.args).toContain("+p010le");
		expect(high10.args).not.toContain("-profile:v:0");
		for (const pix_fmt of ["yuv444p", "yuv444p10le"]) {
			const input = media([{ ...video, pix_fmt }]);
			expect(compile(input, recipe).args).toContain("high444p");
			expect(() =>
				compile(media([{ ...video, pix_fmt, field_order: "tt" }]), recipe),
			).toThrow(/cannot encode/u);
		}
	});

	it.each([
		["Full", "Container", "pc"],
		["Limited", "Stream", "tv"],
		["Unrecognized", "Container / Stream", null],
	] as const)("uses %s range evidence from %s for every scale", (colour_range, colour_range_Source, range) => {
		const input = media([video]);
		input.structure = normalizeFileQcStructure(
			{ streams: [video], format: { format_name: "mov" } },
			{
				media: {
					track: [{ "@type": "Video", colour_range, colour_range_Source }],
				},
			},
		);
		const result = compile(input, {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		});
		expect(result.avcTarget?.range).toBe(range);
		const graph = result.args[result.args.indexOf("-filter:v:0") + 1];
		const scales = graph
			?.split(",")
			.filter((filter) => filter.startsWith("scale="));
		expect(scales).toHaveLength(2);
		for (const scale of scales ?? []) {
			if (range)
				expect(scale).toContain(`in_range=${range}:out_range=${range}`);
			else expect(scale).not.toMatch(/(?:in|out)_range=/u);
		}
		const flag = result.args.indexOf("-color_range:v:0");
		if (range) expect(result.args[flag + 1]).toBe(range);
		else expect(flag).toBe(-1);
	});

	it.each([
		["yuv420p", "pc", "Limited", "Container"],
		["yuv420p", "tv", "Full", "Stream"],
		["yuvj420p", undefined, "Limited", "Stream"],
	] as const)("rejects conflicting %s, %s and %s input evidence", (pix_fmt, color_range, colour_range, colour_range_Source) => {
		const input = media([video]);
		input.structure = normalizeFileQcStructure(
			{
				streams: [{ ...video, pix_fmt, color_range }],
				format: { format_name: "mov" },
			},
			{
				media: {
					track: [{ "@type": "Video", colour_range, colour_range_Source }],
				},
			},
		);
		expect(() =>
			compile(input, {
				kind: "NORMALIZE_INTERMEDIATE_CODEC",
				codec: "H264_INTRA_8BIT",
			}),
		).toThrow("Conflicting color range");
	});

	it("preserves full range, rejects unknown or grayscale surfaces, and never invokes a GPU for remux", () => {
		const recipe = {
			kind: "PILLARBOX_SCALE_PAD",
			width: 1920,
			height: 1080,
		} as const;
		const full = compile(media([{ ...video, pix_fmt: "yuvj444p" }]), recipe);
		expect(full.args).toContain("+yuv444p");
		expect(full.args).toContain("-color_range:v:0");
		expect(full.avcTarget).toMatchObject({
			pixelFormat: "yuv444p",
			range: "pc",
		});
		for (const pix_fmt of ["gray", "gray10le", "unknown", undefined]) {
			expect(() => compile(media([{ ...video, pix_fmt }]), recipe)).toThrow();
		}
		vi.stubEnv("BITOVP_AVC_ENCODER", "cloud");
		expect(() => compile(media([video]), recipe)).toThrow();
		const copied = compile(media([video]), {
			kind: "REMUX_TIMECODE",
			timecode: "00:00:00:00",
		});
		expect(copied.avcTarget).toBeUndefined();
	});

	it("copies remux packets and rejects impossible timecode or audio mappings", () => {
		const input = media([
			video,
			audio,
			{
				index: 2,
				codec_type: "data",
				tags: { timecode: "01:00:00;00" },
			},
		]);
		const rewrap = compile(input, {
			kind: "REMUX_TIMECODE",
			timecode: "02:01:00;02",
		});
		expect(rewrap.args).toContain("02:01:00;02");
		expect(rewrap.args).not.toContain("0:2");
		expect(rewrap.args).not.toContain("-c:v:0");
		expect(() =>
			compile(input, { kind: "REMUX_TIMECODE", timecode: "02:01:00;00" }),
		).toThrow("skipped drop-frame number");

		const donor = media(
			[audio, { ...audio, index: 2, id: "0x2" }],
			"/native qc/donor.mov",
		);
		const recipe = {
			kind: "REMUX_AUDIO_PASSTHROUGH",
			audioStreamIndexes: [2],
		} as const;
		const copied = buildRemediationCommand({
			input,
			audioSource: donor,
			outputPath,
			recipe: { ...recipe, audioStreamIndexes: [2] },
		});
		expect(copied.args).toContain("1:2");
		expect(copied.args).toContain("0:0");
		expect(copied.args).not.toContain("0:1");
		expect(copied.redactedArgv).toContain("<local-audio>");
		expect(() =>
			buildRemediationCommand({
				input,
				audioSource: donor,
				outputPath,
				recipe: { ...recipe, audioStreamIndexes: [9] },
			}),
		).toThrow("identified audio stream");
		expect(() =>
			buildRemediationCommand({
				input,
				audioSource: donor,
				outputPath: donor.path,
				recipe: { ...recipe, audioStreamIndexes: [2] },
			}),
		).toThrow("different local file");
	});
});

it("CPU-only rejects video conversion before running a tool and keeps rewrap available", ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const input = media([video]);
	for (const recipe of [
		{ kind: "HARD_TELECINE" },
		{ kind: "INVERSE_TELECINE", order: "tff" },
		{ kind: "PILLARBOX_SCALE_PAD", width: 1920, height: 1080 },
		{ kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_8BIT" },
	] as const)
		expect(() => compile(input, recipe)).toThrow("LOCAL_GPU_DISABLED");
	expect(
		compile(input, { kind: "REMUX_TIMECODE", timecode: "00:00:00;00" }).args,
	).toContain("copy");
});
