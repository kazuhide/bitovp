import { afterEach, describe, expect, it, vi } from "vitest";
import { type ExecutorContext, executeStep } from "../executor";
import { fakeSdk } from "../fake-sdk";
import { createBitmovinSdkOps } from "../sdk-ops";
import type { OpsContext } from "./context";
import { createMediaFilter } from "./media-filters";
import { signWatermarkImage } from "./watermark-image";

const input = {
	key: "main",
	kind: "S3",
	credentialId: "00000000-0000-4000-8000-000000000001",
	bucket: "images",
};
const resolve = vi.fn(async () => ({
	provider: "AWS_S3",
	config: { region: "ap-northeast-1" },
	secret: { accessKeyId: "EXAMPLE", secretAccessKey: "EXAMPLE_SECRET" },
}));
const primaryPosition = { left: 4, top: 5, unit: "PIXELS" };
const alternatePosition = { right: 6, bottom: 7 };
const watermarkSource = {
	inputKey: input.key,
	imageInput: input,
	imagePath: "brand/logo.png",
};
afterEach(() => vi.unstubAllGlobals());

describe("P1 media filter execution", () => {
	it("signs a storage reference at runtime and retains neither URL nor credentials in step snapshots", async () => {
		const sdk = fakeSdk();
		const ctx: ExecutorContext = {
			sdk,
			ids: new Map(),
			resolveCredential: resolve,
			poll: { intervalMs: 1, timeoutMs: 1, sleep: async () => {} },
		};
		const result = await executeStep(
			{
				kind: "CREATE_FILTER_WATERMARK",
				step: "filter:v:image",
				refs: {},
				payload: {
					inputKey: "main",
					imagePath: "logo.png",
					imageInput: input,
					left: 0,
					top: 0,
				},
			},
			ctx,
		);
		const call = vi.mocked(sdk.createMediaFilter).mock.calls[0];
		if (!call) throw new Error("SDK filter was not called");
		const [, payload] = call;
		expect(payload).toMatchObject({ left: 0, top: 0 });
		expect(payload).not.toHaveProperty("inputKey");
		const url = new URL(String(payload.image));
		expect(url.hostname).toContain("ap-northeast-1");
		expect(url.searchParams.get("X-Amz-Expires")).toBe("604800");
		expect(JSON.stringify(result)).not.toContain("X-Amz");
		expect(JSON.stringify(result)).not.toContain("EXAMPLE_SECRET");
	});
	it.each([
		"CREATE_FILTER_WATERMARK",
		"CREATE_FILTER_ENHANCED_WATERMARK",
	] as const)("signs distinct S3 object names byte-for-byte for %s", async (kind) => {
		const sdk = fakeSdk();
		const ctx: ExecutorContext = {
			sdk,
			ids: new Map(),
			resolveCredential: resolve,
			poll: { intervalMs: 1, timeoutMs: 1, sleep: async () => {} },
		};
		for (const imagePath of ["brand/logo.png", "/brand/logo.png"]) {
			await executeStep(
				{
					kind,
					step: "filter:v:image",
					refs: {},
					payload: {
						inputKey: "main",
						imageInput: input,
						imagePath,
						left: 0,
						top: 0,
					},
				},
				ctx,
			);
		}
		const paths = vi
			.mocked(sdk.createMediaFilter)
			.mock.calls.map(([, payload]) => new URL(String(payload.image)).pathname);
		expect(paths).toEqual(["/brand/logo.png", "//brand/logo.png"]);
	});

	it.each([
		[
			"DEINTERLACE",
			"deinterlace",
			{
				parity: "BOTTOM_FIELD_FIRST",
				mode: "FIELD_NOSPATIAL",
				frameSelectionMode: "INTERLACED",
				autoEnable: "META_DATA_AND_CONTENT_BASED",
			},
		],
		[
			"SCALE",
			"scale",
			{
				width: 640,
				height: 360,
				scalingAlgorithm: "LANCZOS",
				sampleAspectRatioNumerator: 4,
				sampleAspectRatioDenominator: 3,
			},
		],
		[
			"ENHANCED_DEINTERLACE",
			"enhanced-deinterlace",
			{
				mode: "FIELD",
				parity: "TOP_FIELD_FIRST",
				autoEnable: "META_DATA_BASED",
			},
		],
		["CONFORM", "conform", { targetFps: 24000 / 1001 }],
		[
			"INTERLACE",
			"interlace",
			{ mode: "TOP", verticalLowPassFilteringMode: "LOW_PASS" },
		],
		[
			"DENOISE_HQDN3D",
			"denoise-hqdn3d",
			{ lumaSpatial: 4, chromaSpatial: 3, lumaTmp: 2, chromaTmp: 0 },
		],
		[
			"UNSHARP",
			"unsharp",
			{
				lumaMatrixHorizontalSize: 5,
				lumaMatrixVerticalSize: 7,
				lumaEffectStrength: 0.5,
				chromaMatrixHorizontalSize: 9,
				chromaMatrixVerticalSize: 11,
				chromaEffectStrength: -0.5,
			},
		],
		["CROP", "crop", { ...primaryPosition, ...alternatePosition }],
		["ROTATE", "rotate", { rotation: 90 }],
		["WATERMARK", "watermark", primaryPosition, watermarkSource],
		["WATERMARK", "watermark", alternatePosition, watermarkSource],
		[
			"ENHANCED_WATERMARK",
			"enhanced-watermark",
			{ ...primaryPosition, width: 96, height: 48, opacity: 0.45 },
			watermarkSource,
		],
		[
			"ENHANCED_WATERMARK",
			"enhanced-watermark",
			alternatePosition,
			watermarkSource,
		],
		[
			"DOLBY_LOUDNESS",
			"dolby-loudness",
			{
				targetLoudness: -23,
				maximumTruePeakLevel: -2.5,
				dialogueIntelligence: "DISABLED",
				speechDetectionThreshold: 17,
				contentForm: "SHORT",
			},
		],
		[
			"AUDIO_MIX",
			"audio-mix",
			{
				channelLayout: "MONO",
				audioMixChannels: [
					{
						channelNumber: 0,
						sourceChannels: [
							{ type: "CHANNEL_NUMBER", channelNumber: 2, gain: -0.5 },
						],
					},
				],
			},
		],
		[
			"TEXT",
			"text",
			{
				text: "coverage",
				font: "DEJAVUSERIF",
				x: "10",
				y: "20",
				fontSize: 31,
				fontColor: "blue",
				alpha: 0.75,
				box: true,
				boxColor: "black",
				boxBorderWidth: 2,
				borderWidth: 3,
				lineSpacing: 4,
				fixBounds: false,
				shadowColor: "red",
				shadowX: -1,
				shadowY: 5,
			},
		],
		["AUDIO_VOLUME", "audio-volume", { volume: -6, unit: "DB", format: "FLT" }],
		[
			"EBU_R128_SINGLE_PASS",
			"ebu-r128-single-pass",
			{ integratedLoudness: -23, loudnessRange: 8, maximumTruePeakLevel: -1 },
		],
	] as const)("serializes the authored %s parameters in the installed SDK POST", async (kind, endpoint, params, source?: typeof watermarkSource) => {
		const resource = {
			name: "Programme filter",
			description: "Delivery version",
		};
		const fetch = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(
					JSON.stringify({ data: { result: { id: "filter-id" } } }),
					{
						status: 201,
						headers: { "content-type": "application/json" },
					},
				),
		);
		vi.stubGlobal("fetch", fetch);
		const sdk = createBitmovinSdkOps(
			{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
			async () => {},
		);
		const result = await executeStep(
			{
				kind: `CREATE_FILTER_${kind}`,
				step: "filter",
				refs: {},
				payload: { ...params, ...source, ...resource },
			},
			{
				sdk,
				ids: new Map(),
				resolveCredential: resolve,
				poll: { intervalMs: 1, timeoutMs: 1, sleep: async () => {} },
			},
		);
		expect(result.resourceId).toBe("filter-id");
		expect(fetch).toHaveBeenCalledOnce();
		const call = fetch.mock.calls[0];
		if (!call) throw new Error("SDK filter request was not sent");
		const [url, request] = call;
		expect(new URL(url).pathname).toBe(`/v1/encoding/filters/${endpoint}`);
		expect(request.method).toBe("POST");
		const body = JSON.parse(String(request.body));
		const { image, ...parameters } = body;
		expect(parameters).toEqual({ type: kind, ...params, ...resource });
		if (source) {
			const imageUrl = new URL(image);
			expect(imageUrl.pathname).toBe(`/${source.imagePath}`);
			expect(imageUrl.searchParams.has("X-Amz-Signature")).toBe(true);
		} else {
			expect(image).toBeUndefined();
		}
	});
	it.each([
		["WATERMARK", "watermark"],
		["ENHANCED_WATERMARK", "enhancedWatermark"],
	] as const)("redacts the %s image URL even when the SDK echoes it in success or an error", async (kind, endpoint) => {
		const image = "https://private.example/logo?X-Amz-Signature=SECRET";
		const create = vi.fn(async () => ({ id: "image", image }));
		const snapshots: unknown[] = [];
		const ctx = {
			api: { encoding: { filters: { [endpoint]: { create } } } },
			id: (r: { id: string }) => r.id,
			audited: async (
				_m: string,
				_p: string,
				request: unknown,
				fn: () => Promise<unknown>,
				response: (r: unknown) => unknown,
			) => {
				snapshots.push(request);
				const r = await fn();
				snapshots.push(response(r));
				return r;
			},
		} as unknown as OpsContext;
		await createMediaFilter(ctx, kind, { image });
		expect(JSON.stringify(snapshots)).not.toContain("SECRET");
		create.mockRejectedValueOnce(new Error(image));
		await expect(createMediaFilter(ctx, kind, { image })).rejects.toThrow(
			"Watermark filter creation failed",
		);
	});
	it("rejects unsupported and mismatched storage credentials", async () => {
		await expect(
			signWatermarkImage(
				{
					...input,
					kind: "HTTPS",
					credentialId: undefined,
					bucket: undefined,
					host: "example.com",
				},
				"logo.png",
				resolve,
			),
		).rejects.toThrow();
		await expect(
			signWatermarkImage(input, "logo.png", async () => ({
				provider: "GCS_HMAC",
				config: {},
				secret: {},
			})),
		).rejects.toThrow("does not match");
	});
});

it("serializes TextFilter timecode, rate and fontSizeExpression through the executor and installed SDK", async () => {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ data: { result: { id: "text-filter" } } }, { status: 201 }),
	);
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps({ apiKey: "fixture-only" }, async () => {});
	const context: ExecutorContext = {
		sdk,
		ids: new Map(),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	};
	const payload = {
		timecode: "00:01:00;02",
		rate: "30000/1001",
		fontSizeExpression: "h/16",
		x: "10",
		y: "12",
	};
	const operation = {
		kind: "CREATE_FILTER_TEXT",
		step: "filter:video:text",
		refs: {},
		payload,
	} as const;
	await expect(executeStep(operation, context)).resolves.toMatchObject({
		resourceId: "text-filter",
	});
	const [url, init] = fetch.mock.calls[0] ?? [];
	expect(new URL(String(url)).pathname).toBe("/v1/encoding/filters/text");
	expect(init?.method).toBe("POST");
	expect(JSON.parse(String(init?.body))).toEqual({ type: "TEXT", ...payload });
	fetch.mockClear();
	const { rate: _rate, ...unresolved } = payload;
	await expect(
		executeStep({ ...operation, payload: unresolved }, context),
	).rejects.toThrow(/frame rate/);
	expect(fetch).not.toHaveBeenCalled();
});
