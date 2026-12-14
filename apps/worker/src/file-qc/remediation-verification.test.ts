import { qcProfileRulesSchema } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { createFileQcParser } from "./parser";
import {
	createRemediationDecodedVideoReader,
	needsDecodedOrder,
	recordDecodedOrder,
	remediationFrameCount,
} from "./remediation-decoded-video";
import {
	expectedRemediationCadence,
	readRemediationVerification,
	remediationStructureMismatches,
} from "./remediation-verification";
import { normalizeFileQcStructure } from "./structure";

const timecodeRecipe = {
	kind: "REMUX_TIMECODE",
	timecode: "01:00:00:00",
} as const;
const canvasRecipe = {
	kind: "PILLARBOX_SCALE_PAD",
	width: 256,
	height: 96,
} as const;
const codecRecipe = {
	kind: "NORMALIZE_INTERMEDIATE_CODEC",
	codec: "H264_INTRA_10BIT",
} as const;
const canvasVideo = {
	index: 0,
	codec_type: "video",
	codec_name: "h264",
	width: 256,
	height: 96,
	pix_fmt: "yuv422p10le",
	sample_aspect_ratio: "1:1",
	profile: "High 4:2:2 Intra",
	tags: { timecode: timecodeRecipe.timecode },
};
const tmcd = {
	index: 1,
	codec_type: "data",
	codec_tag_string: "tmcd",
	tags: { timecode: timecodeRecipe.timecode },
};
const media = (streams: object[]) =>
	normalizeFileQcStructure(
		{ format: { format_name: "mov" }, streams },
		{ media: { track: [] } },
	);

describe("remediation result evidence", () => {
	it("uses a complete uniform decode without changing probe declarations", () => {
		const track = media([{ ...canvasVideo, nb_frames: "10" }]).video[0];
		if (!track) throw new Error("No primary track");
		expect(track.declaredFrameCount).toBe(10);
		expect(() =>
			recordDecodedOrder(track, { scanOrder: null, frameCount: 10 }),
		).toThrow(/consistent/);
		expect(() =>
			recordDecodedOrder(track, { scanOrder: "TFF", frameCount: 9 }),
		).toThrow(/consistent/);
		expect(track.bitstreamScanOrder).toBeNull();
		expect(needsDecodedOrder(track)).toBe(true);
		recordDecodedOrder(track, { scanOrder: "TFF", frameCount: 10 });
		expect(needsDecodedOrder(track)).toBe(false);
		expect(track.bitstreamScanOrder).toBeNull();
		expect(track.ffprobeScanOrder).toBeNull();
		expect(track.containerScanOrder).toBeNull();
		expect(() =>
			recordDecodedOrder(track, { scanOrder: "BFF", frameCount: 10 }),
		).toThrow(/field order differs/u);
	});

	it("retains the measured count without deriving field parity from an interlaced label", () => {
		const track = media([canvasVideo]).video[0];
		if (!track) throw new Error("Missing fixture track");
		track.scanType = "Interlaced";
		expect(needsDecodedOrder(track)).toBe(true);
		expect(remediationFrameCount(track)).toBeNull();
		recordDecodedOrder(track, { scanOrder: "BFF", frameCount: 11 });
		expect(remediationFrameCount(track)).toBe(11);
		expect(track.declaredFrameCount).toBeNull();
		expect(() =>
			recordDecodedOrder(track, { scanOrder: "BFF", frameCount: 10 }),
		).toThrow(/consistent/u);
		expect(remediationFrameCount(track)).toBe(11);
	});

	it("requires a known target and a matching complete decode for an untagged MOV", () => {
		const structure = media([canvasVideo]);
		const track = structure.video[0];
		if (!track) throw new Error("Missing fixture track");
		const target = {
			pixelFormat: "yuv422p10le",
			range: null,
			order: "TFF",
			intra: true,
		} as const;
		track.containerScanOrder = "TFF";
		expect(needsDecodedOrder(track)).toBe(true);
		expect(
			remediationStructureMismatches([codecRecipe], structure, target),
		).toHaveLength(1);
		expect(() =>
			recordDecodedOrder(track, { scanOrder: "BFF", frameCount: 10 }),
		).toThrow(/field order differs/u);
		expect(needsDecodedOrder(track)).toBe(true);
		recordDecodedOrder(track, { scanOrder: "TFF", frameCount: 10 });
		expect(
			remediationStructureMismatches([codecRecipe], structure, target),
		).toEqual([]);
		for (const order of [null, "BFF"] as const) {
			expect(
				remediationStructureMismatches([codecRecipe], structure, {
					...target,
					order,
				}),
			).toHaveLength(1);
		}
	});

	it("rejects a progressive output with an unpaired interlaced scan type", () => {
		const target = {
			pixelFormat: "yuv422p10le",
			range: null,
			order: "PROGRESSIVE",
			intra: true,
		} as const;
		const output = media([{ ...canvasVideo, field_order: "progressive" }]);
		const video = output.video[0];
		if (!video) throw new Error("Missing fixture track");
		video.scanType = "Interlaced";
		for (const plan of [target, undefined]) {
			expect(
				remediationStructureMismatches([codecRecipe], output, plan),
			).toHaveLength(1);
		}
		video.scanType = "Progressive";
		expect(
			remediationStructureMismatches([codecRecipe], output, target),
		).toEqual([]);
	});

	it("requires a physical timecode track with the requested first address", () => {
		expect(
			remediationStructureMismatches(
				[timecodeRecipe],
				media([canvasVideo, tmcd]),
			),
		).toEqual([]);
		expect(
			remediationStructureMismatches([timecodeRecipe], media([canvasVideo])),
		).toMatchObject([{ ruleId: "REMEDIATION_TIMECODE_MISMATCH" }]);
		expect(
			remediationStructureMismatches(
				[timecodeRecipe],
				media([canvasVideo, { ...tmcd, tags: { timecode: "01:00:00;00" } }]),
			),
		).toMatchObject([{ ruleId: "REMEDIATION_TIMECODE_MISMATCH" }]);
	});

	it("identifies a wrong canvas or a non-intra/wrong precision video profile", () => {
		expect(
			remediationStructureMismatches(
				[canvasRecipe, codecRecipe],
				media([canvasVideo]),
			),
		).toEqual([]);
		const wrong = media([
			{
				...canvasVideo,
				width: 254,
				sample_aspect_ratio: "4:3",
				profile: "High 4:2:2",
				pix_fmt: "yuv422p",
			},
		]);
		expect(
			remediationStructureMismatches([canvasRecipe, codecRecipe], wrong),
		).toMatchObject([
			{ ruleId: "REMEDIATION_CANVAS_MISMATCH" },
			{ ruleId: "REMEDIATION_CODEC_MISMATCH" },
		]);
	});

	it("refuses a silent encoder, precision, range or field order change before handing off the file", () => {
		const target = {
			pixelFormat: "yuv422p10le",
			range: "tv",
			order: "TFF",
			intra: true,
		} as const;
		const output = { ...canvasVideo, field_order: "tt", color_range: "tv" };
		expect(
			remediationStructureMismatches([codecRecipe], media([output]), target),
		).toEqual([]);
		for (const delta of [
			{ codec_name: "hevc" },
			{ pix_fmt: "yuv422p" },
			{ pix_fmt: "yuv420p10le" },
			{ profile: "High 4:2:2" },
			{ field_order: "progressive" },
			{ field_order: "bb" },
			{ field_order: undefined },
			{ color_range: "pc" },
			{ color_range: undefined },
		]) {
			expect(
				remediationStructureMismatches(
					[codecRecipe],
					media([{ ...output, ...delta }]),
					target,
				),
			).toContainEqual(
				expect.objectContaining({ ruleId: "REMEDIATION_AVC_MISMATCH" }),
			);
		}
		const conflict = media([output]);
		const primary = conflict.video[0];
		if (!primary) throw new Error("Missing primary track");
		primary.containerScanOrder = "BFF";
		expect(
			remediationStructureMismatches([codecRecipe], conflict, target),
		).toHaveLength(1);
	});

	it("accepts a full-range 8-bit Intra alias only with consistent range evidence", () => {
		const recipe = { ...codecRecipe, codec: "H264_INTRA_8BIT" } as const;
		const target = {
			pixelFormat: "yuv422p",
			range: "pc",
			order: "TFF",
			intra: true,
		} as const;
		const output = { ...canvasVideo, field_order: "tt", pix_fmt: "yuvj422p" };
		const structure = media([output]);
		for (const plan of [undefined, target]) {
			expect(remediationStructureMismatches([recipe], structure, plan)).toEqual(
				[],
			);
			expect(
				remediationStructureMismatches(
					[recipe],
					media([{ ...output, color_range: "tv" }]),
					plan,
				),
			).not.toEqual([]);
		}
		expect(
			remediationStructureMismatches([codecRecipe], structure),
		).toHaveLength(1);
		expect(
			remediationStructureMismatches([recipe], structure, {
				...target,
				range: "tv",
			}),
		).toHaveLength(1);
	});

	it("uses paired container and bitstream ranges and rejects contradictory output evidence", () => {
		const target = {
			pixelFormat: "yuv422p10le",
			range: "pc",
			order: "TFF",
			intra: true,
		} as const;
		const check = (
			ffprobe: string | null,
			container: string | null,
			bitstream: string | null,
		) => {
			const output = media([{ ...canvasVideo, field_order: "tt" }]);
			const primary = output.video[0];
			if (!primary) throw new Error("Missing primary track");
			primary.color.range = { ffprobe, container, bitstream, matches: null };
			return remediationStructureMismatches([codecRecipe], output, target);
		};
		expect(check(null, "Full", null)).toEqual([]);
		expect(check(null, null, "Full")).toEqual([]);
		expect(check("pc", "Full", "Full")).toEqual([]);
		expect(check("pc", "Limited", null)).toHaveLength(1);
		expect(check("pc", null, "Limited")).toHaveLength(1);
		expect(check(null, "Full", "Limited")).toHaveLength(1);
		expect(check(null, "Unrecognized", null)).toHaveLength(1);
	});

	it("requires High 10 profile evidence after automatic profile selection", () => {
		const target = {
			pixelFormat: "yuv420p10le",
			range: null,
			order: "PROGRESSIVE",
			intra: false,
		} as const;
		const check = (profile: string | undefined) =>
			remediationStructureMismatches(
				[canvasRecipe],
				media([
					{
						...canvasVideo,
						pix_fmt: target.pixelFormat,
						profile,
						field_order: "progressive",
					},
				]),
				target,
			);
		expect(check("High 10")).toEqual([]);
		for (const profile of ["High", "Multiview High", undefined]) {
			expect(check(profile)).toMatchObject([
				{ ruleId: "REMEDIATION_AVC_MISMATCH" },
			]);
		}
	});

	it("requires consistent decoded field evidence through the final frame", () => {
		const read = (lastOrder: string) => {
			const reader = createRemediationDecodedVideoReader(() => {});
			reader.write(
				Buffer.from(
					"frame|key_frame=1|pts=0|duration=1|interlaced_frame=1|top_field_first=1\n" +
						`frame|key_frame=1|pts=1|duration=1|interlaced_frame=1|top_field_first=${lastOrder}\n` +
						"stream|time_base=1/25\n",
				),
			);
			return reader.finish().scanOrder;
		};
		expect(read("1")).toBe("TFF");
		expect(read("0")).toBeNull();
		expect(read("?")).toBeNull();
	});

	it("observes the decoded terminal frame duration and rejects gaps", () => {
		const source = expectedRemediationCadence(
			{ kind: "HARD_TELECINE" },
			4,
		).source;
		const measure = (delta: number, lastDuration: number) => {
			const reader = createRemediationDecodedVideoReader(() => {});
			const rows = Array.from(
				{ length: 4 },
				(_, i) =>
					`frame|key_frame=1|pts=${i * 1001 + (i === 3 ? delta : 0)}|duration=${i === 3 ? lastDuration : 1001}|interlaced_frame=0|top_field_first=0\n`,
			).join("");
			const bytes = Buffer.from(`${rows}stream|time_base=1/24000\n`);
			reader.write(bytes.subarray(0, 43));
			reader.write(bytes.subarray(43));
			return reader.finish().matchesCadence(source, "PROGRESSIVE");
		};
		expect(measure(0, 1001)).toBe(true);
		expect(measure(1, 1001)).toBe(false);
		expect(measure(0, 1000)).toBe(false);
	});

	it("verifies output audio ordinal 16 after withholding a confirmed Dolby E track", async () => {
		const recipe = {
			kind: "LOUDNESS_2PASS_NORMALIZE",
			audioStreamIndex: 17,
			targetLufs: -24,
			truePeakDbtp: -2,
			targetLra: 5.5,
		};
		const verification = readRemediationVerification([recipe], {
			loudnessTargets: [
				{
					audioOrdinal: 16,
					recipeIndex: 0,
					targetCentiLufs: -2400,
					maximumCentiDbTp: -200,
				},
			],
		});
		expect(verification.loudness).toEqual([
			{ audioOrdinal: 16, targetLufs: -24, maximumDbTp: -2, maximumLra: 5.5 },
		]);
		const streams = Array.from({ length: 17 }, (_, ordinal) => ({
			index: ordinal + 1,
			codec_type: "audio",
			codec_name: ordinal === 0 ? "dolby_e" : "pcm_s24le",
			channels: 2,
		}));
		const structure = normalizeFileQcStructure(
			{ format: { format_name: "mov", duration: "2" }, streams },
			{
				media: {
					track: streams.map(({ codec_name, index }) => ({
						"@type": "Audio",
						StreamOrder: index,
						Format: codec_name === "dolby_e" ? "Dolby E" : "PCM",
					})),
				},
			},
		);
		expect(structure.audio[0]?.isDolbyE).toBe(true);
		const parser = createFileQcParser({
			durationMs: 2000,
			videoTracks: [],
			audioTracks: structure.audio.map((track) => ({
				stream: track.index,
				isDolbyE: track.isDolbyE === true,
			})),
		});
		for (let ordinal = 1; ordinal <= 16; ordinal++) {
			parser.writeStderr(
				`[ebur128@a${ordinal} @ 0x${ordinal.toString(16)}] [info] Summary:\n  Integrated loudness:\n    I: -24.0 LUFS\n  Loudness range:\n    LRA: 5.4 LU\n  True peak:\n    Peak: -2.1 dBFS\n`,
			);
		}
		parser.writeProgress("out_time_us=2000000\nprogress=end\n");
		const report = await evaluateFileQcSignals({
			structure,
			analysis: parser.finish(),
			profile: qcProfileRulesSchema.parse({
				formatVersion: 1,
				standardProfile: "STANDARD_FULL_GUARD",
			}),
			artifactConstraints: [],
			direction: "OUTPUT",
			requiresSignals: true,
			requiresMeasuredLoudness: true,
			remediation: verification,
			signal: new AbortController().signal,
		});
		expect(report.verdict, JSON.stringify(report.findings)).toBe("PASS");
	});
});
