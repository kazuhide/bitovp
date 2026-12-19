import {
	compilePlan,
	encodingPlanSchema,
	planHasErrors,
	validatePlan,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { loadPlan } from "../../../../packages/core/src/plan/test-support";
import { auditedOperationCases } from "../../../../scripts/api-coverage-test-cases";
import { executeStep } from "./executor";
import { ProviderCreateRefusal } from "./provider-create-refusal";
import { createBitmovinSdkOps } from "./sdk-ops";

const cases = [
	{
		path: "/encoding/encodings/{encoding_id}/captions/scc",
		item: {
			kind: "SCC_CONVERSION",
			key: "sample",
			inputKey: "main",
			inputPath: "media/captions.scc",
			destination: {
				outputKey: "origin",
				path: "extras/",
				acl: "PRIVATE",
			},
			filename: "captions.vtt",
			webVttSettings: {
				positionMode: "SIMPLE",
				removeFlash: false,
				removeColor: true,
			},
		},
		body: {
			input: {
				inputId: "input-id",
				inputPath: "media/captions.scc",
			},
			outputs: [
				{
					outputId: "output-id",
					outputPath: "extras/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
			fileName: "captions.vtt",
			outputFormat: "WEBVTT",
			webVttSettings: {
				positionMode: "SIMPLE",
				removeFlash: false,
				removeColor: true,
			},
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/sidecars",
		item: {
			kind: "SIDECAR",
			key: "sample",
			inputKey: "main",
			inputPath: "media/captions.vtt",
			errorMode: "CONTINUE_ON_ERROR",
			destination: {
				outputKey: "origin",
				path: "extras/",
				acl: "PRIVATE",
			},
		},
		body: {
			inputId: "input-id",
			inputPath: "media/captions.vtt",
			outputs: [
				{
					outputId: "output-id",
					outputPath: "extras/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
			type: "WEB_VTT",
			errorMode: "CONTINUE_ON_ERROR",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/sidecars/webvtt",
		item: {
			kind: "WEBVTT_SIDECAR",
			key: "sample",
			inputKey: "main",
			inputPath: "media/captions.vtt",
			errorMode: "FAIL_ON_ERROR",
			segmentation: { segmentLength: 4.5 },
			destination: {
				outputKey: "origin",
				path: "extras/",
				acl: "PUBLIC_READ",
			},
		},
		body: {
			inputId: "input-id",
			inputPath: "media/captions.vtt",
			outputs: [
				{
					outputId: "output-id",
					outputPath: "extras/",
					acl: [{ permission: "PUBLIC_READ" }],
				},
			],
			type: "WEB_VTT",
			errorMode: "FAIL_ON_ERROR",
			segmentation: { segmentLength: 4.5 },
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/scte-35-triggers",
		item: {
			kind: "SCTE35_TRIGGER",
			key: "sample",
			base64EncodedMetadata: "AAEC",
		},
		body: {
			base64EncodedMetadata: "AAEC",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/bifs",
		item: {
			kind: "BIF",
			key: "sample",
			renditionKey: "v540",
			destination: {
				outputKey: "origin",
				path: "extras/",
				acl: "PRIVATE",
			},
			distance: 10,
			width: 320,
			height: 180,
			aspectMode: "PAD",
			filename: "preview.bif",
		},
		body: {
			filename: "preview.bif",
			distance: 10,
			width: 320,
			height: 180,
			aspectMode: "PAD",
			outputs: [
				{
					outputId: "output-id",
					outputPath: "extras/",
					acl: [{ permission: "PRIVATE" }],
				},
			],
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/burn-in-subtitles/assa",
		item: {
			kind: "BURN_IN_ASSA",
			key: "sample",
			renditionKey: "v540",
			inputKey: "main",
			inputPath: "media/captions.ass",
			characterEncoding: "UTF_8",
		},
		body: {
			input: {
				inputId: "input-id",
				inputPath: "media/captions.ass",
			},
			characterEncoding: "UTF-8",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/burn-in-subtitles/dvbsub",
		item: {
			kind: "BURN_IN_DVBSUB",
			key: "sample",
			renditionKey: "v540",
			ingestKey: "subtitle",
		},
		body: {
			inputStreamId: "subtitle-track",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/captions/608-708/scc",
		item: {
			kind: "CEA_SCC",
			key: "sample",
			renditionKey: "v540",
			inputKey: "main",
			inputPath: "media/captions.scc",
			smpteTimecodeFlavor: "DROP_FRAME",
		},
		body: {
			input: {
				inputId: "input-id",
				inputPath: "media/captions.scc",
			},
			smpteTimecodeFlavor: "DROP_FRAME",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/captions/608-708/srt",
		item: {
			kind: "CEA_SRT",
			key: "sample",
			renditionKey: "v540",
			inputKey: "main",
			inputPath: "media/captions.srt",
			characterEncoding: "UTF_8",
			ccChannel: "CC3",
		},
		body: {
			input: {
				inputId: "input-id",
				inputPath: "media/captions.srt",
			},
			characterEncoding: "UTF-8",
			ccChannel: "CC3",
		},
	},
	{
		path: "/encoding/encodings/{encoding_id}/streams/{stream_id}/qc/psnr",
		item: {
			kind: "PSNR",
			key: "sample",
			renditionKey: "v540",
		},
		body: null,
	},
];

afterEach(() => vi.unstubAllGlobals());

it.each(
	auditedOperationCases(
		import.meta.url,
		"worker-supplement-create",
		cases,
		({ path }) => [`POST ${path}`],
	),
)("compiles the supplement and sends its exact SDK request to $path", async ({
	path,
	item,
	body,
}) => {
	const base = loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws");
	const plan = encodingPlanSchema.parse({
		...base,
		ingest: [
			...base.ingest,
			{
				key: "subtitle",
				inputKey: "main",
				inputPath: "media/video.ts",
				selectionMode: "SUBTITLE_RELATIVE",
				position: 2,
			},
		],
		supplements: [item],
	});
	const issues = validatePlan(plan);
	if (item.kind === "BURN_IN_DVBSUB") {
		// The create resource API accepts the request. VOD start refuses it.
		expect(issues).toContainEqual(
			expect.objectContaining({
				code: "PLAN_SUPPLEMENT_VOD_UNSUPPORTED",
				level: "error",
			}),
		);
	} else {
		expect(planHasErrors(issues), JSON.stringify(issues)).toBe(false);
	}
	const step = compilePlan(plan).find(
		(step) => step.kind === "CREATE_ENCODING_SUPPLEMENT",
	);
	if (!step) throw new Error("No supplement step");
	const audit = vi.fn(async () => {});
	const send = vi.fn(async () =>
		Response.json({
			status: "SUCCESS",
			data: { result: body ? { id: "supplement-id" } : {} },
		}),
	);
	vi.stubGlobal("fetch", send);
	const stamp =
		"destination" in item
			? { jobId: "supplement-test", currentStep: () => step.step }
			: undefined;
	const result = await executeStep(step, {
		sdk: createBitmovinSdkOps(
			{ apiKey: "test-only", tenantOrgId: "fixture-org", stamp },
			audit,
		),
		ids: new Map([
			["encoding", "encoding-id"],
			["output:origin", "output-id"],
			["input:main", "input-id"],
			["stream:v540", "stream-id"],
			["ingest:subtitle", "subtitle-track"],
		]),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	});
	expect(result.resourceId).toBe(body ? "supplement-id" : undefined);
	expect(send).toHaveBeenCalledOnce();
	const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
	expect(init.method).toBe("POST");
	expect(new URL(url).pathname).toBe(
		`/v1${path.replace("{encoding_id}", "encoding-id").replace("{stream_id}", "stream-id")}`,
	);
	expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe("fixture-org");
	if (body)
		expect(JSON.parse(init.body as string)).toEqual({
			...body,
			...(stamp
				? { customData: { bitovp: { job: stamp.jobId, step: step.step } } }
				: {}),
		});
	else expect(init.body).toBeUndefined();
	expect(audit).toHaveBeenCalledOnce();
});

it.each([
	"unique",
	"absent",
	"duplicate",
	"incomplete",
] as const)("reconciles a lost VOD SCTE-35 trigger by metadata without another POST (%s)", async (scenario) => {
	const match = { id: "installed", base64EncodedMetadata: "AQIDBA==" };
	const items = [
		{ id: "other", base64EncodedMetadata: "AQIDBQ==" },
		...(scenario === "absent" ? [] : [match]),
		...(scenario === "duplicate" ? [{ ...match, id: "another" }] : []),
	];
	const plan = encodingPlanSchema.parse({
		...loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws"),
		supplements: [
			{
				key: "break",
				kind: "SCTE35_TRIGGER",
				base64EncodedMetadata: match.base64EncodedMetadata,
			},
		],
	});
	const step = compilePlan(plan).find(
		({ kind }) => kind === "CREATE_ENCODING_SUPPLEMENT",
	);
	if (!step) throw new Error("Missing VOD trigger");
	const wire = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({
			status: "SUCCESS",
			data: {
				result: {
					items,
					totalCount: items.length + Number(scenario === "incomplete"),
				},
			},
		}),
	);
	wire.mockRejectedValueOnce(new TypeError("lost create response"));
	vi.stubGlobal("fetch", wire);
	const audit = vi.fn(async () => {});
	let recovering = false;
	const context = {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "test-only",
				stamp: {
					jobId: "vod-trigger",
					currentStep: () => step.step,
					adoptWindow: () => recovering,
				},
			},
			audit,
		),
		ids: new Map([["encoding", "owned"]]),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: vi.fn() },
	};
	await expect(executeStep(step, context)).rejects.toThrow();
	expect(wire).toHaveBeenCalledOnce();
	recovering = true;
	const resumed = executeStep(step, context);
	if (scenario === "unique") {
		await expect(resumed).resolves.toEqual({
			resourceId: match.id,
			response: { id: match.id },
			request: { encodingId: "owned" },
		});
	} else {
		await expect(resumed).rejects.toThrow(
			"SCTE-35 trigger outcome could not be recovered",
		);
	}
	const path = "/v1/encoding/encodings/owned/scte-35-triggers";
	expect(
		wire.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname]),
	).toEqual([
		["POST", path],
		["GET", path],
	]);
	expect(JSON.parse(String(wire.mock.calls[0]?.[1].body))).toEqual({
		base64EncodedMetadata: match.base64EncodedMetadata,
	});
	expect(audit).toHaveBeenCalledWith(
		expect.objectContaining({
			method: "POST",
			request: { metadataLength: match.base64EncodedMetadata.length },
		}),
	);
	expect(JSON.stringify(audit.mock.calls)).not.toContain(
		match.base64EncodedMetadata,
	);
});

function captionTransport(ids: [string, string][]) {
	const calls: { path: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return Response.json({ data: { result: { id: "created" } } });
		}),
	);
	return {
		calls,
		context: {
			sdk: createBitmovinSdkOps({ apiKey: "test-only" }, async () => {}),
			ids: new Map(ids),
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
		},
	};
}

it("sends existing GUI caption input selectors through the installed SDK", async () => {
	const base = loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws");
	const plan = encodingPlanSchema.parse({
		...base,
		captionStreams: [
			{
				kind: "CEA608",
				key: "s608",
				inputKey: "main",
				inputPath: "feature.ts",
				channel: "CC3",
			},
			{
				kind: "CEA708",
				key: "s708",
				inputKey: "main",
				inputPath: "feature.ts",
				channel: 17,
			},
			{
				kind: "DVB",
				key: "dvb",
				inputKey: "main",
				inputPath: "feature.ts",
				selectionMode: "SUBTITLE_RELATIVE",
				position: 2,
			},
		],
	});
	const { calls, context } = captionTransport([
		["encoding", "encoding-id"],
		["input:main", "input-id"],
	]);
	for (const op of compilePlan(plan).filter(
		({ kind }) =>
			kind === "CREATE_CEA608_INPUT_STREAM" ||
			kind === "CREATE_CEA708_INPUT_STREAM" ||
			kind === "CREATE_DVB_SUBTITLE_INPUT_STREAM",
	))
		await executeStep(op, context);
	const basePath = "/v1/encoding/encodings/encoding-id/input-streams";
	const input = { inputId: "input-id", inputPath: "feature.ts" };
	expect(calls).toEqual([
		{
			path: `${basePath}/captions/cea608`,
			body: { ...input, channel: "CC3", type: "CAPTION_CEA608" },
		},
		{
			path: `${basePath}/captions/cea708`,
			body: { ...input, channel: 17, type: "CAPTION_CEA708" },
		},
		{
			path: `${basePath}/subtitles/dvb-subtitle`,
			body: {
				...input,
				selectionMode: "SUBTITLE_RELATIVE",
				position: 2,
				type: "DVB_SUBTITLE",
			},
		},
	]);
});

it("sends WebVTT controls and the authored stream language, label and label language", async () => {
	const base = loadPlan("mp4-fixed-bitrate-hls-vtt-on-aws");
	const metadata = {
		language: "x-notes",
		label: "L".repeat(201),
		labelLanguage: "en",
	};
	const webVtt = {
		cueIdentifierPolicy: "OMIT_IDENTIFIERS",
		appendOptionalZeroHour: true,
		ignoreRegion: false,
		styling: { mode: "DROP_STYLING" },
	};
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: base.renditions.map((r) =>
			r.codec === "WEBVTT" ? { ...r, metadata, webVtt } : r,
		),
	});
	const ops = compilePlan(plan);
	const config = ops.find(({ kind }) => kind === "CREATE_CODEC_WEBVTT");
	if (!config) throw new Error("Missing WebVTT config creation");
	const stream = ops.find(
		({ kind, refs }) =>
			kind === "CREATE_STREAM" && refs.codecConfigId === config.step,
	);
	if (!stream || typeof stream.refs.inputStreamId !== "string")
		throw new Error("Missing WebVTT stream creation");
	const { calls, context } = captionTransport([
		["encoding", "encoding-id"],
		[config.step, "codec-id"],
		[stream.refs.inputStreamId, "captions-id"],
	]);
	await executeStep(config, context);
	await executeStep(stream, context);
	expect(calls).toMatchObject([
		{ path: "/v1/encoding/configurations/subtitles/webvtt", body: webVtt },
		{ path: "/v1/encoding/encodings/encoding-id/streams", body: { metadata } },
	]);
});

it("records a known PSNR refusal from the installed SDK without repeating the POST", async () => {
	const response = vi.fn(async () =>
		Response.json(
			{ status: "ERROR", data: { code: 1000, message: "rate limit" } },
			{ status: 429 },
		),
	);
	vi.stubGlobal("fetch", response);
	const sdk = createBitmovinSdkOps({ apiKey: "test-only" }, async () => {});
	await expect(
		sdk.createEncodingSupplement(
			"encoding-id",
			{ kind: "PSNR", key: "quality", renditionKey: "video" },
			{ streamId: "stream-id" },
		),
	).rejects.toMatchObject({ status: 429 });
	expect(response).toHaveBeenCalledOnce();
});

it.each([
	403, 429,
])("retains PSNR refusal %i when the response stream breaks", async (status) => {
	const transport = vi.fn(
		async (_url: string, _init: RequestInit) =>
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
	vi.stubGlobal("fetch", transport);
	const audit = vi.fn(async () => {});
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", withholdProviderDetails: true },
		audit,
	);
	const request = sdk.createEncodingSupplement(
		"encoding-id",
		{ kind: "PSNR", key: "quality", renditionKey: "video" },
		{ streamId: "stream-id" },
	);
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
			path: "/encoding/encodings/encoding-id/streams/stream-id/qc/psnr",
			statusCode: status,
			error: "Bitmovin request failed",
		}),
	);
});

it("keeps a redirected PSNR refusal ambiguous", async () => {
	const denial = Response.json({ status: "ERROR" }, { status: 403 });
	Object.defineProperty(denial, "redirected", { value: true });
	const transport = vi.fn(async () => denial);
	vi.stubGlobal("fetch", transport);
	const sdk = createBitmovinSdkOps({ apiKey: "test-only" }, async () => {});
	await expect(
		sdk.createEncodingSupplement(
			"encoding-id",
			{ kind: "PSNR", key: "quality", renditionKey: "video" },
			{ streamId: "stream-id" },
		),
	).rejects.toMatchObject({ httpStatusCode: 0 });
	expect(transport).toHaveBeenCalledOnce();
});

it("reuses a BIF whose owned create completed before the worker saved its reply", async () => {
	const step = "supplement:bif";
	const job = "fixture-job";
	const resourceId = "recorded-bif";
	const transport = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({
				status: "SUCCESS",
				data: {
					result: {
						items: [{ id: resourceId }],
						totalCount: 1,
					},
				},
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				status: "SUCCESS",
				data: {
					result: {
						customData: { bitovp: { job, step } },
					},
				},
			}),
		);
	vi.stubGlobal("fetch", transport);
	const sdk = createBitmovinSdkOps(
		{
			apiKey: "test-only",
			stamp: {
				jobId: job,
				currentStep: () => step,
				adoptWindow: () => true,
			},
		},
		async () => {},
	);
	await expect(
		sdk.createEncodingSupplement(
			"encoding-id",
			{
				kind: "BIF",
				key: "bif",
				renditionKey: "video",
				filename: "preview.bif",
				width: 240,
				distance: 10,
				destination: { outputKey: "extras", path: "extras/" },
			},
			{
				streamId: "stream-id",
				destination: { outputId: "output-id", outputPath: "extras/" },
			},
		),
	).resolves.toBe(resourceId);
	expect(
		transport.mock.calls.map(([url, init]) => [
			init.method,
			new URL(url).pathname,
		]),
	).toEqual([
		["GET", "/v1/encoding/encodings/encoding-id/streams/stream-id/bifs"],
		[
			"GET",
			"/v1/encoding/encodings/encoding-id/streams/stream-id/bifs/recorded-bif/customData",
		],
	]);
});
