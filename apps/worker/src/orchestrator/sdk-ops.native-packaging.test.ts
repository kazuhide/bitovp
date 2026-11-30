import { randomUUID } from "node:crypto";
import {
	compilePlan,
	curlForStep,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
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
