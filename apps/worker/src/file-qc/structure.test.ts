import { describe, expect, it } from "vitest";
import { inspectFileQcStructure, normalizeFileQcStructure } from "./structure";

const video = {
	index: 5,
	id: "0x1",
	codec_type: "video",
	codec_name: "hevc",
	field_order: "tb",
	avg_frame_rate: "48000/2002",
	r_frame_rate: "24000/1001",
	sample_aspect_ratio: "16:15",
	color_primaries: "bt709",
	nb_frames: "48",
	time_base: "1/24000",
	side_data_list: [
		{
			side_data_type: "Content light level metadata",
			max_content: 1000,
			max_average: 400,
		},
	],
};
const ffprobe = {
	streams: [
		{
			index: 7,
			id: "0x4",
			codec_type: "audio",
			codec_name: "pcm_s24le",
			channels: 2,
		},
		video,
		{
			index: 6,
			id: "0x3",
			codec_type: "audio",
			codec_name: "eac3",
			channels: 6,
		},
	],
	format: {
		format_name: "mov,mp4",
		duration: "2.002",
		filename: "/private/input.mov",
	},
	program_version: { version: "8.1.3" },
};
const mediaInfo = {
	creatingLibrary: { version: "23.04" },
	media: {
		track: [
			{ "@type": "General", Format: "MPEG-4" },
			{ "@type": "Audio", ID: "4", Format: "Dolby E" },
			{
				"@type": "Video",
				ID: "1",
				ScanOrder: "TFF",
				ScanOrder_Original: "BFF",
				ScanType_StoreMethod: "InterleavedFields",
				colour_primaries: "BT.2020",
				colour_primaries_Source: "Stream",
				colour_primaries_Original: "BT.709",
				colour_primaries_Original_Source: "Container",
				colour_range: "Limited",
				colour_range_Source: "Container / Stream",
			},
			{
				"@type": "Audio",
				ID: "3",
				Format_Commercial_IfAny: "Dolby Digital Plus with Dolby Atmos",
			},
			{
				"@type": "Other",
				TimeCode_FirstFrame: "01:00:00;00",
				TimeCode_Source: "Container",
			},
		],
	},
};

describe("File QC structural evidence", () => {
	it("joins tracks by their identities and keeps evidence from both tools", () => {
		const result = normalizeFileQcStructure(ffprobe, mediaInfo);
		expect(result.tools).toEqual({
			ffprobeVersion: "8.1.3",
			mediaInfoVersion: "23.04",
			mediaInfoAvailable: true,
		});
		expect(result.container).toMatchObject({
			formats: ["mov", "mp4"],
			durationMs: 2_002,
		});
		expect(result.video[0]).toMatchObject({
			index: 5,
			frameRate: { num: 24_000, den: 1_001 },
			standardFrameRate: true,
			declaredFrameCount: 48,
			sampleAspectRatio: { num: 16, den: 15 },
			ffprobeScanOrder: "BFF",
			containerScanOrder: "BFF",
			bitstreamScanOrder: "TFF",
			scanOrderMatchesContainer: false,
			color: {
				primaries: {
					ffprobe: "bt709",
					container: "BT.709",
					bitstream: "BT.2020",
					matches: false,
				},
				range: { container: "Limited", bitstream: "Limited", matches: true },
			},
			hdr: { contentLightLevel: { maxCll: 1000, maxFall: 400 } },
		});
		expect(result.audio).toMatchObject([
			{ index: 6, hasAtmos: true, isDolbyE: false, skipAudioAnalysis: false },
			{ index: 7, hasAtmos: false, isDolbyE: true, skipAudioAnalysis: true },
		]);
		expect(result.timecode.mediaInfoTracks).toEqual([
			{ first: "01:00:00;00", last: null, source: "Container" },
		]);
		expect(JSON.stringify(result)).not.toContain("/private/");
	});

	it("keeps missing evidence distinct from a nonstandard rate", () => {
		const source = {
			...ffprobe,
			streams: [{ ...video, avg_frame_rate: "2997/125" }],
		};
		const result = normalizeFileQcStructure(source, null);
		expect(result.tools.mediaInfoAvailable).toBe(false);
		expect(result.video[0]).toMatchObject({
			standardFrameRate: false,
			scanOrderMatchesContainer: null,
			bitstreamScanOrder: null,
		});
		const unknown = normalizeFileQcStructure(
			{
				...source,
				streams: [{ ...video, avg_frame_rate: "0/0" }],
			},
			null,
		);
		expect(unknown.video[0]?.standardFrameRate).toBeNull();
	});

	it("allows an unambiguous MXF order match when ffprobe has no stream ID", () => {
		const result = normalizeFileQcStructure(
			{
				...ffprobe,
				streams: [{ index: 1, codec_type: "audio", codec_name: "pcm_s24le" }],
			},
			{
				media: {
					track: [
						{ "@type": "Audio", ID: "3", StreamOrder: "1", Format: "Dolby E" },
					],
				},
			},
		);
		expect(result.audio[0]).toMatchObject({
			isDolbyE: true,
			skipAudioAnalysis: true,
		});
		expect(result.unresolvedDolbyE).toBe(false);
	});

	it("withholds audio analysis when Dolby E is present but its track cannot be resolved", () => {
		const result = normalizeFileQcStructure(ffprobe, {
			media: {
				track: [
					{ "@type": "Audio", ID: "80", StreamOrder: "7", Format: "Dolby E" },
					{ "@type": "Audio", ID: "3", Format: "E-AC-3" },
				],
			},
		});
		expect(result.unresolvedDolbyE).toBe(true);
		expect(result.audio).toMatchObject([
			{ index: 6, isDolbyE: false, skipAudioAnalysis: false },
			{ index: 7, isDolbyE: null, skipAudioAnalysis: true },
		]);
	});

	it("rejects duplicate stream identities and nonlocal process inputs", async () => {
		expect(() =>
			normalizeFileQcStructure(
				{
					...ffprobe,
					streams: [video, video],
				},
				null,
			),
		).toThrow("Invalid ffprobe stream index");
		await expect(
			inspectFileQcStructure("https://media.invalid/input"),
		).rejects.toThrow("File QC requires an absolute local path");
	});
});
