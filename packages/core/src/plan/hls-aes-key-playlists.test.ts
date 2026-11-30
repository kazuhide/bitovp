import { expect, it } from "vitest";
import { compilePlan } from "./compiler";
import {
	type EncodingPlan,
	encodingPlanSchema,
	type PlanManifest,
} from "./schema";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const credentialId = "00000000-0000-4000-8000-000000000010";
const destination = { outputKey: "origin", path: "out/" };

function protectedPlan(
	keyFileUri: string,
	options: Partial<Extract<PlanManifest, { kind: "HLS" }>> = {},
	perTitle = false,
): EncodingPlan {
	const base = loadPlan("fixed-bitrate-hls-on-aws");
	return encodingPlanSchema.parse({
		...base,
		renditions: [
			{
				...base.renditions[0],
				...(perTitle && {
					mode: "PER_TITLE_TEMPLATE",
					height: null,
					bitrate: null,
				}),
			},
			{
				...base.renditions[2],
				hlsMedia: { groupId: "audio", name: "English", uri: "audio.m3u8" },
			},
		],
		muxings: [
			{ kind: "FMP4", key: "v360", streamKey: "v360", segmentLength: 6 },
			{
				kind: "PACKED_AUDIO",
				key: "a128",
				streamKey: "a128",
				segmentLength: 6,
				segmentNaming: "audio_%number%.aac",
			},
		],
		drm: [
			{
				kind: "AES",
				key: "video-aes",
				muxingKey: "v360",
				method: "SAMPLE_AES",
				credentialId,
				keyFileUri: perTitle ? "video.key" : keyFileUri,
				destination: perTitle
					? { ...destination, path: "out/video/{bitrate}/" }
					: destination,
			},
			{
				kind: "AES",
				key: "audio-aes",
				muxingKey: "a128",
				method: "AES_128",
				credentialId,
				keyFileUri: perTitle ? keyFileUri : "audio.key",
				destination,
			},
		],
		manifests: [
			{
				key: "hls",
				kind: "HLS",
				drmKind: "AES",
				videoMuxingKind: "FMP4",
				audioMuxingKind: "PACKED_AUDIO",
				mediaVersion: "HLS_V6",
				destination,
				...options,
			},
		],
		generation: { timing: "POST_ENCODING" },
		perTitle: perTitle
			? { h264Configuration: { autoRepresentations: {} } }
			: undefined,
	});
}

const collisions = (plan: EncodingPlan) =>
	validatePlan(plan).filter(
		({ code }) => code === "PLAN_AES_KEY_FILE_COLLISION",
	);

it.each([
	{ filename: "stream.m3u8", options: {} },
	{ filename: "video_300000.m3u8", options: {} },
	{ filename: "audio.m3u8", options: {} },
	{
		filename: "alternate.m3u8",
		options: {
			detailed: {
				additionalMedia: [
					{
						type: "VIDEO",
						muxingKey: "v360",
						drmKey: "video-aes",
						name: "Alternate",
						groupId: "angle",
						uri: "alternate.m3u8",
					},
				],
			},
		},
	},
	{
		filename: "iframe.m3u8",
		options: {
			variantsPerAudioGroup: true,
			iframePlaylists: true,
			iframeFilename: "iframe.m3u8",
		},
	},
] satisfies {
	filename: string;
	options: Parameters<typeof protectedPlan>[1];
}[])("reserves the known HLS playlist $filename from a pre-existing key file", ({
	filename,
	options,
}) => {
	const plan = protectedPlan(filename, options);
	expect(collisions(plan)).toEqual([
		expect.objectContaining({
			path: "drm[0].keyFileUri",
			message: expect.stringContaining(`out/${filename}`),
		}),
	]);
});

it("compares playlist writes across physical aliases and delivery mirrors", () => {
	const fixture = protectedPlan("stream.m3u8");
	const primary = fixture.outputs[0];
	if (primary?.kind !== "S3") throw new Error("Expected S3 output");
	const plan = protectedPlan("stream.m3u8", {
		destination: { ...destination, outputKey: "secondary" },
	});
	const aliased = {
		...plan,
		outputs: [
			primary,
			{ ...primary, key: "secondary" },
			{ ...primary, key: "mirror", bucket: "mirror" },
		],
	};
	expect(collisions(aliased)).toHaveLength(1);
	const separate = {
		...aliased,
		outputs: aliased.outputs.map((output) =>
			output.key === "secondary" ? { ...output, bucket: "separate" } : output,
		),
	};
	expect(collisions(separate)).toEqual([]);
	expect(
		collisions({ ...separate, deliveryMirrors: [{ outputKey: "mirror" }] }),
	).toHaveLength(1);
});

it.each([
	["video_400000.m3u8", 1],
	["video_0400000.m3u8", 0],
	["video_other.m3u8", 0],
] as const)("reserves exactly the generated Per-Title filename set for %s", (filename, count) => {
	const plan = protectedPlan(filename, {}, true);
	expect(
		compilePlan(plan).find(
			({ kind }) => kind === "CREATE_HLS_PER_TITLE_VARIANTS",
		),
	).toMatchObject({ payload: { uriTemplate: "video_{avgBitrate}.m3u8" } });
	expect(collisions(plan)).toHaveLength(count);
	expect(collisions(protectedPlan(filename))).toEqual([]);
	expect(
		collisions(
			protectedPlan(
				filename,
				{ destination: { ...destination, path: "out/separate/" } },
				true,
			),
		),
	).toEqual([]);
});
