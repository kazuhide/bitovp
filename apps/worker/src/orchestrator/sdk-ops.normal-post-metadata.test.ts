import { readFileSync } from "node:fs";
import type { CompiledOperation } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { makeWorkerSdk } from "./make-sdk";

type StampCase = [
	method: string,
	kind: CompiledOperation["kind"],
	payload: CompiledOperation["payload"],
	refs: CompiledOperation["refs"],
	expectedStamp: boolean,
];

const account = "00000000-0000-4000-8000-000000000001";
const ids = new Map(
	["manifest", "enc", "mux", "stream", "entry", "drm", "out"].map((id) => [
		id,
		id,
	]),
);
const resolveCredential = async () => ({
	provider: "AWS_S3",
	config: { region: "ap-northeast-1" },
	secret: { accessKeyId: "EXAMPLE", secretAccessKey: "EXAMPLE_SECRET" },
});

const audio = { bitrate: 128000, rate: 48000, channelLayout: "CL_STEREO" };
const video = { width: 1280, height: 720, bitrate: 2200000 };
const hevcV2Color = {
	chromaLocation: "LEFT",
	colorRange: "MPEG",
	inputColorSpace: "BT2020_NCL",
	inputColorRange: "JPEG",
	inputColorPrimaries: "BT2020",
	inputColorTransfer: "SMPTE2084",
};
const image = {
	inputKey: "main",
	imagePath: "fixture/logo.png",
	imageInput: {
		key: "main",
		kind: "S3",
		credentialId: account,
		bucket: "fixture",
	},
	left: 4,
	top: 5,
};
const manual = { name: "Manifest", outputPath: "fixture/" };
const hls = { ...manual, manifestName: "index.m3u8" };
const dash = { ...manual, manifestName: "index.mpd" };
const smooth = {
	...manual,
	serverManifestName: "index.ism",
	clientManifestName: "index.ismc",
};
const manifestRefs = { outputId: "out", encodingId: "enc" };
const streamRefs = {
	manifestId: "manifest",
	encodingId: "enc",
	streamId: "stream",
	muxingId: "mux",
	drmId: "drm",
};
const manifests: StampCase[] = (
	[
		["dash.create", "CREATE_MANIFEST_DASH", dash, manifestRefs],
		[
			"dash.default.create",
			"CREATE_MANIFEST_DASH",
			{ ...dash, generationMode: "DEFAULT" },
			manifestRefs,
		],
		["hls.create", "CREATE_MANIFEST_HLS", hls, manifestRefs],
		[
			"hls.default.create",
			"CREATE_MANIFEST_HLS",
			{ ...hls, generationMode: "DEFAULT" },
			manifestRefs,
		],
		[
			"hls.streams.create",
			"CREATE_HLS_STREAM_INFO",
			{ uri: "variant.m3u8", segmentPath: "video/", closedCaptions: "NONE" },
			streamRefs,
		],
		[
			"hls.streams.customTags.create",
			"CREATE_HLS_CUSTOM_TAG",
			{
				target: "STREAM",
				positionMode: "TIME",
				time: 0,
				data: "#EXT-X-EXAMPLE:1",
			},
			{ manifestId: "manifest", streamInfoId: "entry" },
		],
		[
			"hls.streams.iframe.create",
			"CREATE_HLS_IFRAME_PLAYLIST",
			{ filename: "iframe.m3u8" },
			{ manifestId: "manifest", streamInfoId: "entry" },
		],
		["smooth.create", "CREATE_MANIFEST_SMOOTH", smooth, manifestRefs],
		[
			"smooth.default.create",
			"CREATE_MANIFEST_SMOOTH",
			{ ...smooth, generationMode: "DEFAULT" },
			manifestRefs,
		],
		[
			"smooth.representations.mp4.create",
			"CREATE_SMOOTH_REPRESENTATION_MP4",
			{ mediaFile: "media.mp4", language: "ja", trackName: "video" },
			streamRefs,
		],
		[
			"smooth.contentprotection.create",
			"CREATE_SMOOTH_CONTENT_PROTECTION",
			{},
			streamRefs,
		],
	] as const
).map(([selector, kind, payload, refs]) => [
	`encoding.manifests.${selector}`,
	kind,
	payload,
	refs,
	true,
]);
const codecs: StampCase[] = (
	[
		["audio.aac", "AAC", audio],
		["audio.ac3", "AC3", audio],
		["audio.dolbyAtmos", "DOLBY_ATMOS", { bitrate: 768000, rate: 48000 }],
		["audio.dolbyDigital", "DD", { ...audio, bitrate: 384000 }],
		["audio.dolbyDigitalPlus", "DDPLUS", { ...audio, bitrate: 384000 }],
		["audio.eac3", "EAC3", audio],
		[
			"audio.heAacV1",
			"HE_AAC_V1",
			{ ...audio, bitrate: 96000, name: "HE-AAC" },
		],
		[
			"audio.heAacV2",
			"HE_AAC_V2",
			{ ...audio, bitrate: 48000, name: "HE-AAC v2" },
		],
		["audio.opus", "OPUS", audio],
		["audio.passthrough", "AUDIO_PASSTHROUGH", { name: "Original audio" }],
		[
			"audio.pcm",
			"PCM",
			{
				name: "PCM audio",
				bitrate: 1536000,
				rate: 48000,
				channelLayout: "STEREO",
				sampleFormat: "S16LE",
			},
		],
		["subtitles.imsc", "IMSC", { styling: { mode: "DROP_STYLING" } }],
		["subtitles.webvtt", "WEBVTT", {}],
		["video.av1", "AV1", video],
		["video.h264", "H264", video],
		["video.h265", "H265", video],
		[
			"video.h265v2",
			"H265",
			{
				...video,
				encodingMode: "SMART_PASS",
				presetConfiguration: "VOD_HIGH_QUALITY",
				internalHevcV2: true,
				colorConfig: hevcV2Color,
			},
		],
		["video.vp9", "VP9", video],
	] as const
).map(([selector, codec, payload]) => [
	`encoding.configurations.${selector}.create`,
	`CREATE_CODEC_${codec}`,
	payload,
	{},
	true,
]);
const filters: StampCase[] = (
	[
		[
			"audioMix",
			"AUDIO_MIX",
			{
				channelLayout: "MONO",
				audioMixChannels: [
					{
						channelNumber: 0,
						sourceChannels: [
							{ type: "CHANNEL_NUMBER", channelNumber: 1, gain: 1 },
						],
					},
				],
			},
		],
		["audioVolume", "AUDIO_VOLUME", { volume: -3, unit: "DB" }],
		["conform", "CONFORM", { targetFps: 30 }],
		["crop", "CROP", { left: 4 }],
		[
			"deinterlace",
			"DEINTERLACE",
			{
				parity: "AUTO",
				mode: "FRAME",
				frameSelectionMode: "ALL",
				autoEnable: "META_DATA_BASED",
			},
		],
		["denoiseHqdn3d", "DENOISE_HQDN3D", { lumaSpatial: 4 }],
		["dolbyLoudness", "DOLBY_LOUDNESS", { targetLoudness: -23 }],
		["ebuR128SinglePass", "EBU_R128_SINGLE_PASS", { integratedLoudness: -23 }],
		[
			"enhancedDeinterlace",
			"ENHANCED_DEINTERLACE",
			{ parity: "TOP_FIELD_FIRST" },
		],
		["enhancedWatermark", "ENHANCED_WATERMARK", image],
		["interlace", "INTERLACE", { mode: "TOP" }],
		["rotate", "ROTATE", { rotation: 90 }],
		["scale", "SCALE", { width: 1280 }],
		["text", "TEXT", { text: "test", x: "10", y: "20" }],
		["unsharp", "UNSHARP", { lumaMatrixHorizontalSize: 5 }],
		["watermark", "WATERMARK", image],
	] as const
).map(([selector, kind, payload]) => [
	`encoding.filters.${selector}.create`,
	`CREATE_FILTER_${kind}`,
	payload,
	{},
	true,
]);
const denied: StampCase[] = [
	[
		"encoding.manifests.hls.media.customTags.create",
		"CREATE_HLS_CUSTOM_TAG",
		{
			target: "MEDIA",
			positionMode: "TIME",
			time: 0,
			data: "#EXT-X-EXAMPLE:1",
		},
		{ manifestId: "manifest", mediaId: "entry" },
		false,
	],
	[
		"encoding.manifests.dash.periods.create",
		"CREATE_DASH_PERIOD",
		{ start: 0 },
		{ manifestId: "manifest" },
		false,
	],
];

type PostContract = { sdkMethod: string; path: string; fields: string[] };

const inventory: { operations: PostContract[] } = JSON.parse(
	readFileSync(
		new URL(
			"../../../web/src/data/api-coverage/post-request-fields.json",
			import.meta.url,
		),
		"utf8",
	),
);
const catalogue = new Map(
	inventory.operations.map((operation) => [operation.sdkMethod, operation]),
);

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

it.each([
	...codecs,
	...filters,
	...manifests,
	...denied,
])("handles the application ownership marker on %s", async (method, kind, payload, refs, expectedStamp) => {
	const contract = catalogue.get(method);
	if (!contract) throw new Error(`Missing reviewed POST contract: ${method}`);
	const path = `/v1${contract.path.replaceAll(/\{[^}]+\}/g, "[^/]+")}`;
	const calls: { path: string; body: Record<string, unknown> }[] = [];
	vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
		const isPost = request.method === "POST";
		if (isPost) {
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(request.body)),
			});
		}
		return Response.json(
			{
				data: {
					result: isPost ? { id: "created" } : { items: [], totalCount: 0 },
				},
			},
			{ status: isPost ? 201 : 200 },
		);
	});
	const job = "normal-gui-fixture";
	const step = `fixture:${method}`;
	if (payload.internalHevcV2 === true)
		vi.stubEnv("BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID", account);
	const sdk = makeWorkerSdk({
		auditLog: { create: vi.fn(async () => ({})) },
	} as unknown as AppPrismaClient)({
		apiKey: "fixture-only",
		bitmovinAccountId: account,
		tenantOrgId: null,
		stamp: { jobId: job, currentStep: () => step },
		...(payload.internalHevcV2 === true
			? { internalHevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } }
			: {}),
	});
	const result = await executeStep(
		{ kind, step, payload, refs },
		{
			sdk,
			ids,
			resolveCredential,
			poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
		},
	);
	expect(result.resourceId).toBe("created");
	expect(calls).toHaveLength(1);
	const call = calls[0];
	if (!call) throw new Error("Missing installed SDK POST");
	expect(call.path).toMatch(new RegExp(`^${path}$`));
	if (payload.internalHevcV2 === true)
		expect(call.body.colorConfig).toEqual(hevcV2Color);
	if (kind === "CREATE_HLS_IFRAME_PLAYLIST")
		expect(call.body.filename).toBe("iframe.m3u8");
	if (!expectedStamp) {
		expect(call.body).not.toHaveProperty("customData");
		return;
	}
	expect(contract.fields).toContain("customData");
	expect(call.body.customData).toEqual({
		bitovp: {
			job,
			step,
			...(contract.path.endsWith("/default")
				? { manifestRequestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }
				: {}),
		},
	});
});
