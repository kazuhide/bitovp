import { describe, expect, it } from "vitest";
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
		expect(compile(input, recipe).args).toContain(
			"scale=1440:1080:flags=lanczos,pad=1920:1080:(ow-iw)/2:0:color=black,setsar=sar=1/1:max=65535",
		);
		expect(() => compile(input, { ...recipe, width: 1280 })).toThrow(
			"narrower",
		);
		expect(() =>
			compile(media([{ ...video, codec_name: undefined }]), recipe),
		).toThrow("unidentified stream codec");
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
		expect(telecined.args).toContain(
			"telecine=pattern=23:first_field=top,setfield=tff",
		);
		expect(telecined.args).toContain("tff=1");
		expect(telecined.args).toContain("-write_tmcd");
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
