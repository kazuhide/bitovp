import { expect, it } from "vitest";
import { parse } from "yaml";
import { createCredentialSchema } from "../credentials/schemas";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardDrmRow,
	type WizardState,
} from "../wizard/build-plan";
import { planToWizardState } from "../wizard/plan-to-wizard";
import { compilePlan } from "./compiler";
import { type EncodingPlan, encodingPlanSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { validatePlan } from "./validate";

const credentialId = "00000000-0000-4000-8000-000000000010";
const aes = {
	muxingKey: "v360",
	credentialId,
	kind: "AES",
	method: "AES_128",
	keyFileUri: "video.key",
} satisfies WizardDrmRow;
const widevine = {
	muxingKey: "v360",
	credentialId,
	kind: "WIDEVINE",
	kid: "02".repeat(16),
	pssh: "Zml4dHVyZSBwc3No",
} satisfies WizardDrmRow;
const playready = {
	muxingKey: "v360",
	credentialId,
	kind: "PLAYREADY",
	kid: "03".repeat(16),
	method: "MPEG_CENC",
} satisfies WizardDrmRow;

function wizard(): WizardState {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Encrypted delivery";
	state.inputFiles = [
		{
			key: "main",
			inputKey: "main",
			name: "Source",
			kind: "S3",
			credentialId,
			bucket: "source",
			path: "clip.mov",
		},
	];
	state.output = {
		...state.output,
		credentialId,
		bucket: "delivery",
		basePath: "job",
	};
	state.videos = [{ height: 360, bitrate: 300_000, muxing: { kind: "TS" } }];
	state.audios = [
		{ codec: "AAC", bitrate: 96_000, rate: 48_000, muxing: { kind: "TS" } },
	];
	state.manifests = {
		hls: true,
		dash: false,
		hlsOptions: {
			drmKind: "AES",
			videoMuxingKind: "TS",
			audioMuxingKind: "TS",
		},
	};
	state.drm = [aes, { ...aes, muxingKey: "a96", keyFileUri: "audio.key" }];
	return state;
}

function errors(plan: EncodingPlan) {
	return validatePlan(plan).filter((issue) => issue.level === "error");
}

const planOf = (state: WizardState) =>
	encodingPlanSchema.parse(buildPlan(state));

const wrmXml = '<Tenant id="fixture">event</Tenant><Asset>demo</Asset>';

it.each([
	{ kind: "MP4", path: "", autoPath: undefined },
	{ kind: "MP4", path: "video/duplicate", autoPath: "video/duplicate" },
	{ kind: "FMP4", path: "video/duplicate", autoPath: "video/duplicate" },
	{ kind: undefined, path: "video/duplicate", autoPath: "video/duplicate" },
] as const)("omits legacy automatic ClearKey paths and round-trips explicit destinations ($kind, $path)", ({
	kind,
	path,
	autoPath,
}) => {
	const state = wizard();
	state.output.publicRead = true;
	state.videos = [
		{
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind,
				...(kind === "MP4" ? { filename: "encrypted.mp4" } : {}),
				path,
				autoPath,
			},
		},
	];
	state.audios = [];
	state.manifests = { hls: false, dash: false };
	state.drm = [
		{
			kind: "CLEARKEY",
			muxingKey: "v360",
			credentialId,
			kid: "04".repeat(16),
			path: "protected/clearkey",
			acl: "PRIVATE",
		},
	];
	expect(planOf({ ...state, drm: [] }).muxings[0]?.destination?.path).toBe(
		`job/${path}`,
	);
	const protectedPlan = planOf(state);
	expect(protectedPlan.muxings[0]).not.toHaveProperty("destination");

	for (const explicitPath of ["job/", "job/selected/clear"]) {
		const withClearCopy = encodingPlanSchema.parse({
			...protectedPlan,
			muxings: [
				{
					...protectedPlan.muxings[0],
					destination: {
						outputKey: "origin",
						path: explicitPath,
						acl: "PUBLIC_READ",
					},
				},
			],
		});
		expect(errors(withClearCopy)).toEqual([]);
		expect(planOf(planToWizardState(withClearCopy))).toEqual(withClearCopy);
	}
});

it.each([
	"FMP4",
	undefined,
] as const)("requires an explicit clear copy for older duplicated fMP4 audio (%s)", (kind) => {
	const state = wizard();
	state.output.publicRead = true;
	state.videos = [];
	state.audios = [
		{
			codec: "AAC",
			bitrate: 96_000,
			rate: 48_000,
			muxing: { kind, path: "audio/a96-2" },
		},
	];
	state.manifests = { hls: false, dash: false };
	const clearKey = {
		kind: "CLEARKEY",
		muxingKey: "a96",
		credentialId,
		kid: "04".repeat(16),
		path: "protected/audio",
		acl: "PRIVATE",
	} satisfies WizardDrmRow;
	const withCenc = planOf({ ...state, drm: [{ ...clearKey, kind: "CENC" }] });
	expect(withCenc.muxings[0]?.destination?.path).toBe("job/audio/a96-2");
	const protectedPlan = planOf({ ...state, drm: [clearKey] });
	expect(errors(protectedPlan)).toEqual([]);
	expect(protectedPlan.muxings[0]).not.toHaveProperty("destination");
	expect(
		compilePlan(protectedPlan).find(({ step }) => step === "muxing:a96")?.refs,
	).not.toHaveProperty("outputId");
});

it.each([
	"FMP4",
	"MP4",
] as const)("retains standalone ClearKey in the %s VOD editor", (kind) => {
	const state = wizard();
	state.videos = [
		{
			height: 360,
			bitrate: 300_000,
			muxing: {
				kind,
				...(kind === "MP4" ? { filename: "encrypted.mp4" } : {}),
			},
		},
	];
	state.audios = [];
	state.manifests = { hls: false, dash: false };
	state.drm = [
		{
			kind: "CLEARKEY",
			muxingKey: "v360",
			credentialId,
			kid: "04".repeat(16),
			path: "protected/clearkey",
			acl: "PRIVATE",
		},
	];
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	expect(compilePlan(plan)).toContainEqual(
		expect.objectContaining({
			kind: "CREATE_DRM_TYPED",
			payload: expect.objectContaining({
				drmKind: "CLEARKEY",
				muxingKind: kind,
				credentialId,
				kid: "04".repeat(16),
				outputPath: "job/protected/clearkey",
				acl: "PRIVATE",
			}),
			refs: expect.objectContaining({ outputId: "output:origin" }),
		}),
	);
	expect(planOf(planToWizardState(plan))).toEqual(plan);
});

it.each([
	"PLAYREADY",
	"CENC",
] as const)("round-trips PlayReady header XML for %s", (kind) => {
	const state = wizard();
	state.videos = [{ height: 360, bitrate: 300_000, muxing: { kind: "FMP4" } }];
	state.audios = [];
	state.manifests = { hls: false, dash: false };
	const server = "https://license.example.test/playready";
	state.drm =
		kind === "CENC"
			? [
					{
						kind,
						muxingKey: "v360",
						credentialId,
						kid: playready.kid,
						playReadyLaUrl: server,
						playReadyWrmHeaderCustomAttributes: wrmXml,
					},
				]
			: [
					{
						...playready,
						keySource: "KEY_SEED",
						laUrl: server,
						wrmHeaderCustomAttributes: wrmXml,
					},
				];
	const plan = planOf(state);
	expect(plan.drm[0]).toMatchObject(
		kind === "CENC"
			? {
					playReady: {
						laUrl: server,
						additionalInformation: { wrmHeaderCustomAttributes: wrmXml },
					},
				}
			: {
					laUrl: server,
					additionalInformation: { wrmHeaderCustomAttributes: wrmXml },
				},
	);
	expect(errors(plan)).toEqual([]);
	expect(planOf(planToWizardState(plan))).toEqual(plan);
	if (kind === "PLAYREADY") {
		const credentialErrors = (provider: string) =>
			validatePlan(plan, {
				credentialProviders: new Map([[credentialId, provider]]),
			}).filter(({ code }) => code === "DRM_CREDENTIAL");
		expect(credentialErrors("DRM_PLAYREADY_KEY_SEED")).toEqual([]);
		expect(credentialErrors("DRM_CENC")).toHaveLength(1);
		const template = parse(planToEncodingTemplateYaml(plan)).encodings.main
			.muxings.fmp4.v360.drm.playready["v360-playready"].properties;
		expect(template).toMatchObject({
			keySeed: expect.stringContaining("KEY_SEED"),
			additionalInformation: { wrmHeaderCustomAttributes: wrmXml },
		});
		expect(template).not.toHaveProperty("key");
		expect(template).not.toHaveProperty("keySource");
	}
	const invalid = { ...plan.drm[0] };
	for (const xml of ["<Tenant>unclosed", '<Tenant id="Sports & News"/>']) {
		const badXml = { wrmHeaderCustomAttributes: xml };
		const row =
			kind === "CENC"
				? {
						...invalid,
						playReady: { laUrl: server, additionalInformation: badXml },
					}
				: { ...invalid, additionalInformation: badXml };
		expect(encodingPlanSchema.safeParse({ ...plan, drm: [row] }).success).toBe(
			false,
		);
	}
});

it.each([
	["PROGRESSIVE_WEBM", "AV1"],
	["WEBM", "VP9"],
] as const)("rejects PlayReady header XML on unsupported %s %s packaging", (kind, codec) => {
	const state = wizard();
	state.videos = [{ height: 360, bitrate: 300_000, codec, muxing: { kind } }];
	state.audios = [];
	state.manifests = { hls: false, dash: false };
	state.drm = [
		{
			kind: "CENC",
			muxingKey: "v360",
			credentialId,
			kid: playready.kid,
			playReadyLaUrl: "https://license.example.test/playready",
			playReadyWrmHeaderCustomAttributes: wrmXml,
		},
	];
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_DRM_PLAYREADY_CUSTOM_ATTRIBUTES",
			path: "drm[0].playReady.additionalInformation.wrmHeaderCustomAttributes",
		}),
	);
});

it("keeps a PlayReady seed in a distinct write-only credential shape", () => {
	const seed = "ABCD".repeat(10);
	const body = {
		provider: "DRM_PLAYREADY_KEY_SEED",
		label: "Seed fixture",
		secret: { keySeed: seed },
	};
	expect(createCredentialSchema.parse(body)).toMatchObject(body);
	expect(
		createCredentialSchema.safeParse({ ...body, secret: { keySeed: "QUJD" } })
			.success,
	).toBe(false);
	expect(
		createCredentialSchema.safeParse({
			...body,
			secret: { keySeed: seed, key: "01".repeat(16) },
		}).success,
	).toBe(false);
	expect(
		createCredentialSchema.safeParse({ ...body, provider: "DRM_CENC" }).success,
	).toBe(false);
});

function aesHlsWizard(): WizardState {
	const state = wizard();
	state.videos[0] = {
		height: 360,
		bitrate: 300_000,
		muxing: { kind: "FMP4", path: "clear/video" },
	};
	state.audios[0] = {
		codec: "AAC",
		bitrate: 96_000,
		rate: 48_000,
		muxing: {
			kind: "PACKED_AUDIO",
			segmentLength: 5,
			segmentNamingTemplate: "audio-%number%.aac",
			startOffset: 1,
		},
	};
	state.manifests.hlsOptions = {
		drmKind: "AES",
		videoMuxingKind: "FMP4",
		audioMuxingKind: "PACKED_AUDIO",
	};
	state.drm = [
		{ ...aes, method: "SAMPLE_AES", path: "secure/video" },
		{ ...aes, muxingKey: "a96", keyFileUri: "audio.key", path: "secure/audio" },
	];
	return state;
}

function sampleAesHlsWithAudio(withAudio: boolean): WizardState {
	const state = aesHlsWizard();
	state.manifests.hlsOptions = {
		...state.manifests.hlsOptions,
		audioGroupId: "dialogue",
	};
	if (!withAudio) {
		state.audios = [];
		state.drm = state.drm?.filter(({ muxingKey }) => muxingKey === "v360");
	}
	return state;
}

const sampleAesAudioCases = [
	{ layout: "video-only", withAudio: false },
	{ layout: "separate audio", withAudio: true },
];

it.each(
	sampleAesAudioCases,
)("exports a valid fMP4 SAMPLE-AES HLS audio reference for $layout", ({
	withAudio,
}) => {
	const plan = planOf(sampleAesHlsWithAudio(withAudio));
	expect(errors(plan)).toEqual([]);
	const hls = parse(planToEncodingTemplateYaml(plan)).manifests.hls.hls;
	const variant = hls.streams.v360.properties;
	expect(variant).toMatchObject({
		drmId: "$/encodings/main/muxings/fmp4/v360/drm/aes/v360-aes",
		segmentPath: "secure/video",
		uri: "video_300000.m3u8",
	});
	const fixed = compilePlan(plan).find(
		({ kind }) => kind === "CREATE_HLS_STREAM_INFO",
	);
	if (withAudio) {
		expect(hls.media.audio.a96.properties).toMatchObject({
			groupId: "dialogue",
			drmId: "$/encodings/main/muxings/packedAudio/a96/drm/aes/a96-aes",
			segmentPath: "secure/audio",
			uri: "audio_96000.m3u8",
		});
		expect(variant.audio).toBe("dialogue");
		expect(fixed?.payload.audio).toBe("dialogue");
	} else {
		expect(hls.media).not.toHaveProperty("audio");
		expect(variant).not.toHaveProperty("audio");
		expect(fixed?.payload).not.toHaveProperty("audio");
	}
});

it.each(
	sampleAesAudioCases,
)("compiles the native fMP4 SAMPLE-AES Per-Title variant for $layout", ({
	withAudio,
}) => {
	const state = sampleAesHlsWithAudio(withAudio);
	state.timing = "POST_ENCODING";
	state.videos = state.videos.map((video) => ({
		...video,
		height: null,
		bitrate: null,
		extras: { key: "v360", mode: "PER_TITLE_TEMPLATE" },
		muxing: { ...video.muxing, path: "clear/video/{bitrate}/" },
	}));
	state.startOptions = { perTitle: { h264: { autoRepresentations: true } } };
	state.drm = state.drm?.map((row) =>
		row.muxingKey === "v360"
			? { ...row, path: "secure/video/{bitrate}/" }
			: row,
	);
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	const ops = compilePlan(plan);
	expect(ops.find(({ step }) => step === "drm:v360-aes")).toMatchObject({
		kind: "CREATE_DRM_TYPED",
		payload: {
			drmKind: "AES",
			method: "SAMPLE_AES",
			outputPath: "job/secure/video/{bitrate}/",
		},
	});
	const expansion = ops.find(
		({ kind }) => kind === "CREATE_HLS_PER_TITLE_VARIANTS",
	);
	expect(expansion).toMatchObject({
		payload: {
			muxingKind: "FMP4",
			drm: { kind: "AES" },
			uriTemplate: "video_{avgBitrate}.m3u8",
			stripBase: "job/",
		},
	});
	const audio = ops.find(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA");
	if (withAudio) {
		expect(audio).toMatchObject({
			payload: { groupId: "dialogue", segmentPath: "secure/audio" },
			refs: { drmId: "drm:a96-aes" },
		});
		expect(expansion?.payload.audio).toBe("dialogue");
	} else {
		expect(audio).toBeUndefined();
		expect(expansion?.payload).not.toHaveProperty("audio");
	}
});

it("authorizes the chosen fMP4 and Packed Audio writers on a manual AES HLS master", () => {
	const plan = planOf(aesHlsWizard());
	expect(errors(plan)).toEqual([]);
	expect(plan.muxings).toMatchObject([
		{
			kind: "FMP4",
			destination: { outputKey: "origin", path: "job/clear/video" },
		},
		{
			kind: "PACKED_AUDIO",
			segmentLength: 5,
			segmentNamingTemplate: "audio-%number%.aac",
			startOffset: 1,
		},
	]);
	expect(plan.muxings[1]).not.toHaveProperty("destination");
	expect(plan.manifests[0]).toMatchObject({ mediaVersion: "HLS_V6" });
	const steps = compilePlan(plan);
	expect(
		steps.find((op) => op.kind === "CREATE_HLS_STREAM_INFO"),
	).toMatchObject({
		payload: { segmentPath: "secure/video", uri: "video_300000.m3u8" },
		refs: { drmId: "drm:v360-aes", muxingId: "muxing:v360" },
	});
	expect(
		steps.find((op) => op.kind === "CREATE_HLS_AUDIO_MEDIA"),
	).toMatchObject({
		payload: { segmentPath: "secure/audio", uri: "audio_96000.m3u8" },
		refs: { drmId: "drm:a96-aes", muxingId: "muxing:a96" },
	});
	const restored = planToWizardState(plan);
	expect(restored.audioFile).toBeUndefined();
	expect(planOf(restored)).toMatchObject({
		muxings: plan.muxings,
		drm: plan.drm,
		manifests: plan.manifests,
	});
});

it("rejects unverified methods on the new fMP4 and Packed Audio HLS routes", () => {
	const state = aesHlsWizard();
	state.drm = [
		{ ...aes, path: "secure/video" },
		{ ...aes, muxingKey: "a96", path: "secure/audio", method: "SAMPLE_AES" },
	];
	expect(errors(planOf(state))).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				code: "PLAN_HLS_AES_METHOD_UNSUPPORTED",
				message: expect.stringContaining("SAMPLE-AES"),
			}),
			expect.objectContaining({
				code: "PLAN_HLS_AES_METHOD_UNSUPPORTED",
				message: expect.stringContaining("AES-128"),
			}),
		]),
	);
});

it("requires a manual HLS route with a compatible fMP4 SAMPLE-AES codec", () => {
	const state = aesHlsWizard();
	state.videos = state.videos.map((video) => ({ ...video, codec: "AV1" }));
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_AES_CODEC_UNSUPPORTED",
			path: "manifests[0].drmKind",
		}),
	);
});

it.each([
	["FMP4", "AV1", "SAMPLE_AES", "PLAN_HLS_AES_CODEC_UNSUPPORTED"],
	["FMP4", "H264", "AES_128", "PLAN_HLS_AES_METHOD_UNSUPPORTED"],
	["FMP4", "H264", "SAMPLE_AES", undefined],
	["FMP4", "H265", "SAMPLE_AES", undefined],
	["TS", "H264", "SAMPLE_AES", undefined],
] as const)("validates an explicit %s %s %s HLS video child", (container, codec, method, expected) => {
	const state = aesHlsWizard();
	const muxingKey = container === "TS" ? "v360" : "v540";
	state.videos = [
		{
			height: 360,
			bitrate: 300_000,
			encodingMode: "STANDARD",
			muxing: { kind: "TS", path: "clear/video" },
		},
		...(container === "FMP4"
			? [
					{
						codec,
						height: 540,
						bitrate: 600_000,
						encodingMode: "STANDARD" as const,
						muxing: { kind: "FMP4" as const, path: "clear/angle" },
					},
				]
			: []),
	];
	state.audios = [];
	state.manifests.hlsOptions = {
		videoMuxingKind: "TS",
		detailed: {
			additionalMedia: [
				{
					type: "VIDEO",
					name: "Protected angle",
					groupId: "angle",
					muxingKey,
					drmKey: `${muxingKey}-aes`,
					uri: "protected-angle.m3u8",
				},
			],
		},
	};
	state.drm = [{ ...aes, muxingKey, method, path: "secure/video" }];
	const plan = planOf(state);
	const issues = errors(plan);
	if (expected) {
		expect(issues).toEqual([
			expect.objectContaining({
				code: expected,
				path: "manifests[0].detailed.additionalMedia[0].drmKey",
			}),
		]);
	} else {
		expect(issues).toEqual([]);
		expect(
			compilePlan(plan).find((op) => op.kind === "CREATE_HLS_VIDEO_MEDIA"),
		).toMatchObject({ refs: { drmId: `drm:${muxingKey}-aes` } });
	}
});

function progressiveTsAesWizard(): WizardState {
	const state = wizard();
	state.videos = [
		{
			codec: "H264",
			height: 360,
			bitrate: 300_000,
			muxing: { kind: "PROGRESSIVE_TS", filename: "delivery.ts" },
		},
	];
	state.audios = [];
	state.manifests = { hls: false, dash: false };
	state.drm = [
		{
			...aes,
			method: "SAMPLE_AES",
			keyFileUri: "delivery.key",
			path: "encrypted",
			acl: "PRIVATE",
		},
	];
	return state;
}

it.each([
	"AES_128",
	"SAMPLE_AES",
] as const)("rebuilds a saved Progressive TS file with %s output ownership", (method) => {
	const state = progressiveTsAesWizard();
	state.drm = [
		{
			...aes,
			method,
			keyFileUri: "delivery.key",
			path: "encrypted",
			acl: "PRIVATE",
		},
	];
	const parsed = planOf(state);
	expect(errors(parsed)).toEqual([]);
	expect(parsed.muxings[0]?.destination).toBeUndefined();
	expect(parsed.drm[0]).toMatchObject({
		kind: "AES",
		method,
		keyFileUri: "delivery.key",
		destination: { path: "job/encrypted", acl: "PRIVATE" },
	});
	const restored = planToWizardState(parsed);
	expect(planOf(restored).muxings).toEqual(parsed.muxings);
	expect(planOf(restored).drm).toEqual(parsed.drm);
});

it("rejects explicit IVs for Progressive TS AES before compiling delivery", () => {
	const state = progressiveTsAesWizard();
	state.drm = [{ ...aes, path: "encrypted", iv: "01".repeat(16) }];
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_PROGRESSIVE_TS_AES_IV",
			path: "drm[0].iv",
		}),
	);
});

it("allows whole-file AES with HEVC while rejecting unqualified Progressive TS sample encryption", () => {
	const state = progressiveTsAesWizard();
	const video = state.videos[0];
	if (!video) throw new Error("Missing Progressive TS rendition");
	video.codec = "H265";
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_PROGRESSIVE_TS_SAMPLE_AES_CODEC",
			path: "drm[0].method",
		}),
	);
	state.drm = [{ ...aes, path: "encrypted" }];
	expect(errors(planOf(state))).toEqual([]);
});

it("reserves both the protected Progressive TS object and the provisioned key", () => {
	const state = progressiveTsAesWizard();
	const video = state.videos[0];
	if (!video?.muxing) throw new Error("Missing Progressive TS muxing");
	video.muxing.path = "encrypted";
	state.drm = [{ ...aes, path: "encrypted", keyFileUri: "delivery.ts" }];
	const issues = errors(planOf(state));
	expect(issues).toContainEqual(
		expect.objectContaining({
			code: "PLAN_OUTPUT_FILE_COLLISION",
			path: "muxings[0].filename",
		}),
	);
	expect(issues).toContainEqual(
		expect.objectContaining({
			code: "PLAN_AES_KEY_FILE_COLLISION",
			path: "drm[0].keyFileUri",
		}),
	);
	video.muxing.path = "clear";
	state.drm = [{ ...aes, path: "encrypted", keyFileUri: "delivery.key" }];
	expect(errors(planOf(state))).toEqual([]);
});

function sharedKeyFilePlan() {
	const state = aesHlsWizard();
	state.drm = [
		{ ...aes, method: "SAMPLE_AES", path: "secure", keyFileUri: "content.key" },
		{
			...aes,
			credentialId: "00000000-0000-4000-8000-000000000011",
			muxingKey: "a96",
			path: "secure",
			keyFileUri: "content.key",
		},
	];
	return planOf(state);
}

const keyFileIssues = (plan: EncodingPlan) =>
	errors(plan).filter(({ code }) => code === "PLAN_AES_KEY_FILE_COLLISION");

it("refuses one provisioned key object for different vault credentials even when media names are disjoint", () => {
	const plan = sharedKeyFilePlan();
	expect(errors(plan)).toEqual([
		expect.objectContaining({
			code: "PLAN_AES_KEY_FILE_COLLISION",
			path: "drm[1].keyFileUri",
			message: expect.stringContaining("job/secure/content.key"),
		}),
	]);
	expect(
		errors(
			encodingPlanSchema.parse({
				...plan,
				drm: plan.drm.map((drm) => ({
					...drm,
					credentialId,
					iv: drm.muxingKey === "a96" ? "03".repeat(16) : undefined,
				})),
			}),
		),
	).toEqual([]);
});

it("resolves key object identities across aliases and common mirrors", () => {
	const plan = sharedKeyFilePlan();
	const origin = plan.outputs[0];
	if (origin?.kind !== "S3") throw new Error("Expected S3 storage fixture");
	const movedAudio = encodingPlanSchema.parse({
		...plan,
		outputs: [
			origin,
			{ ...origin, key: "alias" },
			{ ...origin, key: "separate", bucket: "separate" },
			{ ...origin, key: "mirror", bucket: "mirror" },
		],
		drm: plan.drm.map((drm) =>
			drm.muxingKey === "a96"
				? { ...drm, destination: { outputKey: "alias", path: "job/./secure/" } }
				: drm,
		),
	});
	expect(keyFileIssues(movedAudio)).toHaveLength(1);
	const separate = encodingPlanSchema.parse({
		...movedAudio,
		drm: movedAudio.drm.map((drm) =>
			drm.muxingKey === "a96"
				? { ...drm, destination: { ...drm.destination, outputKey: "separate" } }
				: drm,
		),
	});
	expect(keyFileIssues(separate)).toEqual([]);
	expect(
		keyFileIssues({ ...separate, deliveryMirrors: [{ outputKey: "mirror" }] }),
	).toHaveLength(1);
});

it.each([
	["init.mp4", "job/secure/init.mp4"],
	["audio-1.aac", "audio-%number%.aac"],
] as const)("rejects a provisioned key filename %s reserved by a media writer", (keyFileUri, writerName) => {
	const plan = sharedKeyFilePlan();
	const updated = encodingPlanSchema.parse({
		...plan,
		drm: plan.drm.map((drm) =>
			drm.muxingKey === "v360" ? { ...drm, keyFileUri } : drm,
		),
	});
	expect(keyFileIssues(updated)).toEqual([
		expect.objectContaining({
			path: "drm[0].keyFileUri",
			message: expect.stringContaining(writerName),
		}),
	]);
});

it("emits a playable variant for audio-only encrypted Packed Audio", () => {
	const state = aesHlsWizard();
	state.videos = [];
	state.drm = state.drm?.filter(({ muxingKey }) => muxingKey === "a96");
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	expect(plan.manifests[0]).toMatchObject({ audioVariantStreams: true });
	expect(
		compilePlan(plan).find((op) => op.kind === "CREATE_HLS_STREAM_INFO"),
	).toMatchObject({
		payload: { segmentPath: "secure/audio", uri: "audio_96000.m3u8" },
		refs: { drmId: "drm:a96-aes", muxingId: "muxing:a96" },
	});
	expect(planToWizardState(plan).audioFile).toBeUndefined();
});

it.each([
	undefined,
	true,
])("refuses audio-only HLS when its pin selects no Packed Audio leg (variants %s)", (audioVariantStreams) => {
	const state = aesHlsWizard();
	state.videos = [];
	state.drm = state.drm?.filter(({ muxingKey }) => muxingKey === "a96");
	state.manifests.hlsOptions = {
		...state.manifests.hlsOptions,
		audioMuxingKind: "FMP4",
		audioVariantStreams,
	};
	const plan = planOf(state);
	expect(
		compilePlan(plan).filter(({ kind }) => kind === "CREATE_HLS_STREAM_INFO"),
	).toEqual([]);
	expect(errors(plan)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_AUDIO_UNSELECTED",
			path: "manifests[0].audioMuxingKind",
		}),
	);
});

it("retains a valid muxed TS variant when the HLS audio pin selects no separate track", () => {
	const state = wizard();
	state.drm = [];
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "TS", muxedAudioKeys: ["a96"] },
	}));
	state.audios = state.audios.map((audio) => ({
		...audio,
		muxing: { kind: "TS", ownContainer: false },
	}));
	state.manifests.hlsOptions = {
		videoMuxingKind: "TS",
		audioMuxingKind: "FMP4",
	};
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	const variant = compilePlan(plan).find(
		(op) => op.kind === "CREATE_HLS_STREAM_INFO",
	);
	expect(variant).toBeDefined();
	expect(variant?.payload).not.toHaveProperty("audio");
});

it("rejects shared clear and encrypted Packed Audio media in the same bucket", () => {
	const state = aesHlsWizard();
	state.audios = state.audios.map((audio) => ({
		...audio,
		muxing: { ...audio.muxing, path: "secure/audio" },
	}));
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
			message: expect.stringContaining("audio-%number%.aac"),
		}),
	);
});

it("rejects colliding clear and protected TS writes in the ordinary wizard path", () => {
	const state = wizard();
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "TS", path: "protected/video" },
	}));
	state.drm = [
		{ ...aes, path: "protected/video" },
		{ ...aes, muxingKey: "a96", keyFileUri: "audio.key" },
	];
	const plan = planOf(state);
	expect(errors(plan)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[0].destination.path",
			message: expect.stringContaining("seg_%number%.ts"),
		}),
	);
	state.drm[0] = { ...aes, path: "protected/video/secured" };
	const distinct = planOf(state);
	expect(errors(distinct)).toEqual([]);
	expect(
		compilePlan(distinct).find((op) => op.kind === "CREATE_HLS_STREAM_INFO")
			?.payload.segmentPath,
	).toBe("protected/video/secured");
});

it("resolves storage aliases and preserves explicitly disjoint TS segment names", () => {
	const state = wizard();
	state.drm = [
		{ ...aes, path: "protected" },
		{ ...aes, muxingKey: "a96", keyFileUri: "audio.key", path: "protected" },
	];
	const collided = planOf(state);
	expect(errors(collided)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
		}),
	);
	const primary = collided.outputs[0];
	if (!primary) throw new Error("Missing storage fixture");
	const alternate = encodingPlanSchema.parse({
		...collided,
		outputs: [
			primary,
			{ ...primary, key: "alias", name: "Same bucket under another key" },
		],
		drm: collided.drm.map((row) =>
			row.muxingKey === "a96"
				? { ...row, destination: { ...row.destination, outputKey: "alias" } }
				: row,
		),
	});
	expect(errors(alternate)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
		}),
	);
	const distinct = encodingPlanSchema.parse({
		...alternate,
		muxings: alternate.muxings.map((row) =>
			row.kind === "TS" && row.streamKey === "a96"
				? { ...row, segmentNaming: "audio_%number%.ts" }
				: row,
		),
	});
	expect(errors(distinct)).toEqual([]);
});

it("rejects the shared default path for sibling fMP4 DRM writers", () => {
	const state = wizard();
	state.manifests = {
		hls: false,
		dash: true,
		dashOptions: { drmKind: "WIDEVINE" },
	};
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "FMP4" },
	}));
	state.audios = [];
	state.drm = [widevine, playready];
	expect(errors(planOf(state))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
			path: "drm[1].destination.path",
			message: expect.stringContaining("init.mp4"),
		}),
	);
	state.drm = [widevine, { ...playready, path: "playready/video" }];
	expect(errors(planOf(state))).toEqual([]);
});

it("requires the selected AES tracks on every target serving the HLS master", () => {
	const submitted = planOf(wizard());
	const primary = submitted.outputs[0];
	if (!primary) throw new Error("Missing storage fixture");
	const isolated = encodingPlanSchema.parse({
		...submitted,
		outputs: [
			primary,
			{
				...primary,
				key: "private-media",
				name: "Private origin",
				bucket: "other-media",
			},
		],
		drm: submitted.drm.map((row) => ({
			...row,
			destination: { ...row.destination, outputKey: "private-media" },
		})),
	});
	expect(
		errors(isolated).filter(
			({ code }) => code === "PLAN_DRM_MANIFEST_TARGET_MISMATCH",
		),
	).toHaveLength(2);
	const mirrored = encodingPlanSchema.parse({
		...isolated,
		outputs: [
			...isolated.outputs,
			{ ...primary, key: "mirror", name: "Mirror on master bucket" },
		],
		deliveryMirrors: [{ outputKey: "mirror" }],
	});
	expect(errors(mirrored)).toEqual([]);
});

it("binds an explicit Widevine video representation alongside clear DASH audio", () => {
	const state = wizard();
	state.videos = state.videos.map((video) => ({
		...video,
		muxing: { kind: "FMP4" },
	}));
	state.audios = state.audios.map((audio) => ({
		...audio,
		muxing: { kind: "FMP4" },
	}));
	state.manifests = {
		hls: false,
		dash: true,
		dashOptions: {
			detailed: {
				representations: [{ muxingKey: "v360", drmRepresentation: true }],
			},
		},
	};
	state.drm = [widevine];
	const plan = planOf(state);
	expect(errors(plan)).toEqual([]);
	expect(
		compilePlan(plan)
			.filter(({ kind }) => kind === "CREATE_DASH_REPRESENTATION_FMP4")
			.map(({ step, refs }) => [step, refs.drmId]),
	).toEqual([
		["manifest:dash:rep:v360", "drm:v360-widevine"],
		["manifest:dash:rep:a96", undefined],
	]);
});
