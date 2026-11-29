import { readFileSync } from "node:fs";
import {
	type CompiledOperation,
	compilePlan,
	curlForStep,
	encodingPlanSchema,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());

async function serialized(
	kind: CompiledOperation["kind"],
	payload: CompiledOperation["payload"],
) {
	const fetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ data: { result: { id: "created" } } }), {
				status: 201,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
		async () => {},
	);
	const result = await executeStep(
		{ step: "codec:video", kind, refs: {}, payload },
		{
			sdk,
			ids: new Map(),
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		},
	);
	expect(fetch).toHaveBeenCalledOnce();
	const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
	return {
		path: new URL(url).pathname,
		body: JSON.parse(init.body as string),
		request: result.request,
	};
}

const picture = {
	width: 1920,
	height: 1080,
	bitrate: 2200000,
	rate: 25,
	encodingMode: "TWO_PASS",
	colorConfig: {
		colorSpace: "BT709",
		colorPrimaries: "BT709",
		colorTransfer: "BT709",
		chromaLocation: "LEFT",
		colorRange: "MPEG",
		inputColorSpace: "BT2020_NCL",
		inputColorRange: "JPEG",
		inputColorPrimaries: "BT2020",
		inputColorTransfer: "SMPTE2084",
		copyColorPrimariesFlag: false,
		copyColorTransferFlag: true,
		copyColorSpaceFlag: false,
		copyChromaLocationFlag: false,
		copyColorRangeFlag: false,
	},
};
const aspectRatio = {
	sampleAspectRatioNumerator: 4,
	sampleAspectRatioDenominator: 3,
};

it.each([
	{
		codec: "H264",
		controls: {
			...picture,
			...aspectRatio,
			presetConfiguration: "VOD_QUALITY",
			profile: "HIGH",
			level: "L4_1",
			minKeyframeInterval: 25,
			maxKeyframeInterval: 50,
			refFrames: 2,
			bframes: 3,
			cabac: true,
			adaptiveSpatialTransform: false,
			weightedPredictionPFrames: "SMART",
			slices: 2,
			trellis: "ENABLED_ALL",
			mvSearchRangeMax: 32,
			rcLookahead: 30,
			subMe: "QPEL3",
			motionEstimationMethod: "UMH",
			sceneCutThreshold: 34,
			adaptiveQuantizationMode: "VARIANCE",
			adaptiveQuantizationStrength: 0.65,
			mvPredictionMode: "TEMPORAL",
			psyRateDistortionOptimization: 0.8,
			psyTrellis: 0.4,
		},
		enumValues: { level: "4.1" },
	},
	{
		codec: "H265",
		controls: {
			...picture,
			...aspectRatio,
			presetConfiguration: "VOD_QUALITY",
			profile: "MAIN10",
			level: "L4_1",
			dynamicRangeFormat: "HDR10",
			levelHighTier: false,
			pixelFormat: "YUV420P10LE",
			hdr: true,
			masterDisplay:
				"G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)",
			maxContentLightLevel: 1000,
			maxPictureAverageLightLevel: 400,
			minKeyframeInterval: 25,
			maxKeyframeInterval: 50,
			rcLookahead: 30,
			subMe: 3,
			maxCTUSize: "S64",
			motionSearch: "UMH",
			tuIntraDepth: "D3",
			tuInterDepth: "D2",
			weightPredictionOnPSlice: true,
			weightPredictionOnBSlice: false,
			sceneCutThreshold: 34,
			motionSearchRange: 36,
			adaptiveQuantizationMode: "VARIANCE",
			adaptiveQuantizationStrength: 0.65,
			psyRateDistortionOptimization: 0.9,
			psyRateDistortionOptimizedQuantization: 0.5,
			qpMin: 12,
			qpMax: 42,
			sao: false,
		},
		enumValues: {
			profile: "main10",
			level: "4.1",
			maxCTUSize: "64",
			tuIntraDepth: "3",
			tuInterDepth: "2",
		},
	},
	{
		codec: "VP9",
		controls: {
			...picture,
			cpuUsed: 3,
			tileColumns: 2,
			qpMin: 12,
			qpMax: 42,
			rateUndershootPct: 18,
			rateOvershootPct: 20,
			quality: "GOOD",
			lossless: false,
			aqMode: "VARIANCE",
			arnrType: "CENTERED",
			arnrMaxFrames: 5,
			arnrStrength: 3,
		},
		enumValues: {},
	},
	{
		codec: "AV1",
		controls: {
			...picture,
			presetConfiguration: "VOD_STANDARD",
			dynamicRangeFormat: "SDR",
			detailPreservationMode: "ON",
		},
		enumValues: {},
	},
] as const)("sends $codec video and color controls in the installed SDK POST", async ({
	codec,
	controls,
	enumValues,
}) => {
	const result = await serialized(`CREATE_CODEC_${codec}`, controls);
	expect(result.path).toBe(
		`/v1/encoding/configurations/video/${codec.toLowerCase()}`,
	);
	expect(result.body).toEqual({ type: codec, ...controls, ...enumValues });
});

it.each([
	{
		kind: "CREATE_CODEC_HE_AAC_V1",
		endpoint: "he-aac-v1",
		type: "HE_AAC_V1",
		fields: {
			name: "HE-AAC v1",
			bitrate: 96000,
			rate: 48000,
			channelLayout: "CL_STEREO",
			signaling: "EXPLICIT_HIERARCHICAL",
		},
		wireValues: { channelLayout: "STEREO" },
	},
	{
		kind: "CREATE_CODEC_HE_AAC_V2",
		endpoint: "he-aac-v2",
		type: "HE_AAC_V2",
		fields: {
			name: "HE-AAC v2",
			bitrate: 48000,
			rate: 48000,
			channelLayout: "CL_STEREO",
			signaling: "EXPLICIT_PS",
		},
		wireValues: { channelLayout: "STEREO" },
	},
	{
		kind: "CREATE_CODEC_DD",
		endpoint: "dolby-digital",
		type: "DD",
		fields: { bitrate: 384000, rate: 48000, channelLayout: "CL_5_1" },
		wireValues: { channelLayout: "5.1" },
	},
	{
		kind: "CREATE_CODEC_DDPLUS",
		endpoint: "dolby-digital-plus",
		type: "DDPLUS",
		fields: { bitrate: 384000, rate: 48000, channelLayout: "CL_5_1" },
		wireValues: { channelLayout: "5.1" },
	},
	{
		kind: "CREATE_CODEC_DOLBY_ATMOS",
		endpoint: "dolby-atmos",
		type: "DOLBY_ATMOS",
		fields: {
			bitrate: 768000,
			rate: 48000,
			loudnessControl: {
				meteringMode: "ITU_R_BS_1770_4",
				dialogueIntelligence: "ENABLED",
				speechThreshold: 15,
			},
		},
		wireValues: {
			loudnessControl: {
				meteringMode: "ITU-R BS.1770-4",
				dialogueIntelligence: "ENABLED",
				speechThreshold: 15,
			},
		},
	},
] as const)("sends $type audio controls in the installed SDK POST", async ({
	kind,
	endpoint,
	type,
	fields,
	wireValues,
}) => {
	const result = await serialized(kind, fields);
	expect(result.path).toBe(`/v1/encoding/configurations/audio/${endpoint}`);
	expect(result.body).toEqual({ type, ...fields, ...wireValues });
});

it.each([
	"VP9",
	"AV1",
] as const)("sends %s explicit width through executor and installed SDK", async (codec) => {
	const result = await serialized(`CREATE_CODEC_${codec}`, {
		width: 1280,
		height: null,
		bitrate: null,
	});
	expect(result.path).toBe(
		`/v1/encoding/configurations/video/${codec.toLowerCase()}`,
	);
	expect(result.body).toMatchObject({ type: codec, width: 1280 });
	expect(result.body).not.toHaveProperty("height");
	expect(result.body).not.toHaveProperty("bitrate");
});

it.each([
	"L4_1",
	"4.1",
])("serializes AV1 maximum level %s and zero HDR10 light levels", async (maxLevel) => {
	const fields = {
		maxLevel,
		dynamicRangeFormat: "HDR10",
		masterDisplay:
			"G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)",
		maxContentLightLevel: 0,
		maxPictureAverageLightLevel: 0,
	};
	const result = await serialized("CREATE_CODEC_AV1", fields);
	expect(result.body).toEqual({ type: "AV1", ...fields, maxLevel: "4.1" });
});

it("rejects an unknown AV1 maximum level before transport", async () => {
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
		async () => {},
	);
	await expect(
		sdk.createAv1Config({ maxLevel: "FUTURE_LEVEL" }),
	).rejects.toThrow("LevelAv1");
	expect(fetch).not.toHaveBeenCalled();
});

it.each([
	"L4_1",
	"4.1",
	undefined,
])("matches the installed SDK body when copying compiled AV1 maximum level %s as cURL", async (maxLevel) => {
	const raw = JSON.parse(
		readFileSync(
			new URL(
				"../../../../packages/core/src/plan/__fixtures__/av1-fmp4-dash-hls.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	for (const row of raw.renditions)
		if (row.codec === "AV1") row.maxLevel = maxLevel;
	const plan = encodingPlanSchema.parse(raw);
	const op = compilePlan(plan).find((op) => op.kind === "CREATE_CODEC_AV1");
	if (!op) throw new Error("Missing AV1 fixture operation");
	const sent = await serialized(op.kind, op.payload);
	const before = structuredClone({ op, request: sent.request });
	const curl = curlForStep({ ...op, status: "DONE", request: sent.request });
	if (!curl.ok) throw new Error("Expected AV1 cURL");
	const data = curl.command.match(/--data '([\s\S]*)'$/)?.[1];
	if (data === undefined) throw new Error("Missing AV1 cURL JSON body");
	const body = JSON.parse(data.replaceAll("'\\''", "'"));
	// The SDK adds its model discriminator; the cURL endpoint already identifies AV1.
	expect({ type: "AV1", ...body }).toEqual(sent.body);
	expect(body.maxLevel).toBe(maxLevel === undefined ? undefined : "4.1");
	expect({ op, request: sent.request }).toEqual(before);
});
