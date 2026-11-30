import { randomUUID } from "node:crypto";
import {
	compilePlan,
	curlForStep,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import { afterEach, expect, it, vi } from "vitest";
import sample from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { executeStep } from "./executor";
import { ProviderCreateRefusal } from "./provider-create-refusal";
import { createBitmovinSdkOps } from "./sdk-ops";
import type { CreateStamp } from "./stamping-fetch";

const enc = randomUUID();
const muxingId = randomUUID();
const stream = randomUUID();
const output = randomUUID();
const created = randomUUID();
const credentialId = randomUUID();
const drmKey = "ab".repeat(16);
const kid = "cd".repeat(16);
const pssh = "Zml4dHVyZSBwc3No";
const dest = { outputKey: "origin", path: "packaging-test/" };

function setup(stamp?: CreateStamp, withholdProviderDetails?: true) {
	const audit = vi.fn(async () => {});
	const transport = vi.fn(async (_url: string, _request: RequestInit) =>
		Response.json(
			{ status: "SUCCESS", data: { result: { id: created } } },
			{ status: 201 },
		),
	);
	vi.stubGlobal("fetch", transport);
	return {
		audit,
		transport,
		context: {
			sdk: createBitmovinSdkOps(
				{
					apiKey: "fixture",
					tenantOrgId: "tenant-fixture",
					bitmovinAccountId: "fixture",
					stamp,
					withholdProviderDetails,
				},
				audit,
			),
			ids: new Map<string, string>(),
			resolveCredential: vi.fn(async () => ({
				provider: "DRM_CENC",
				config: {},
				secret: { key: drmKey },
			})),
			poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
		},
	};
}

function plan(
	muxing: { kind: string; [field: string]: unknown },
	audio = false,
	drm: object[] = [],
) {
	const fixtureRendition = sample.renditions.find(
		({ key }) => key === (audio ? "a128" : "v360"),
	);
	const rendition =
		muxing.kind === "MXF"
			? {
					key: "broadcast",
					codec: "H262",
					ingestKey: "video",
					name: "XDCAM delivery",
					rate: 25,
				}
			: muxing.kind === "MP3"
				? {
						key: "audio-mp3",
						codec: "MP3",
						ingestKey: "audio",
						name: "MP3 delivery",
						bitrate: 128000,
						rate: 48000,
					}
				: fixtureRendition;
	if (!rendition) throw new Error("Missing native packaging rendition");
	const parsed = encodingPlanSchema.parse({
		...sample,
		renditions: [rendition],
		muxings: [{ key: "test", streamKey: rendition.key, ...muxing }],
		drm,
		manifests: [],
		generation: { timing: "POST_ENCODING" },
	});
	expect(validatePlan(parsed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	return parsed;
}

function bindReferences(
	operation: ReturnType<typeof compilePlan>[number],
	ids: Map<string, string>,
) {
	for (const [ref, id] of [
		["encodingId", enc],
		["muxingId", muxingId],
		["streamId", stream],
		["outputId", output],
	] as const) {
		const source = operation.refs[ref];
		if (typeof source === "string") ids.set(source, id);
	}
}

async function run(
	compiledPlan: ReturnType<typeof plan>,
	step: string,
	path: string,
	fields: object,
) {
	const { audit, context, transport } = setup();
	const operation = compilePlan(compiledPlan).find((op) => op.step === step);
	if (!operation) throw new Error("Missing native packaging step");
	bindReferences(operation, context.ids);
	const result = await executeStep(operation, context);
	expect(result.resourceId).toBe(created);
	expect(transport).toHaveBeenCalledOnce();
	const call = transport.mock.calls[0];
	if (!call) throw new Error("Missing Bitmovin SDK transport");
	const [url, request] = call;
	expect(new URL(url).pathname).toBe(`/v1${path}`);
	expect(request.method).toBe("POST");
	expect(new Headers(request.headers).get("X-Tenant-Org-Id")).toBe(
		"tenant-fixture",
	);
	const sent = JSON.parse(String(request.body));
	expect(sent).toMatchObject(fields);
	if ("segmentNamingTemplate" in fields)
		expect(sent).not.toHaveProperty("segmentNaming");
	if (step === "muxing:test" || step.startsWith("codec:")) {
		const curl = curlForStep({ ...operation, ...result, status: "DONE" });
		if (!curl.ok) throw new Error(curl.code);
		expect(curl.command).toContain(`curl -X POST '${url}'`);
		const body = / {2}--data '([\s\S]*)'$/.exec(curl.command)?.[1];
		expect(JSON.parse(body ?? "null")).toEqual(sent);
	}
	expect(JSON.stringify([result, audit.mock.calls])).not.toContain(drmKey);
}

afterEach(() => vi.unstubAllGlobals());

it("submits Segmented RAW fields from the AAC packaging wizard", async () => {
	const wizard = DEFAULT_WIZARD_STATE;
	const raw = encodingPlanSchema.parse(
		buildPlan({
			...wizard,
			name: "Raw segments",
			inputFiles: wizard.inputFiles.map((input) => ({
				...input,
				credentialId,
				bucket: "raw-test-input",
				path: "fixture.mp4",
			})),
			output: {
				...wizard.output,
				credentialId,
				bucket: "raw-test-output",
				basePath: "delivery/",
				publicRead: true,
			},
			videos: [],
			audios: [
				{
					codec: "AAC",
					bitrate: 128_000,
					rate: 48_000,
					muxing: {
						key: "test",
						kind: "SEGMENTED_RAW",
						name: "Edited Raw AAC segments",
						path: "raw-audio/",
						segmentLength: 3.5,
						segmentNaming: "raw_%number%.aac",
					},
				},
			],
			manifests: { hls: false, dash: false },
			timing: "POST_ENCODING",
		}),
	);
	expect(validatePlan(raw).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(raw.muxings[0]).toMatchObject({
		kind: "SEGMENTED_RAW",
		streamKey: "a128",
	});
	await run(
		raw,
		"muxing:test",
		`/encoding/encodings/${enc}/muxings/segmented-raw`,
		{
			name: "Edited Raw AAC segments",
			segmentLength: 3.5,
			segmentNaming: "raw_%number%.aac",
			streams: [{ streamId: stream }],
			outputs: [
				{
					outputId: output,
					outputPath: "delivery/raw-audio/",
					acl: [{ permission: "PUBLIC_READ" }],
				},
			],
		},
	);
});

it("submits the five typed delivery muxings through an admitted VOD plan", async () => {
	for (const [kind, slug, fields, audio] of [
		["BROADCAST_TS", "broadcast-ts", { filename: "asset.ts" }, false],
		["BROADCAST_TS", "broadcast-ts", { filename: "audio.ts" }, true],
		["MP3", "mp3", { filename: "asset.mp3" }, true],
		["MXF", "mxf", { filename: "asset.mxf" }, false],
		[
			"PACKED_AUDIO",
			"packed-audio",
			{ segmentLength: 4, segmentNaming: "audio_%number%.aac" },
			true,
		],
		[
			"PACKED_AUDIO",
			"packed-audio",
			{
				segmentLength: 4,
				segmentNamingTemplate: "audio_%number%.aac",
				startOffset: 10,
			},
			true,
		],
		[
			"SEGMENTED_RAW",
			"segmented-raw",
			{ segmentLength: 4, segmentNaming: "part_%number%.aac" },
			true,
		],
	] as const) {
		await run(
			plan(
				{ kind, ...fields, destination: { ...dest, acl: "PRIVATE" } },
				audio,
			),
			"muxing:test",
			`/encoding/encodings/${enc}/muxings/${slug}`,
			{
				...fields,
				streams: [{ streamId: stream }],
				outputs: [
					{
						outputId: output,
						outputPath: dest.path,
						acl: [{ permission: "PRIVATE" }],
					},
				],
				...(kind === "BROADCAST_TS" && {
					configuration: {
						program: { programNumber: 10, pidForPMT: 101 },
						[audio ? "audioStreams" : "videoStreams"]: [{ streamId: stream }],
					},
				}),
			},
		);
	}
});

it("routes embedded DVB, AC-3 and AVC to the correct Broadcast TS SDK stream configuration", async () => {
	const audioId = randomUUID();
	const subtitleInputId = randomUUID();
	const subtitleId = randomUUID();
	const inputId = randomUUID();
	const codecId = randomUUID();
	const built = encodingPlanSchema.parse({
		...sample,
		renditions: [
			sample.renditions.find(({ key }) => key === "v360"),
			{
				key: "ac3",
				codec: "AC3",
				ingestKey: "audio",
				metadata: { language: "ja-JP" },
				rate: 48000,
				bitrate: 192000,
			},
			{ key: "dvb", codec: "DVB_SUBTITLE", ingestKey: "embedded-dvb" },
		],
		captionStreams: [
			{
				key: "embedded-dvb",
				kind: "DVB",
				inputKey: "main",
				inputPath: "media.ts",
				selectionMode: "POSITION_ABSOLUTE",
				position: 2,
			},
		],
		muxings: [
			{
				key: "test",
				kind: "BROADCAST_TS",
				streamKey: "v360",
				additionalStreamKeys: ["ac3", "dvb"],
				filename: "output.ts",
				segmentLength: 4,
				destination: { ...dest, acl: "PRIVATE" },
				configuration: {
					stopOnError: false,
					preventEmptyAdaptionFieldsInVideo: true,
					trackAlignPes: { v360: true },
					trackSettings: {
						v360: {
							startWithDiscontinuityIndicator: true,
							setRaiOnAu: "ACQUISITION_POINT_PACKETS",
							insertAccessUnitDelimiterInAvc: true,
							maxDecodeDelay: 90_000,
						},
						ac3: {
							startWithDiscontinuityIndicator: false,
							setRaiOnAu: "ALL_PES_PACKETS",
							useATSCBufferModel: true,
						},
					},
					streamPids: { v360: 256, ac3: 257, dvb: 258 },
					subtitleTrackRates: { dvb: 50_000 },
				},
			},
		],
		manifests: [],
		generation: { timing: "POST_ENCODING" },
	});
	expect(validatePlan(built).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const { context, transport } = setup();
	const operations = compilePlan(built);
	context.ids.set("encoding", enc);
	context.ids.set("input:main", inputId);
	context.ids.set("stream:v360", stream);
	context.ids.set("stream:ac3", audioId);
	context.ids.set("output:origin", output);
	const creation = [
		["caption:embedded-dvb", subtitleInputId],
		["codec:dvb", codecId],
		["stream:dvb", subtitleId],
		["muxing:test", muxingId],
	] as const;
	for (const [step, id] of creation) {
		const operation = operations.find((op) => op.step === step);
		if (!operation) throw new Error(`Missing DVB publishing step ${step}`);
		transport.mockImplementationOnce(async () =>
			Response.json({ status: "SUCCESS", data: { result: { id } } }),
		);
		const result = await executeStep(operation, context);
		if (!result.resourceId) throw new Error(`Missing resource ID for ${step}`);
		context.ids.set(step, result.resourceId);
		if (step === "muxing:test") {
			const curl = curlForStep({ ...operation, ...result, status: "DONE" });
			if (!curl.ok) throw new Error(curl.code);
			const body = / {2}--data '([\s\S]*)'$/.exec(curl.command)?.[1];
			expect(JSON.parse(body ?? "null")).toEqual(
				JSON.parse(String(transport.mock.lastCall?.[1].body)),
			);
		}
	}
	const wire = transport.mock.calls.map(([url, request]) => [
		new URL(url).pathname,
		JSON.parse(String(request.body)),
	]);
	expect(wire).toMatchObject([
		[
			`/v1/encoding/encodings/${enc}/input-streams/subtitles/dvb-subtitle`,
			{
				inputId,
				inputPath: "media.ts",
				selectionMode: "POSITION_ABSOLUTE",
				position: 2,
			},
		],
		[
			"/v1/encoding/configurations/subtitles/dvb-subtitle",
			{ type: "DVB_SUBTITLE" },
		],
		[
			`/v1/encoding/encodings/${enc}/streams`,
			{
				inputStreams: [{ inputStreamId: subtitleInputId }],
				codecConfigId: codecId,
			},
		],
		[
			`/v1/encoding/encodings/${enc}/muxings/broadcast-ts`,
			{
				streams: [
					{ streamId: stream },
					{ streamId: audioId },
					{ streamId: subtitleId },
				],
				outputs: [
					{
						outputId: output,
						outputPath: dest.path,
						acl: [{ permission: "PRIVATE" }],
					},
				],
				filename: "output.ts",
				segmentLength: 4,
				configuration: {
					program: { programNumber: 10, pidForPMT: 101 },
					transport: {
						stopOnError: false,
						preventEmptyAdaptionFieldsInVideo: true,
					},
					videoStreams: [
						{
							streamId: stream,
							packetIdentifier: 256,
							alignPes: true,
							startWithDiscontinuityIndicator: true,
							setRaiOnAu: "ACQUISITION_POINT_PACKETS",
							insertAccessUnitDelimiterInAvc: true,
							maxDecodeDelay: 90_000,
						},
					],
					audioStreams: [
						{
							streamId: audioId,
							packetIdentifier: 257,
							language: "jpn",
							startWithDiscontinuityIndicator: false,
							setRaiOnAu: "ALL_PES_PACKETS",
							useATSCBufferModel: true,
						},
					],
					subtitleStreams: [
						{ streamId: subtitleId, packetIdentifier: 258, rate: 50_000 },
					],
				},
			},
		],
	]);
});

it.each([
	["TEXT", "text", { filename: "webvtt.vtt", startOffset: 0 }],
	[
		"CHUNKED_TEXT",
		"chunked-text",
		{ segmentLength: 6, segmentNaming: "sub_%number%.vtt", startOffset: 8 },
	],
	[
		"CHUNKED_TEXT",
		"chunked-text",
		{
			segmentLength: 4,
			segmentNamingTemplate: "subtitle_{segment_rand_chars:8}.vtt",
			startOffset: 10.5,
		},
	],
] as const)("serializes %s naming and WebVTT timing with its resolved destination", async (kind, slug, fields) => {
	const parsed = encodingPlanSchema.parse({
		...sample,
		fileStreams: [
			{
				key: "captions",
				inputKey: "main",
				inputPath: "captions/en.vtt",
				fileType: "WEBVTT",
			},
		],
		renditions: [{ key: "vtt", codec: "WEBVTT", ingestKey: "captions" }],
		muxings: [
			{
				key: "test",
				kind,
				streamKey: "vtt",
				...fields,
				destination: { ...dest, acl: "PRIVATE" },
			},
		],
		manifests: [],
		generation: { timing: "POST_ENCODING" },
	});
	expect(validatePlan(parsed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	await run(
		parsed,
		"muxing:test",
		`/encoding/encodings/${enc}/muxings/${slug}`,
		{
			...fields,
			streams: [{ streamId: stream }],
			outputs: [
				{
					outputId: output,
					outputPath: dest.path,
					acl: [{ permission: "PRIVATE" }],
				},
			],
		},
	);
});

it.each([
	{
		codec: "H262",
		kind: "MXF",
		filename: "asset.mxf",
		key: "broadcast",
		path: "video/h262",
		fields: {
			type: "H262",
			name: "XDCAM delivery",
			profile: "MPEG2_422",
			presetConfiguration: "XDCAM_HD_422",
			width: 1920,
			height: 1080,
			bitrate: 50000000,
			rate: 25,
		},
	},
	{
		codec: "MP3",
		kind: "MP3",
		filename: "asset.mp3",
		key: "audio-mp3",
		path: "audio/mp3",
		fields: { type: "MP3", name: "MP3 delivery", bitrate: 128000, rate: 48000 },
	},
])("copies the same $codec codec request the SDK sends", async ({
	codec,
	kind,
	filename,
	key,
	path,
	fields,
}) => {
	await run(
		plan({ kind, filename, destination: dest }, codec === "MP3"),
		`codec:${key}`,
		`/encoding/configurations/${path}`,
		fields,
	);
});
it("submits typed muxing DRM using only the recorded muxing and vault key", async () => {
	for (const [mux, slug, kinds, fields, audio] of [
		[
			"FMP4",
			"fmp4",
			["AES", "CLEARKEY", "MARLIN", "PLAYREADY", "PRIMETIME", "WIDEVINE"],
			{},
			false,
		],
		[
			"MP4",
			"mp4",
			["CLEARKEY", "MARLIN", "PLAYREADY", "WIDEVINE"],
			{ filename: "movie.mp4" },
			false,
		],
		["TS", "ts", ["AES"], {}, false],
		[
			"PROGRESSIVE_TS",
			"progressive-ts",
			["AES"],
			{ filename: "movie.ts" },
			false,
		],
		[
			"PACKED_AUDIO",
			"packed-audio",
			["AES"],
			{ segmentLength: 4, segmentNaming: "audio_%number%.aac" },
			true,
		],
	] as const) {
		for (const kind of kinds) {
			const extra =
				kind === "AES"
					? { method: "AES_128", keyFileUri: "provisioned-key.bin" }
					: {
							kid,
							...(["PRIMETIME", "WIDEVINE"].includes(kind) ? { pssh } : {}),
						};
			await run(
				plan({ kind: mux, ...fields }, audio, [
					{
						key: "drm",
						kind,
						muxingKey: "test",
						credentialId,
						destination: dest,
						...extra,
					},
				]),
				"drm:drm",
				`/encoding/encodings/${enc}/muxings/${slug}/${muxingId}/drm/${kind.toLowerCase()}`,
				{
					...extra,
					key: drmKey,
					outputs: [{ outputId: output, outputPath: dest.path }],
				},
			);
		}
	}
});

it.each([
	{
		muxing: { kind: "FMP4", segmentLength: 4 },
		method: "SAMPLE_AES",
		acl: "PRIVATE",
		slug: "fmp4",
		streamKey: "v360",
		uri: "video_300000.m3u8",
		keyFileUri: "video-content.key",
		manifestKind: "CREATE_HLS_STREAM_INFO",
		manifestSlug: "streams",
		hls: { videoMuxingKind: "FMP4" },
	},
	{
		muxing: {
			kind: "PACKED_AUDIO",
			segmentLength: 4,
			segmentNaming: "audio_%number%.aac",
		},
		method: "AES_128",
		acl: "PUBLIC_READ",
		slug: "packed-audio",
		streamKey: "a128",
		uri: "audio_128000.m3u8",
		keyFileUri: "audio-content.key",
		manifestKind: "CREATE_HLS_AUDIO_MEDIA",
		manifestSlug: "media/audio",
		hls: { audioMuxingKind: "PACKED_AUDIO", audioVariantStreams: true },
	},
] as const)("binds the $slug AES writer and the manual HLS association at the SDK transport", async ({
	muxing,
	method,
	acl,
	slug,
	streamKey,
	uri,
	keyFileUri,
	manifestKind,
	manifestSlug,
	hls,
}) => {
	const { audit, context, transport } = setup();
	const manifestId = randomUUID();
	const protectedOutput = { ...dest, path: `${dest.path}protected/`, acl };
	const parsed = encodingPlanSchema.parse({
		...sample,
		renditions: sample.renditions.filter(({ key }) => key === streamKey),
		muxings: [{ ...muxing, key: "test", streamKey }],
		drm: [
			{
				key: "content",
				kind: "AES",
				muxingKey: "test",
				method,
				keyFileUri,
				credentialId,
				iv: "01".repeat(16),
				destination: protectedOutput,
			},
		],
		manifests: [
			{
				kind: "HLS",
				key: "aes",
				destination: dest,
				generationMode: "MANUAL",
				drmKind: "AES",
				...hls,
			},
		],
	});
	expect(validatePlan(parsed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const operations = compilePlan(parsed);
	const mux = operations.find(({ step }) => step === "muxing:test");
	const drm = operations.find(({ step }) => step === "drm:content");
	const entry = operations.find(({ kind }) => kind === manifestKind);
	if (!mux || !drm || !entry)
		throw new Error("Missing AES delivery operations");
	bindReferences(mux, context.ids);
	bindReferences(drm, context.ids);
	bindReferences(entry, context.ids);
	context.ids.set("manifest:aes", manifestId);
	transport.mockImplementationOnce(async () =>
		Response.json(
			{ status: "SUCCESS", data: { result: { id: muxingId } } },
			{ status: 201 },
		),
	);
	const muxingResult = await executeStep(mux, context);
	expect(muxingResult.resourceId).toBe(muxingId);
	context.ids.set(mux.step, muxingId);
	const protection = await executeStep(drm, context);
	if (!protection.resourceId) throw new Error("Missing DRM resource");
	context.ids.set(drm.step, protection.resourceId);
	const rendition = await executeStep(entry, context);
	expect(transport.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
		`/v1/encoding/encodings/${enc}/muxings/${slug}`,
		`/v1/encoding/encodings/${enc}/muxings/${slug}/${muxingId}/drm/aes`,
		`/v1/encoding/manifests/hls/${manifestId}/${manifestSlug}`,
	]);
	const [muxingBody, drmBody, entryBody] = transport.mock.calls.map(
		([, request]) => JSON.parse(String(request.body)),
	);
	expect(muxingBody).toMatchObject({ streams: [{ streamId: stream }] });
	expect(muxingBody.outputs ?? []).toEqual([]);
	expect(drmBody).toMatchObject({
		method,
		keyFileUri,
		key: drmKey,
		iv: "01".repeat(16),
		outputs: [
			{
				outputId: output,
				outputPath: protectedOutput.path,
				acl: [{ permission: acl }],
			},
		],
	});
	expect(entryBody).toMatchObject({
		encodingId: enc,
		drmId: protection.resourceId,
		muxingId,
		streamId: stream,
		segmentPath: "protected/",
		uri,
	});
	if (slug === "fmp4") expect(entryBody).not.toHaveProperty("audio");
	expect(
		JSON.stringify([protection, rendition, audit.mock.calls]),
	).not.toContain(drmKey);
});

it("submits the three typed progressive TS ID3 formats through the compiled plan", async () => {
	for (const [format, slug, fields] of [
		["FRAME_ID", "frame-id", { frameId: "TIT2", bytes: "Zml4dHVyZQ==" }],
		["PLAIN_TEXT", "plain-text", { frameId: "TIT2", text: "Fixture label" }],
		["RAW", "raw", { bytes: "SUQzAwAAAAAAAA==" }],
	] as const) {
		for (const position of [
			{ positionMode: "TIME", time: 1.25 },
			{ positionMode: "FRAME", frame: 0 },
		] as const) {
			await run(
				plan({
					kind: "PROGRESSIVE_TS",
					filename: "movie.ts",
					destination: dest,
					id3Tags: [{ key: "cue", format, ...position, ...fields }],
				}),
				"id3:test:cue",
				`/encoding/encodings/${enc}/muxings/progressive-ts/${muxingId}/id3/${slug}`,
				{ ...fields, ...position },
			);
		}
	}
});

it("sends authored RAW ID3 bytes with the exact Progressive TS placement fields", async () => {
	const wizard = DEFAULT_WIZARD_STATE;
	const tags = [
		{
			key: "time",
			format: "RAW",
			rawBytesAuthored: true,
			bytes: "SUQzAwAAAAAAAA==",
			positionMode: "TIME",
			time: 1.25,
		},
		{
			key: "frame",
			format: "RAW",
			rawBytesAuthored: true,
			bytes: "SUQzBAAAAAAAAA==",
			positionMode: "FRAME",
			frame: 24,
		},
	] as const;
	const parsed = encodingPlanSchema.parse(
		buildPlan({
			...wizard,
			name: "Timed RAW ID3",
			inputFiles: wizard.inputFiles.map((input) => ({
				...input,
				credentialId,
				bucket: "id3-test-input",
				path: "fixture.mp4",
			})),
			output: { ...wizard.output, credentialId, bucket: "id3-test-output" },
			videos: [
				{
					codec: "H264",
					height: 360,
					bitrate: 300_000,
					muxing: {
						kind: "PROGRESSIVE_TS",
						filename: "fixture.ts",
						id3Tags: [...tags],
					},
				},
			],
			audios: [],
			manifests: { hls: false, dash: false },
			timing: "POST_ENCODING",
		}),
	);
	expect(validatePlan(parsed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const ops = compilePlan(parsed).filter(
		({ kind }) => kind === "CREATE_PROGRESSIVE_TS_ID3",
	);
	const { context, transport, audit } = setup();
	for (const operation of ops) {
		bindReferences(operation, context.ids);
		await expect(executeStep(operation, context)).resolves.toMatchObject({
			resourceId: created,
		});
	}
	const requests = transport.mock.calls.map(([url, request]) => {
		expect(request.method).toBe("POST");
		expect(new URL(url).pathname).toBe(
			`/v1/encoding/encodings/${enc}/muxings/progressive-ts/${muxingId}/id3/raw`,
		);
		return JSON.parse(String(request.body));
	});
	expect(requests).toEqual([
		{
			type: "RAW",
			bytes: "SUQzAwAAAAAAAA==",
			positionMode: "TIME",
			time: 1.25,
		},
		{
			type: "RAW",
			bytes: "SUQzBAAAAAAAAA==",
			positionMode: "FRAME",
			frame: 24,
		},
	]);
	for (const { bytes } of tags)
		expect(JSON.stringify(audit.mock.calls)).not.toContain(bytes);
});

it.each([
	"SAMPLE_AES",
	"AES_128",
] as const)("sends Progressive TS %s with only the encrypted file destination", async (method) => {
	const state = DEFAULT_WIZARD_STATE;
	const parsed = encodingPlanSchema.parse(
		buildPlan({
			...state,
			name: "Protected TS file",
			inputFiles: state.inputFiles.map((input) => ({
				...input,
				credentialId,
				bucket: "aes-test-input",
				path: "fixture.mp4",
			})),
			output: {
				...state.output,
				credentialId,
				bucket: "aes-test-output",
				basePath: "delivery",
			},
			videos: [
				{
					codec: "H264",
					height: 360,
					bitrate: 300_000,
					muxing: { kind: "PROGRESSIVE_TS", filename: "delivery.ts" },
				},
			],
			audios: [],
			manifests: { hls: false, dash: false },
			drm: [
				{
					kind: "AES",
					muxingKey: "v360",
					method,
					keyFileUri: "provisioned.key",
					credentialId,
					path: "files",
					acl: "PRIVATE",
				},
			],
			timing: "POST_ENCODING",
		}),
	);
	expect(validatePlan(parsed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(parsed.muxings[0]?.destination).toBeUndefined();
	const ops = compilePlan(parsed);
	const operation = ops.find(({ kind }) => kind === "CREATE_DRM_TYPED");
	if (!operation) throw new Error("Missing Progressive TS AES operation");
	expect(
		ops.filter(({ kind }) => /CREATE_(DEFAULT_)?(HLS|DASH)/u.test(kind)),
	).toEqual([]);
	expect(JSON.stringify([parsed, ops])).not.toContain(drmKey);
	const { audit, context, transport } = setup();
	bindReferences(operation, context.ids);
	const result = await executeStep(operation, context);
	expect(result.resourceId).toBe(created);
	expect(context.resolveCredential).toHaveBeenCalledExactlyOnceWith(
		credentialId,
	);
	expect(transport).toHaveBeenCalledOnce();
	const call = transport.mock.calls[0];
	if (!call) throw new Error("Missing Progressive TS AES request");
	const [url, request] = call;
	expect(new URL(url).pathname).toBe(
		`/v1/encoding/encodings/${enc}/muxings/progressive-ts/${muxingId}/drm/aes`,
	);
	expect(request.method).toBe("POST");
	expect(JSON.parse(String(request.body))).toEqual({
		type: "AES",
		key: drmKey,
		keyFileUri: "provisioned.key",
		method,
		outputs: [
			{
				outputId: output,
				outputPath: "delivery/files",
				acl: [{ permission: "PRIVATE" }],
			},
		],
	});
	expect(JSON.stringify([audit.mock.calls, result])).not.toContain(drmKey);
});

it("rejects an explicit IV before resolving the saved Progressive TS AES key", async () => {
	const parsed = plan(
		{ kind: "PROGRESSIVE_TS", filename: "delivery.ts" },
		false,
		[
			{
				key: "drm",
				kind: "AES",
				muxingKey: "test",
				credentialId,
				method: "AES_128",
				keyFileUri: "delivery.key",
				destination: dest,
			},
		],
	);
	const operation = compilePlan(parsed).find(
		({ kind }) => kind === "CREATE_DRM_TYPED",
	);
	if (!operation) throw new Error("Missing Progressive TS AES operation");
	const { context, transport } = setup();
	bindReferences(operation, context.ids);
	await expect(
		executeStep(
			{ ...operation, payload: { ...operation.payload, iv: "01".repeat(16) } },
			context,
		),
	).rejects.toThrow(/Progressive TS AES.*IV/u);
	expect(context.resolveCredential).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
});

it.each([
	undefined,
	"",
	"https://cdn.example.com/key",
	"../key",
	"key?secret=1",
])("rejects unsafe AES key reference %s in the plan and at persisted dispatch", async (keyFileUri) => {
	const drm = {
		key: "drm",
		kind: "AES",
		muxingKey: "test",
		credentialId,
		method: "AES_128",
		keyFileUri: "provisioned-key.bin",
		destination: dest,
	};
	const parsed = plan({ kind: "FMP4" }, false, [drm]);
	const planResult = encodingPlanSchema.safeParse({
		...parsed,
		drm: [{ ...drm, keyFileUri }],
	});
	expect(planResult.success).toBe(false);
	const { context, transport } = setup();
	const operation = compilePlan(parsed).find((op) => op.step === "drm:drm");
	if (!operation) throw new Error("Missing AES operation");
	bindReferences(operation, context.ids);
	await expect(
		executeStep(
			{ ...operation, payload: { ...operation.payload, keyFileUri } },
			context,
		),
	).rejects.toThrow("relative key filename");
	expect(context.resolveCredential).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
});

it.each([
	"found",
	"empty",
	"conflict",
	"unavailable",
	"partial",
	"unrelated",
] as const)("reconciles a lost Progressive TS ID3 create before any further POST (%s)", async (visibility) => {
	const job = randomUUID();
	const step = "id3:test:cue";
	const operation = compilePlan(
		plan({
			kind: "PROGRESSIVE_TS",
			filename: "movie.ts",
			destination: dest,
			id3Tags: [
				{
					key: "cue",
					format: "PLAIN_TEXT",
					positionMode: "TIME",
					time: 1,
					frameId: "TIT2",
					text: "Private chapter",
				},
			],
		}),
	).find((op) => op.step === step);
	if (!operation) throw new Error("Missing ID3 operation");
	let recovering = false;
	const { context, transport, audit } = setup({
		jobId: job,
		currentStep: () => step,
		adoptWindow: () => recovering,
	});
	bindReferences(operation, context.ids);
	const other = randomUUID();
	transport.mockImplementation(async (url, request) => {
		if (request.method === "POST") {
			expect(JSON.parse(String(request.body)).customData).toMatchObject({
				bitovp: { job, step },
			});
			throw new TypeError("connection dropped after the send");
		}
		const path = new URL(url).pathname;
		if (path.endsWith("/customData")) {
			const owner = visibility === "unrelated" ? other : job;
			return Response.json({
				status: "SUCCESS",
				data: { result: { customData: { bitovp: { job: owner, step } } } },
			});
		}
		const items =
			recovering && ["found", "partial", "unrelated"].includes(visibility)
				? [{ id: created }]
				: recovering && visibility === "conflict"
					? [{ id: created }, { id: other }]
					: [];
		if (recovering && visibility === "unavailable")
			return new Response(null, { status: 503 });
		return Response.json({
			status: "SUCCESS",
			data: {
				result: {
					items,
					totalCount: recovering && visibility === "partial" ? 2 : items.length,
				},
			},
		});
	});

	await expect(executeStep(operation, context)).rejects.toThrow();
	recovering = true;
	if (visibility === "found")
		await expect(executeStep(operation, context)).resolves.toMatchObject({
			resourceId: created,
		});
	else await expect(executeStep(operation, context)).rejects.toThrow();
	expect(
		transport.mock.calls.filter(([, request]) => request.method === "POST"),
	).toHaveLength(1);
	expect(JSON.stringify(audit.mock.calls)).not.toContain("Private chapter");
});

it("preserves a confirmed provider refusal for the ID3 retry journal", async () => {
	const step = "id3:test:cue";
	const operation = compilePlan(
		plan({
			kind: "PROGRESSIVE_TS",
			filename: "movie.ts",
			destination: dest,
			id3Tags: [
				{
					key: "cue",
					format: "RAW",
					positionMode: "TIME",
					time: 1,
					bytes: "SUQzAwAAAAAAAA==",
				},
			],
		}),
	).find((op) => op.step === step);
	if (!operation) throw new Error("Missing ID3 operation");
	const { context, transport } = setup({
		jobId: randomUUID(),
		currentStep: () => step,
		adoptWindow: () => false,
	});
	bindReferences(operation, context.ids);

	let posts = 0;
	transport.mockImplementation(async (_url, request) => {
		if (request.method !== "POST")
			return Response.json({
				status: "SUCCESS",
				data: { result: { items: [], totalCount: 0 } },
			});
		posts++;
		if (posts === 1)
			return Response.json(
				{ status: "ERROR", data: { code: 1032, message: "Slow down" } },
				{ status: 429 },
			);
		return Response.json(
			{ status: "SUCCESS", data: { result: { id: created } } },
			{ status: 201 },
		);
	});
	await expect(executeStep(operation, context)).rejects.toMatchObject({
		status: 429,
	});
	await expect(executeStep(operation, context)).resolves.toMatchObject({
		resourceId: created,
	});
	expect(posts).toBe(2);
});

it.each([
	403, 429,
])("retains ID3 refusal %i when the response stream breaks", async (status) => {
	const { audit, context, transport } = setup(undefined, true);
	transport.mockImplementationOnce(
		async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("{"));
						controller.error(new Error("Body interrupted"));
					},
				}),
				{ status },
			),
	);
	const request = context.sdk.createProgressiveTsId3(enc, muxingId, {
		format: "RAW",
		positionMode: "TIME",
		time: 1,
		bytes: "SUQzAwAAAAAAAA==",
	});
	await expect(request).rejects.toBeInstanceOf(ProviderCreateRefusal);
	await expect(request).rejects.toMatchObject({ status });
	expect(transport).toHaveBeenCalledTimes(1);
	expect(transport.mock.calls[0]?.[1]).toMatchObject({
		method: "POST",
		redirect: "manual",
	});
	expect(audit).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			method: "POST",
			path: `/encoding/encodings/${enc}/muxings/progressive-ts/${muxingId}/id3/raw`,
			statusCode: status,
			error: "Bitmovin request failed",
		}),
	);
});

it("preserves the original verification ID3 POST refusal without relying on read access", async () => {
	const { context, transport } = setup({
		jobId: randomUUID(),
		currentStep: () => "id3:fixture:cue",
		verification: { key: "verify:fixture:id3", requestSha256: "a".repeat(64) },
	});
	transport.mockImplementation(async (_url, request) =>
		Response.json(
			{
				status: "ERROR",
				data: {
					code: 1002,
					message:
						request.method === "POST" ? "Creation denied" : "List denied",
				},
			},
			{ status: 403 },
		),
	);
	const request = context.sdk.createProgressiveTsId3(enc, muxingId, {
		format: "RAW",
		positionMode: "TIME",
		time: 1,
		bytes: "SUQzAwAAAAAAAA==",
	});
	await expect(request).rejects.toBeInstanceOf(ProviderCreateRefusal);
	await expect(request).rejects.toMatchObject({ status: 403 });
	expect(transport.mock.calls.map(([, init]) => init.method)).toEqual(["POST"]);
});

it("serializes the XDCAM PCM codec preset", async () => {
	const settings = {
		name: "XDCAM PCM",
		rate: 48_000,
		channelLayout: "MONO",
		sampleFormat: "S24LE",
		bitrate: 1_152_000,
		presetConfiguration: "XDCAM",
	};
	const source = encodingPlanSchema.parse({
		...sample,
		renditions: [
			{ key: "picture", ingestKey: "video", codec: "H262", rate: 25 },
			{ key: "sound", ingestKey: "audio", codec: "PCM", ...settings },
		],
		muxings: [
			{
				key: "test",
				kind: "MXF",
				filename: "package.mxf",
				streamKey: "picture",
				additionalStreamKeys: ["sound"],
				destination: dest,
			},
		],
		drm: [],
		manifests: [],
		generation: { timing: "POST_ENCODING" },
	});
	const operation = compilePlan(source).find((op) => op.step === "codec:sound");
	if (!operation) throw new Error("Missing XDCAM PCM codec step");
	const { context, transport } = setup();
	await executeStep(operation, context);
	expect(transport).toHaveBeenCalledOnce();
	const [url, request] = transport.mock.calls[0] ?? [];
	expect(new URL(String(url)).pathname).toBe(
		"/v1/encoding/configurations/audio/pcm",
	);
	expect(request?.method).toBe("POST");
	expect(JSON.parse(String(request?.body))).toMatchObject(settings);
});
