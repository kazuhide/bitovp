import { describe, expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { encodingPlanSchema } from "./schema";
import type { StreamCondition } from "./stream-conditions";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const inputExists = {
	attribute: "INPUTSTREAM",
	operator: "EQUAL",
	value: "true",
} satisfies StreamCondition;
const video = { codec: "H264", height: 360, bitrate: 300_000 };
const aac = { codec: "AAC", bitrate: 128_000, rate: 48_000 };
const subtitles = { codec: "WEBVTT" };

const cases = [
	{ kind: "FMP4", rendition: video, selectionMode: "VIDEO_RELATIVE" },
	{ kind: "CMAF", rendition: video, selectionMode: "VIDEO_RELATIVE" },
	{
		kind: "WEBM",
		rendition: { ...video, codec: "VP9" },
		selectionMode: "VIDEO_RELATIVE",
	},
	{
		kind: "MP3",
		rendition: { ...aac, codec: "MP3" },
		selectionMode: "AUDIO_RELATIVE",
		muxing: { filename: "audio.mp3" },
	},
	{
		kind: "PROGRESSIVE_WAV",
		rendition: {
			codec: "PCM",
			name: "PCM audio",
			bitrate: 1_536_000,
			rate: 48_000,
			channelLayout: "STEREO",
			sampleFormat: "S16LE",
		},
		selectionMode: "AUDIO_RELATIVE",
		muxing: { filename: "audio.wav" },
	},
	{
		kind: "PACKED_AUDIO",
		rendition: aac,
		selectionMode: "AUDIO_RELATIVE",
		muxing: { segmentLength: 4, segmentNaming: "audio_%number%.aac" },
	},
	{
		kind: "SEGMENTED_RAW",
		rendition: aac,
		selectionMode: "AUDIO_RELATIVE",
		muxing: { segmentLength: 4, segmentNaming: "raw_%number%.aac" },
	},
	{
		kind: "TEXT",
		rendition: subtitles,
		selectionMode: "SUBTITLE_RELATIVE",
		muxing: { filename: "captions.vtt" },
	},
	{
		kind: "CHUNKED_TEXT",
		rendition: subtitles,
		selectionMode: "SUBTITLE_RELATIVE",
	},
] as const;

describe.each(cases)("$kind single-track condition mode", (row) => {
	const planFor = (
		conditions: StreamCondition | undefined,
		settings?: { streamConditionsMode?: string; progressive?: boolean },
	) => {
		const base = loadPlan("fixed-bitrate-hls-on-aws");
		return encodingPlanSchema.parse({
			...base,
			ingest:
				row.selectionMode === "SUBTITLE_RELATIVE"
					? []
					: [
							{
								key: "source",
								inputKey: "main",
								inputPath: "source.mkv",
								selectionMode: row.selectionMode,
							},
						],
			fileStreams:
				row.selectionMode === "SUBTITLE_RELATIVE"
					? [
							{
								key: "source",
								inputKey: "main",
								inputPath: "source.vtt",
								fileType: "WEBVTT",
							},
						]
					: [],
			renditions: [
				{ ...row.rendition, key: "track", ingestKey: "source", conditions },
			],
			muxings: [
				{
					key: "out",
					kind: row.kind,
					streamKey: "track",
					destination: { outputKey: "origin", path: "delivery/" },
					...("muxing" in row ? row.muxing : {}),
					...settings,
				},
			],
			manifests: [],
		});
	};
	const muxingOperation = (plan: ReturnType<typeof planFor>) =>
		compilePlan(plan).find((operation) => operation.step === "muxing:out");

	it("sends DROP_MUXING for a conditional track and omits it for an unconditional track", () => {
		const plan = planFor(inputExists);
		expect(muxingOperation(plan)).toMatchObject({
			kind: `CREATE_MUXING_${row.kind}`,
			refs: { streamId: "stream:track" },
			payload: { streamConditionsMode: "DROP_MUXING" },
		});
		expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
			[],
		);
		expect(muxingOperation(planFor(undefined))?.payload).not.toHaveProperty(
			"streamConditionsMode",
		);
	});

	it.each([
		"DROP_MUXING",
		"DROP_STREAM",
	])("preserves explicit %s on a conditional track", (streamConditionsMode) => {
		const plan = planFor(inputExists, { streamConditionsMode });
		expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
			[],
		);
		expect(muxingOperation(plan)?.payload).toHaveProperty(
			"streamConditionsMode",
			streamConditionsMode,
		);
	});

	it("rejects an explicit policy for an unconditional track", () => {
		const plan = planFor(undefined, { streamConditionsMode: "DROP_MUXING" });
		expect(validatePlan(plan)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "PLAN_MUXING_CONDITION_MODE_UNUSED",
					level: "error",
				}),
			]),
		);
	});

	if (row.kind === "FMP4") {
		it("writes the same automatic policy in the encoding template", () => {
			expect(planToEncodingTemplateYaml(planFor(inputExists))).toContain(
				"streamConditionsMode: DROP_MUXING",
			);
		});
	}

	if (row.kind === "WEBM") {
		it("leaves legacy progressive WebM unchanged", () => {
			expect(
				muxingOperation(planFor(inputExists, { progressive: true })),
			).toMatchObject({
				kind: "CREATE_MUXING_PROGRESSIVE_WEBM",
			});
			expect(
				muxingOperation(planFor(inputExists, { progressive: true }))?.payload,
			).not.toHaveProperty("streamConditionsMode");
		});
	}
});
