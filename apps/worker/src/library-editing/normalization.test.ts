import { describe, expect, it, vi } from "vitest";
import {
	buildNormalizationRecipe,
	inspectNormalizationSourceMetadata,
	probeEditingNormalizationSource,
	validateNormalizationVideoIndex,
} from "./normalization";
import { MediaOperationError, runMediaProcess } from "./process";

vi.mock("./process", async (original) => ({
	...(await original<typeof import("./process")>()),
	runMediaProcess: vi.fn(),
}));

const probe = (fps = "24/1", frames = 48) => ({
	format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
	streams: [
		{
			codec_type: "video",
			codec_name: "h264",
			codec_tag_string: "avc1",
			pix_fmt: "yuv420p",
			field_order: "progressive",
			sample_aspect_ratio: "1:1",
			r_frame_rate: fps,
			avg_frame_rate: fps,
			time_base: "1/120000",
			start_time: "0.000000",
			duration: String(
				frames / (Number(fps.split("/")[0]) / Number(fps.split("/")[1])),
			),
			nb_frames: String(frames),
			width: 320,
			height: 180,
			color_primaries: "bt709",
			color_transfer: "bt709",
			color_space: "bt709",
			color_range: "tv",
		},
	],
});

describe("indexed SDR normalization admission", () => {
	it.each([
		["24/1", 48, 60],
		["25/1", 50, 60],
		["30000/1001", 60, 60],
		["30/1", 60, 60],
	] as const)("maps %s to CFR30 without extending the source end", (fps, frames, outputFrames) => {
		const source = inspectNormalizationSourceMetadata(probe(fps, frames));
		const recipe = buildNormalizationRecipe(source);
		expect(recipe.outputFrameCount).toBe(outputFrames);
		expect(recipe.sourceFrameIndex).toHaveLength(outputFrames);
		for (const [j, sourceFrame] of recipe.sourceFrameIndex.entries())
			expect(sourceFrame).toBe(
				Math.floor((j * source.fps.num) / (30 * source.fps.den)),
			);
		expect(recipe.videoFilter).toContain("round=up");
	});
	it("uses integer rational arithmetic for a partial final frame", () => {
		const recipe = buildNormalizationRecipe(
			inspectNormalizationSourceMetadata(probe("24/1", 49)),
		);
		expect(recipe.outputFrameCount).toBe(61);
		expect(recipe.sourceEndUs).toBe(2_033_334);
		expect(recipe.sourceFrameIndex.at(-1)).toBe(48);
	});
	it.each([
		{ color_transfer: "smpte2084" },
		{ color_transfer: "arib-std-b67" },
		{ color_primaries: "bt2020" },
		{ color_transfer: "unknown" },
		{ pix_fmt: "yuv420p10le" },
		{ codec_tag_string: "encv" },
		{ field_order: "tt" },
		{ sample_aspect_ratio: "0:1" },
		{ sample_aspect_ratio: "1:0" },
		{ sample_aspect_ratio: "N/A" },
		{ sample_aspect_ratio: undefined },
		{ sample_aspect_ratio: "2/1" },
		{ sample_aspect_ratio: "65536:409" },
		{ sample_aspect_ratio: "2:1", display_aspect_ratio: "16:9" },
		{ sample_aspect_ratio: "4:3" }, // 135 lines cannot be rounded here within tolerance.
		{ sample_aspect_ratio: "2:1", tags: { rotate: "90" } },
		{
			sample_aspect_ratio: "2:1",
			side_data_list: [{ side_data_type: "Display Matrix", rotation: 0 }],
		},
		{
			sample_aspect_ratio: "2:1",
			side_data_list: [
				{ side_data_type: "Frame Cropping", crop_left: 8, crop_right: 8 },
			],
		},
		{ avg_frame_rate: "23/1" },
		{ r_frame_rate: "60/1", avg_frame_rate: "60/1" },
		{ start_time: "1.000000" },
		{ tags: { rotate: "90" } },
		{ side_data_list: [{ rotation: -90 }] },
		{ color_range: "pc" },
	])("refuses unsupported or ambiguous source metadata %j", (change) => {
		const input = probe();
		Object.assign(input.streams[0] ?? {}, change);
		expect(() => inspectNormalizationSourceMetadata(input)).toThrow();
	});
	it("refuses a second video or unrecognized stream instead of silently dropping it", () => {
		const input = probe();
		input.streams.push({
			...input.streams[0],
		} as (typeof input.streams)[number]);
		expect(() => inspectNormalizationSourceMetadata(input)).toThrow();
	});
	it.each([
		[1920, 1080, "540:409", 1920, 818],
		[1280, 720, "540:409", 1280, 546],
		[960, 540, "540:409", 960, 410],
		[320, 180, "2:1", 320, 90],
		[720, 480, "8:9", 640, 480],
	] as const)("maps %ix%i at %s to square pixels", (width, height, sar, w, h) => {
		const raw = probe();
		Object.assign(raw.streams[0] ?? {}, {
			width,
			height,
			sample_aspect_ratio: sar,
		});
		const metadata = inspectNormalizationSourceMetadata(raw);
		const [num, den] = sar.split(":").map(Number);
		expect(metadata).toMatchObject({
			width,
			height,
			sampleAspectRatio: { num, den },
		});
		const recipe = buildNormalizationRecipe(metadata);
		expect(recipe.videoFilter).toContain(`scale=${w}:${h}`);
		expect(recipe.videoFilter).toMatch(/,setsar=1\/1$/);
		expect(recipe.sourceFrameIndex).toEqual(
			buildNormalizationRecipe(inspectNormalizationSourceMetadata(probe()))
				.sourceFrameIndex,
		);
	});
	it("accepts bounded ffprobe DAR reduction only when the exact DAR exceeds its term cap", () => {
		const raw = probe();
		const v = raw.streams[0] ?? {};
		Object.assign(v, {
			width: 1920,
			height: 818,
			sample_aspect_ratio: "1200:1001",
			display_aspect_ratio: "840511:298709",
		});
		expect(inspectNormalizationSourceMetadata(raw).sampleAspectRatio).toEqual({
			num: 1200,
			den: 1001,
		});
		Object.assign(v, { display_aspect_ratio: "16:9" });
		expect(() => inspectNormalizationSourceMetadata(raw)).toThrow();
		Object.assign(v, {
			width: 960,
			height: 540,
			sample_aspect_ratio: "540:409",
			display_aspect_ratio: "959993:408997",
		});
		expect(() => inspectNormalizationSourceMetadata(raw)).toThrow();
	});
	it("requires one stable decoded geometry throughout anamorphic sources", () => {
		const raw = probe("24/1", 3);
		Object.assign(raw.streams[0] ?? {}, { sample_aspect_ratio: "2:1" });
		const source = inspectNormalizationSourceMetadata(raw);
		const rows =
			"0,320,180,0,0,0,0,2:1\n5000,320,180,0,0,0,0,2:1\n10000,320,180,0,0,0,0,2:1";
		expect(validateNormalizationVideoIndex(source, rows)).toMatch(
			/^[a-f0-9]{64}$/,
		);
		for (const changed of [
			"320,180,0,0,0,0,1:1",
			"320,180,0,0,0,0,N/A",
			"640,360,0,0,0,0,2:1",
			"320,184,0,0,0,0,2:1",
			"320,180,0,0,0,0,2:1,0",
			"320,180,0,0,8,8,2:1",
			"320,180",
		]) {
			expect(() =>
				validateNormalizationVideoIndex(
					source,
					rows.replace("5000,320,180,0,0,0,0,2:1", `5000,${changed}`),
				),
			).toThrow("UNSUPPORTED_MEDIA");
		}
	});
	it.each([
		["2:1", "OUTPUT_LIMIT", "UNSUPPORTED_MEDIA"],
		["1:1", "OUTPUT_LIMIT", "OUTPUT_LIMIT"],
		["2:1", "CANCELED", "CANCELED"],
		["2:1", "TIMED_OUT", "TIMED_OUT"],
		["2:1", "PROCESS_FAILED", "PROCESS_FAILED"],
	] as const)("maps only anamorphic video index overflow to an unsupported optional input (%s, %s)", async (sar, reason, expected) => {
		const raw = probe();
		Object.assign(raw.streams[0] ?? {}, { sample_aspect_ratio: sar });
		const run = vi.mocked(runMediaProcess).mockReset();
		run
			.mockResolvedValueOnce({ stdout: JSON.stringify(raw), stderr: "" })
			.mockRejectedValueOnce(new MediaOperationError(reason));
		await expect(
			probeEditingNormalizationSource({ sourcePath: "/input.mp4" }),
		).rejects.toMatchObject({ code: expected });
		expect(run).toHaveBeenCalledTimes(2);
		const args = run.mock.calls[1]?.[1];
		expect(args).toContain("v:0");
		if (sar === "2:1") {
			expect(args).toEqual(expect.arrayContaining(["-flags:v", "+unaligned"]));
			expect(args).toContain(
				"frame=best_effort_timestamp,width,height,crop_top,crop_bottom,crop_left,crop_right,sample_aspect_ratio:frame_tags=:frame_side_data=rotation",
			);
		}
	});

	it("uses the original recipe and receipt shape for square pixels", () => {
		const metadata = inspectNormalizationSourceMetadata(probe());
		expect(metadata).not.toHaveProperty("sampleAspectRatio");
		expect(buildNormalizationRecipe(metadata).videoFilter).toBe(
			"fps=fps=30:start_time=0:round=up:eof_action=pass,trim=end_frame=60,setpts=N/(30*TB),setsar=1/1",
		);
	});
	it("verifies every original PTS before indexing the resample", () => {
		const source = inspectNormalizationSourceMetadata(probe());
		const timestamps = Array.from({ length: 48 }, (_, index) =>
			String(index * 5000),
		).join("\n");
		expect(validateNormalizationVideoIndex(source, timestamps)).toMatch(
			/^[a-f0-9]{64}$/,
		);
		const changed = timestamps.replace("25000\n", "25001\n");
		expect(() => validateNormalizationVideoIndex(source, changed)).toThrow();
		expect(() =>
			validateNormalizationVideoIndex(
				source,
				timestamps.split("\n").slice(1).join("\n"),
			),
		).toThrow();
	});
});
