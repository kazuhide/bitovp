import type { CompiledOperation } from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());
it("serializes new media resources through executor and installed SDK", async () => {
	const calls: { path: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(init.body as string),
			});
			return new Response(
				JSON.stringify({ data: { result: { id: "created" } } }),
				{ status: 201, headers: { "content-type": "application/json" } },
			);
		}),
	);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
		async () => {},
	);
	const operations: CompiledOperation[] = [
		{
			step: "opus",
			kind: "CREATE_CODEC_OPUS",
			payload: { bitrate: 128000, rate: 48000, channelLayout: "CL_STEREO" },
			refs: {},
		},
		{
			step: "imsc",
			kind: "CREATE_CODEC_IMSC",
			payload: { styling: { mode: "DROP_STYLING" } },
			refs: {},
		},
		{
			step: "file",
			kind: "CREATE_FILE_INPUT_STREAM",
			payload: { inputPath: "captions/en.ttml", fileType: "TTML" },
			refs: { encodingId: "enc", inputId: "input" },
		},
		{
			step: "atmos",
			kind: "CREATE_DOLBY_ATMOS_INPUT_STREAM",
			payload: { inputPath: "audio/master.adm.wav", inputFormat: "ADM" },
			refs: { encodingId: "enc", inputId: "input" },
		},
		{
			step: "dv",
			kind: "CREATE_DOLBY_VISION_METADATA_INPUT_STREAM",
			payload: { inputPath: "dolby-vision/picture.xml" },
			refs: { encodingId: "enc", inputId: "metadata-input" },
		},
		{
			step: "stitch",
			kind: "CREATE_CONCATENATION_INPUT_STREAM",
			payload: {
				sources: [
					{
						sourceRef: "source0",
						paddingAfter: { duration: 12, unit: "FRAMES" },
					},
					{
						sourceRef: "source1",
						paddingAfter: { duration: 2.5, unit: "SECONDS" },
					},
				],
			},
			refs: { encodingId: "enc", source0: "lead", source1: "clip" },
		},
		{
			step: "text",
			kind: "CREATE_MUXING_TEXT",
			payload: { filename: "english.ttml", outputPath: "captions/" },
			refs: { encodingId: "enc", streamId: "stream", outputId: "output" },
		},
		{
			step: "representation",
			kind: "CREATE_DASH_REPRESENTATION_IMSC",
			payload: { imscUrl: "captions/english.ttml" },
			refs: {
				manifestId: "manifest",
				periodId: "period",
				adaptationSetId: "set",
			},
		},
		{
			step: "denoise",
			kind: "CREATE_FILTER_DENOISE_HQDN3D",
			payload: { lumaSpatial: 4, chromaTmp: 0 },
			refs: {},
		},
		{
			step: "sharp",
			kind: "CREATE_FILTER_UNSHARP",
			payload: { lumaMatrixHorizontalSize: 5, lumaEffectStrength: 0.5 },
			refs: {},
		},
	];
	const ids = new Map(
		[
			"enc",
			"input",
			"metadata-input",
			"lead",
			"clip",
			"stream",
			"output",
			"manifest",
			"period",
			"set",
		].map((id) => [id, `${id}-id`]),
	);
	for (const op of operations)
		await executeStep(op, {
			sdk,
			ids,
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		});
	await sdk.createLiveInsertableContent("enc-id", {
		name: "Fixture slate",
		inputs: [{ inputId: "slate-input-id", inputPath: "slates/standby.ts" }],
	});
	await sdk.scheduleInsertableContent("enc-id", {
		contentId: "slate-content-id",
		durationSeconds: 15,
	});
	expect(calls).toEqual([
		{
			path: "/v1/encoding/configurations/audio/opus",
			body: {
				type: "OPUS",
				bitrate: 128000,
				rate: 48000,
				channelLayout: "STEREO",
			},
		},
		{
			path: "/v1/encoding/configurations/subtitles/imsc",
			body: { type: "IMSC", styling: { mode: "DROP_STYLING" } },
		},
		{
			path: "/v1/encoding/encodings/enc-id/input-streams/file",
			body: {
				type: "FILE",
				inputId: "input-id",
				inputPath: "captions/en.ttml",
				fileType: "TTML",
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/input-streams/dolby-atmos",
			body: {
				type: "DOLBY_ATMOS",
				inputId: "input-id",
				inputPath: "audio/master.adm.wav",
				inputFormat: "ADM",
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/input-streams/sidecar/dolby-vision-metadata-ingest",
			body: {
				type: "SIDECAR_DOLBY_VISION_METADATA",
				inputId: "metadata-input-id",
				inputPath: "dolby-vision/picture.xml",
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/input-streams/concatenation",
			body: {
				type: "CONCATENATION",
				concatenation: [
					{
						inputStreamId: "lead-id",
						paddingAfter: { duration: 12, unit: "FRAMES" },
					},
					{
						inputStreamId: "clip-id",
						paddingAfter: { duration: 2.5, unit: "SECONDS" },
					},
				],
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/muxings/text",
			body: {
				type: "TEXT",
				filename: "english.ttml",
				streams: [{ streamId: "stream-id" }],
				outputs: [{ outputId: "output-id", outputPath: "captions/" }],
			},
		},
		{
			path: "/v1/encoding/manifests/dash/manifest-id/periods/period-id/adaptationsets/set-id/representations/imsc",
			body: { typeDiscriminator: "IMSC", imscUrl: "captions/english.ttml" },
		},
		{
			path: "/v1/encoding/filters/denoise-hqdn3d",
			body: { type: "DENOISE_HQDN3D", lumaSpatial: 4, chromaTmp: 0 },
		},
		{
			path: "/v1/encoding/filters/unsharp",
			body: {
				type: "UNSHARP",
				lumaMatrixHorizontalSize: 5,
				lumaEffectStrength: 0.5,
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/live/insertable-content",
			body: {
				name: "Fixture slate",
				inputs: [{ inputId: "slate-input-id", inputPath: "slates/standby.ts" }],
			},
		},
		{
			path: "/v1/encoding/encodings/enc-id/live/insertable-content/slate-content-id/schedule",
			body: { contentId: "slate-content-id", durationInSeconds: 15 },
		},
	]);
});

it("sends each authored video/audio filter and its ordered attachment through the installed SDK", async () => {
	const calls: { path: string; body: unknown }[] = [];
	const records: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json(
				{ data: { result: { id: `f-${calls.length}` } } },
				{ status: 201 },
			);
		}),
	);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
		async (entry) => {
			records.push(entry);
		},
	);
	const ctx = {
		sdk,
		ids: new Map([
			["enc", "encoding-id"],
			["video", "video-id"],
			["audio", "audio-id"],
		]),
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: { region: "ap-northeast-1" },
			secret: { accessKeyId: "EXAMPLE", secretAccessKey: "EXAMPLE_SECRET" },
		}),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	};
	const mix = {
		channelLayout: "MONO",
		audioMixChannels: [
			{
				channelNumber: 0,
				sourceChannels: [
					{ type: "FRONT_LEFT", gain: -0.5 },
					{ type: "FRONT_RIGHT", gain: 0 },
				],
			},
		],
	};
	const fields = {
		mode: "FIELD",
		parity: "TOP_FIELD_FIRST",
		autoEnable: "META_DATA_BASED",
	};
	const rate = { targetFps: 24_000 / 1_001 };
	const interlace = { mode: "TOP", verticalLowPassFilteringMode: "LOW_PASS" };
	const image = {
		left: 3.5,
		top: 1.25,
		unit: "PERCENTS",
		width: 5.5,
		opacity: 0,
	};
	const loudness = {
		targetLoudness: -23,
		maximumTruePeakLevel: -2,
		dialogueIntelligence: "ENABLED",
		speechDetectionThreshold: 0,
		contentForm: "SHORT",
	};
	const ops: CompiledOperation[] = [
		{
			step: "field",
			kind: "CREATE_FILTER_ENHANCED_DEINTERLACE",
			payload: fields,
			refs: {},
		},
		{ step: "rate", kind: "CREATE_FILTER_CONFORM", payload: rate, refs: {} },
		{
			step: "interlace",
			kind: "CREATE_FILTER_INTERLACE",
			payload: interlace,
			refs: {},
		},
		{
			step: "image",
			kind: "CREATE_FILTER_ENHANCED_WATERMARK",
			payload: {
				...image,
				inputKey: "in",
				imagePath: "brand/logo.png",
				imageInput: {
					key: "in",
					kind: "S3",
					bucket: "watermark-test",
					credentialId: "00000000-0000-4000-8000-000000000001",
				},
			},
			refs: {},
		},
		{ step: "mix", kind: "CREATE_FILTER_AUDIO_MIX", payload: mix, refs: {} },
		{
			step: "levels",
			kind: "CREATE_FILTER_DOLBY_LOUDNESS",
			payload: loudness,
			refs: {},
		},
		{
			step: "video-chain",
			kind: "CREATE_STREAM_FILTERS",
			payload: { positions: [0, 1, 2, 3] },
			refs: {
				encodingId: "enc",
				streamId: "video",
				filterIds: ["field", "rate", "interlace", "image"],
			},
		},
		{
			step: "audio-chain",
			kind: "CREATE_STREAM_FILTERS",
			payload: { positions: [0, 1] },
			refs: {
				encodingId: "enc",
				streamId: "audio",
				filterIds: ["mix", "levels"],
			},
		},
	];
	for (const op of ops) {
		const result = await executeStep(op, ctx);
		if (result.resourceId) ctx.ids.set(op.step, result.resourceId);
		records.push(result);
	}
	const videoAttach = [1, 2, 3, 4].map((n, position) => ({
		id: `f-${n}`,
		position,
	}));
	const audioAttach = [5, 6].map((n, position) => ({ id: `f-${n}`, position }));
	expect(calls).toEqual([
		{
			path: "/v1/encoding/filters/enhanced-deinterlace",
			body: { type: "ENHANCED_DEINTERLACE", ...fields },
		},
		{
			path: "/v1/encoding/filters/conform",
			body: { type: "CONFORM", ...rate },
		},
		{
			path: "/v1/encoding/filters/interlace",
			body: { type: "INTERLACE", ...interlace },
		},
		{
			path: "/v1/encoding/filters/enhanced-watermark",
			body: {
				type: "ENHANCED_WATERMARK",
				...image,
				image: expect.stringMatching(/X-Amz-Signature=/),
			},
		},
		{
			path: "/v1/encoding/filters/audio-mix",
			body: { type: "AUDIO_MIX", ...mix },
		},
		{
			path: "/v1/encoding/filters/dolby-loudness",
			body: { type: "DOLBY_LOUDNESS", ...loudness },
		},
		{
			path: "/v1/encoding/encodings/encoding-id/streams/video-id/filters",
			body: videoAttach,
		},
		{
			path: "/v1/encoding/encodings/encoding-id/streams/audio-id/filters",
			body: audioAttach,
		},
	]);
	expect(JSON.stringify(records)).not.toMatch(/X-Amz-|EXAMPLE_SECRET/);
});

it("sends the VOD audio mix input stream channel mapping", async () => {
	const calls: { path: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json(
				{ data: { result: { id: "mix-id" } } },
				{ status: 201 },
			);
		}),
	);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, bitmovinAccountId: "account" },
		async () => {},
	);
	const left = {
		outputChannelType: "CHANNEL_NUMBER",
		outputChannelNumber: 0,
		sourceChannels: [{ type: "CHANNEL_NUMBER", channelNumber: 1, gain: 0.25 }],
	};
	const right = {
		outputChannelType: "FRONT_RIGHT",
		sourceChannels: [{ type: "FRONT_LEFT", gain: 0 }],
	};
	await executeStep(
		{
			step: "audio-mix:stereo",
			kind: "CREATE_AUDIO_MIX_INPUT_STREAM",
			payload: {
				channelLayout: "STEREO",
				audioMixChannels: [
					{ ...left, sourceRef: "left" },
					{ ...right, sourceRef: "right" },
				],
			},
			refs: { encodingId: "encoding", left: "left", right: "right" },
		},
		{
			sdk,
			ids: new Map([
				["encoding", "encoding-id"],
				["left", "left-id"],
				["right", "right-id"],
			]),
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		},
	);
	expect(calls).toEqual([
		{
			path: "/v1/encoding/encodings/encoding-id/input-streams/audio-mix",
			body: {
				type: "AUDIO_MIX",
				channelLayout: "STEREO",
				audioMixChannels: [
					{ ...left, inputStreamId: "left-id" },
					{ ...right, inputStreamId: "right-id" },
				],
			},
		},
	]);
});

it("dispatches the VOD stream, thumbnail, sprite, keyframe, and metadata request fields", async () => {
	const path = "/v1/encoding/encodings/enc-id";
	const refs = { encodingId: "enc", streamId: "stream", outputId: "output" };
	const outputPath = "proof-media/";
	const outputs = [
		{
			outputId: "output-id",
			outputPath,
			acl: [{ permission: "PUBLIC_READ" }],
		},
	];
	const video = {
		distance: 8,
		unit: "SECONDS",
		width: 180,
		height: 100,
		spriteName: "scene-sprite",
		filename: "tile.jpg",
		vttName: "tiles.vtt",
		creationMode: "INTERVAL_START",
		aspectMode: "PAD",
		jpegConfig: { quality: 86 },
	};
	const fixedResolutionAndBitrateSettings = {
		minBitrate: 900_000,
		maxBitrate: 1_400_000,
		bitrateSelectionMode: "COMPLEXITY_RANGE",
		lowComplexityBoundaryForMaxBitrate: 0.25,
		highComplexityBoundaryForMaxBitrate: 0.75,
	};
	const perTitleSettings = {
		fixedResolutionAndBitrateSettings,
		codecMaxBitrateFactor: 1.25,
		codecBufsizeFactor: 2,
	};
	const cases: { op: CompiledOperation; suffix: string; body: object }[] = [
		{
			op: {
				step: "stream:v0",
				kind: "CREATE_STREAM",
				payload: {
					name: "Stream H264 720p",
					mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
					conditions: {
						attribute: "HEIGHT",
						operator: "GREATER_THAN_OR_EQUAL",
						value: "720",
					},
					decodingErrorMode: "DUPLICATE_FRAMES",
					perTitleSettings,
				},
				refs: {
					encodingId: "enc",
					codecConfigId: "codec",
					inputStreamId: "input-stream",
				},
			},
			suffix: "/streams",
			body: {
				name: "Stream H264 720p",
				mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
				codecConfigId: "codec-id",
				inputStreams: [{ inputStreamId: "input-stream-id" }],
				conditions: {
					type: "CONDITION",
					attribute: "HEIGHT",
					operator: ">=",
					value: "720",
				},
				decodingErrorMode: "DUPLICATE_FRAMES",
				perTitleSettings,
			},
		},
		{
			op: {
				step: "stream:fixed-psnr",
				kind: "CREATE_STREAM",
				payload: {
					name: "Fixed video",
					mode: "STANDARD",
					metadata: { switchingSetId: "video_main-1" },
					createQualityMetaData: true,
				},
				refs: {
					encodingId: "enc",
					codecConfigId: "codec",
					inputStreamId: "input-stream",
				},
			},
			suffix: "/streams",
			body: {
				name: "Fixed video",
				mode: "STANDARD",
				metadata: { switchingSetId: "video_main-1" },
				createQualityMetaData: true,
				codecConfigId: "codec-id",
				inputStreams: [{ inputStreamId: "input-stream-id" }],
			},
		},
		{
			op: {
				step: "keyframe:cut",
				kind: "CREATE_KEYFRAME",
				payload: { time: 7.5 },
				refs: { encodingId: "enc" },
			},
			suffix: "/keyframes",
			body: { time: 7.5 },
		},
		{
			op: {
				step: "thumb:v0",
				kind: "CREATE_THUMBNAIL",
				payload: {
					height: 180,
					pattern: "frames_%number%.jpg",
					unit: "PERCENTS",
					positions: [5, 45, 90],
					outputPath,
					acl: "PUBLIC_READ",
				},
				refs,
			},
			suffix: "/streams/stream-id/thumbnails",
			body: {
				height: 180,
				pattern: "frames_%number%.jpg",
				unit: "PERCENTS",
				positions: [5, 45, 90],
				outputs,
			},
		},
		{
			op: {
				step: "thumb:interval",
				kind: "CREATE_THUMBNAIL",
				payload: {
					width: 320,
					height: 180,
					aspectMode: "CROP",
					interval: 4.5,
					pattern: "interval_%number%.jpg",
					outputPath,
					acl: "PUBLIC_READ",
				},
				refs,
			},
			suffix: "/streams/stream-id/thumbnails",
			body: {
				width: 320,
				height: 180,
				aspectMode: "CROP",
				interval: 4.5,
				pattern: "interval_%number%.jpg",
				outputs,
			},
		},
		...[{ hTiles: 3, vTiles: 4 }, { imagesPerFile: 12 }].map((grid, index) => ({
			op: {
				step: `sprite:${index}`,
				kind: "CREATE_SPRITE" as const,
				payload: { ...video, ...grid, outputPath, acl: "PUBLIC_READ" },
				refs,
			},
			suffix: "/streams/stream-id/sprites",
			body: { ...video, ...grid, outputs },
		})),
		{
			op: {
				step: "stream-hdr:v0",
				kind: "CREATE_STREAM_HDR_DOLBY_VISION",
				payload: { profile: "DVHE_05", metadataSource: "INPUT_STREAM" },
				refs: {
					encodingId: "enc",
					streamId: "stream",
					metadataInputStreamId: "dv-meta",
				},
			},
			suffix: "/streams/stream-id/hdr/dolby-vision",
			body: {
				profile: "DVHE_05",
				metadataSource: "INPUT_STREAM",
				metadataInputStreamId: "dv-meta-id",
			},
		},
		{
			op: {
				step: "nexguard:v0",
				kind: "CREATE_NEXGUARD_FILE_MARKER",
				payload: {
					credentialId: "00000000-0000-4000-8000-000000000001",
					watermarkType: "OTT",
					preset: "NGPR",
					strength: "LIGHTER",
					payload: 2_345,
				},
				refs: { encodingId: "enc", streamId: "stream" },
			},
			suffix: "/streams/stream-id/watermarking/nexguard-file-marker",
			body: {
				license: "synthetic-license",
				watermarkType: "OTT",
				preset: "NGPR",
				strength: "LIGHTER",
				payload: 2_345,
			},
		},
		{
			op: {
				step: "burn-in-srt:v0",
				kind: "CREATE_BURN_IN_SRT",
				payload: {
					characterEncoding: "SHIFT_JIS",
					inputPath: "captions/ja.srt",
				},
				refs: { encodingId: "enc", streamId: "stream", inputId: "input" },
			},
			suffix: "/streams/stream-id/burn-in-subtitles/srt",
			body: {
				name: "SRT subtitles",
				characterEncoding: "SHIFT-JIS",
				input: { inputId: "input-id", inputPath: "captions/ja.srt" },
			},
		},
	];
	for (const { op, suffix, body } of cases) {
		const fetch = vi.fn(async (url: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			expect(new URL(url).pathname).toBe(path + suffix);
			expect(JSON.parse(String(init.body))).toMatchObject({
				...body,
				customData: { bitovp: { job: "test-job", step: op.step } },
			});
			return Response.json(
				{ data: { result: { id: op.step } } },
				{ status: 201 },
			);
		});
		vi.stubGlobal("fetch", fetch);
		await executeStep(op, {
			sdk: createBitmovinSdkOps(
				{
					apiKey: "test-only",
					stamp: { jobId: "test-job", currentStep: () => op.step },
				},
				async () => {},
			),
			ids: new Map([
				["enc", "enc-id"],
				["stream", "stream-id"],
				["output", "output-id"],
				["codec", "codec-id"],
				["input", "input-id"],
				["input-stream", "input-stream-id"],
				["dv-meta", "dv-meta-id"],
			]),
			resolveCredential: async () => ({
				provider: "NEXGUARD",
				config: {},
				secret: { license: "synthetic-license" },
			}),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		});
		expect(fetch).toHaveBeenCalledOnce();
	}
});

it("sends the Kantar inputs and report ACL through the installed SDK", async () => {
	const fields = {
		login: "example-login",
		password: "synthetic-password",
		licenseId: 4711,
		channelName: "Test channel",
		contentReference: "episode-01",
		serverUrl: "https://kantar.example.test/watermark",
	};
	const fetch = vi.fn(async (url: string, init: RequestInit) => {
		expect(init.method).toBe("POST");
		expect(new URL(url).pathname).toBe(
			"/v1/encoding/encodings/enc-id/kantar-watermark",
		);
		expect(JSON.parse(String(init.body))).toEqual({
			...fields,
			reportOutputs: [
				{
					outputId: "report-id",
					outputPath: "reports/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
		});
		return Response.json(
			{ data: { result: { id: "kantar-id" } } },
			{ status: 201 },
		);
	});
	vi.stubGlobal("fetch", fetch);
	const sdk = createBitmovinSdkOps(
		{
			apiKey: "test-only",
			stamp: { jobId: "test-job", currentStep: () => "kantar" },
		},
		async () => {},
	);
	await expect(
		sdk.createKantarWatermark("enc-id", {
			...fields,
			report: { outputId: "report-id", outputPath: "reports/", acl: "PRIVATE" },
		}),
	).resolves.toBe("kantar-id");
	expect(fetch).toHaveBeenCalledOnce();
});
