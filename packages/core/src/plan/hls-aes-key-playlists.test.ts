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
const netStorage = {
	key: "origin",
	kind: "AKAMAI_NETSTORAGE" as const,
	name: "NetStorage",
	credentialId,
};
const netStoragePath = "/12345/deliver/nested//";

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
	["SFTP", "work%2F..%2Fvideo_300000.m3u8", true],
	["SFTP", "work%2Fvideo_300000.m3u8", false],
	["S3", "work%2F..%2Fvideo_300000.m3u8", false],
] as const)("compares different AES writers on %s for %s", (kind, audioUri, conflict) => {
	const fixture = protectedPlan("content.key");
	const plan = encodingPlanSchema.parse({
		...fixture,
		outputs:
			kind === "S3"
				? fixture.outputs
				: [{ key: destination.outputKey, kind, credentialId }],
		renditions: fixture.renditions.map((rendition) =>
			rendition.hlsMedia
				? { ...rendition, hlsMedia: { ...rendition.hlsMedia, uri: audioUri } }
				: rendition,
		),
	});
	const errors = validatePlan(plan).filter(({ level }) => level === "error");
	expect(errors.map(({ code }) => code)).toEqual([
		...(kind === "SFTP" ? ["PLAN_RETIRED_OUTPUT"] : []),
		...(conflict ? ["PLAN_HLS_MEDIA_URI_COLLISION"] : []),
	]);
});

it.each([
	"stream.m3u8",
	"audio.m3u8",
])("compares %s at the same literal storage path with an empty component", (filename) => {
	const sameFolder = { ...destination, path: "out//delivery/" };
	const plan = protectedPlan(filename, { destination: sameFolder });
	const video = plan.drm[0];
	if (video?.kind !== "AES") throw new Error("Expected AES video");
	video.destination = sameFolder;
	expect(collisions(plan)).toEqual([
		expect.objectContaining({
			path: "drm[0].keyFileUri",
			message: expect.stringContaining(`out//delivery/${filename}`),
		}),
	]);
	video.destination = { ...destination, path: "out/delivery/" };
	expect(collisions(plan)).toEqual([]);
});

it.each([
	"stream.m3u8",
	"audio.m3u8",
])("reserves SFTP key %s across repeated separators", (filename) => {
	const plan = protectedPlan(filename, {
		destination: { ...destination, path: "out//delivery/" },
	});
	const [video] = plan.drm;
	if (video?.kind !== "AES") throw new Error("Expected AES video");
	video.destination = { ...destination, path: "out/delivery/" };
	expect(collisions(plan)).toEqual([]);
	plan.outputs = [
		{
			key: destination.outputKey,
			kind: "SFTP",
			name: "SFTP",
			credentialId,
		},
	];
	expect(collisions(encodingPlanSchema.parse(plan))).toEqual([
		expect.objectContaining({ path: "drm[0].keyFileUri" }),
	]);
});

it.each([
	["SFTP", "stream.m3u8", "out/vod/", true],
	["SFTP", "audio.m3u8", "out/vod/", true],
	["SFTP", "audio.m3u8", "out/folder/vod/", false],
	["S3", "audio.m3u8", "out/folder//vod/", true],
	["S3", "audio.m3u8", "out/vod/", false],
	["AKAMAI_NETSTORAGE", "video_400000.m3u8", "out/vod/", true],
] as const)("resolves the %s AES key and %s manifest writer against %s", (kind, filename, concretePath, collision) => {
	const dynamic = filename === "video_400000.m3u8";
	const complexPath = "out/folder///../vod/";
	const plan = protectedPlan(
		filename,
		{ destination: { ...destination, path: complexPath } },
		dynamic,
	);
	const keyIndex = dynamic ? 1 : 0;
	const key = plan.drm[keyIndex];
	const manifest = plan.manifests[0];
	if (key?.kind !== "AES" || manifest?.kind !== "HLS")
		throw new Error("Expected protected HLS fixture");
	if (kind !== "S3")
		plan.outputs = [
			{ key: destination.outputKey, kind, name: kind, credentialId },
		];
	key.destination = { ...destination, path: concretePath };
	const issues = collision
		? [expect.objectContaining({ path: `drm[${keyIndex}].keyFileUri` })]
		: [];
	expect(collisions(encodingPlanSchema.parse(plan))).toEqual(issues);
	key.destination.path = complexPath;
	manifest.destination.path = concretePath;
	expect(collisions(encodingPlanSchema.parse(plan))).toEqual(issues);
});

it.each([
	["raw only", "../alternate.m3u8", "/12345/deliver/nested/", false, 1],
	["translated only", "../alternate.m3u8", "/12345/deliver/", false, 1],
	["across policies only", "../alternate.m3u8", netStoragePath, false, 0],
	[
		"different in both policies",
		"../alternate.m3u8",
		"/12345/separate/",
		false,
		0,
	],
	["both policies", "alternate.m3u8", netStoragePath, false, 1],
	[
		"raw only on mirror",
		"../alternate.m3u8",
		"/12345/deliver/nested/",
		true,
		1,
	],
] as const)("checks the NetStorage AES key and relative child when overlap is %s", (_name, uri, keyPath, mirror, count) => {
	const plan = protectedPlan("alternate.m3u8", {
		destination: { ...destination, path: netStoragePath },
	});
	const key = plan.drm[0];
	const audio = plan.renditions.find(({ key }) => key === "a128");
	if (!key || !audio?.hlsMedia)
		throw new Error("Expected protected HLS fixture");
	audio.hlsMedia.uri = uri;
	key.destination.path = keyPath;
	if (mirror) {
		const [origin] = plan.outputs;
		if (origin?.kind !== "S3") throw new Error("Expected S3 primary");
		plan.outputs.push(
			{ ...origin, key: "key-output", bucket: "key-bucket" },
			{ ...netStorage, key: "mirror" },
		);
		key.destination.outputKey = "key-output";
		plan.deliveryMirrors = [{ outputKey: "mirror" }];
	} else {
		plan.outputs = [netStorage];
	}
	const parsed = encodingPlanSchema.parse(plan);
	expect(
		compilePlan(parsed).find(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA")
			?.payload,
	).toMatchObject({ uri });
	expect(collisions(parsed)).toHaveLength(count);
});

it("reports the same NetStorage authored collision once across both policies", () => {
	const plan = protectedPlan("video.key", {
		destination: { ...destination, path: netStoragePath },
	});
	plan.outputs = [netStorage];
	const video = plan.renditions.find(({ key }) => key === "v360");
	const audio = plan.renditions.find(({ key }) => key === "a128");
	if (video?.codec !== "H264" || !audio?.hlsMedia)
		throw new Error("Expected protected AV fixture");
	video.hlsVariantUri = "alternate.m3u8";
	audio.hlsMedia.uri = "alternate.m3u8";
	const errors = validatePlan(encodingPlanSchema.parse(plan));
	expect(
		errors.filter(({ code }) => code === "PLAN_HLS_VIDEO_URI_COLLISION"),
	).toHaveLength(1);
	expect(
		errors.filter(({ message }) =>
			message.includes("maps different media writers"),
		),
	).toHaveLength(1);
});

it("reports the same NetStorage generated playlist collision once across both policies", () => {
	const plan = protectedPlan(
		"audio.key",
		{ destination: { ...destination, path: netStoragePath } },
		true,
	);
	plan.outputs = [netStorage];
	const audio = plan.renditions.find(({ key }) => key === "a128");
	if (!audio?.hlsMedia) throw new Error("Expected protected audio fixture");
	audio.hlsMedia.uri = "video_400000.m3u8";
	expect(
		validatePlan(encodingPlanSchema.parse(plan)).filter(({ message }) =>
			message.includes("uses reserved Per-Title video playlist name"),
		),
	).toHaveLength(1);
});

it.each([
	["secure/{bitrate}/", "secure/300000/", 1],
	["secure/{bitrate}/", "secure/300000/disjoint/", 0],
	["secure/{bitrate}/", "secure/not-a-bitrate/", 0],
	["secure//{bitrate}/", "secure//300000/", 1],
	["secure//{bitrate}/", "secure/300000/", 0],
	["secure/{uuid}/", "secure/01234567-89ab-4cde-8f01-234567890abc/", 1],
	["secure/{uuid}/", "secure/01234567-89ab-4cde-8f01-234567890abc/other/", 0],
	["secure/{bitrate}/", "secure/{bitrate}/", 0],
] as const)("compares the Per-Title key directory %s with manifest destination %s", (keyPath, manifestPath, count) => {
	const plan = protectedPlan(
		"audio.key",
		{ destination: { ...destination, path: manifestPath } },
		true,
	);
	const video = plan.drm[0];
	if (video?.kind !== "AES") throw new Error("Expected AES video");
	video.keyFileUri = "stream.m3u8";
	video.destination = { ...destination, path: keyPath };
	expect(collisions(plan)).toHaveLength(count);
});

it.each([
	{ name: "fixed height differs", settings: {}, folder: "540p", count: 0 },
	{ name: "fixed height matches", settings: {}, folder: "360p", count: 1 },
	{
		name: "zero-padded height differs",
		settings: {},
		folder: "0360p",
		count: 0,
	},
	{
		name: "explicitly no forced results",
		settings: {
			fixedResolutionAndBitrateConfiguration: {
				forcedRenditionAboveHighestFixedRepresentation: 0,
			},
		},
		folder: "540p",
		count: 0,
	},
	{
		name: "automatic results",
		settings: { autoRepresentations: {} },
		folder: "540p",
		count: 1,
	},
	{
		name: "forced extra result",
		settings: {
			fixedResolutionAndBitrateConfiguration: {
				forcedRenditionAboveHighestFixedRepresentation: 1,
			},
		},
		folder: "540p",
		count: 1,
	},
])("compares the manifest with the Per-Title key height when $name", ({
	settings,
	folder,
	count,
}) => {
	const plan = protectedPlan(
		"audio.key",
		{ destination: { ...destination, path: `secure/${folder}/300000/` } },
		true,
	);
	const [rendition] = plan.renditions;
	if (rendition?.codec !== "H264") throw new Error("Expected AVC rendition");
	rendition.mode = "PER_TITLE_TEMPLATE_FIXED_RESOLUTION";
	rendition.height = 360;
	plan.perTitle = { h264Configuration: settings };
	const [video] = plan.drm;
	if (video?.kind !== "AES") throw new Error("Expected AES video");
	video.keyFileUri = "stream.m3u8";
	video.destination = { ...destination, path: "secure/{height}p/{bitrate}/" };
	expect(collisions(plan)).toHaveLength(count);
});

it("keeps placeholder text literal on AES outputs outside the Per-Title rendition", () => {
	const plan = protectedPlan(
		"stream.m3u8",
		{ destination: { ...destination, path: "secure/300000/" } },
		true,
	);
	const audio = plan.drm[1];
	if (audio?.kind !== "AES") throw new Error("Expected AES audio");
	audio.destination = { ...destination, path: "secure/{bitrate}/" };
	expect(collisions(plan)).toEqual([]);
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
