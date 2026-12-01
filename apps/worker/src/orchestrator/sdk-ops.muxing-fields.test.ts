import { readFileSync } from "node:fs";
import {
	type CompiledOperation,
	compileLiveChannel,
	compilePlan,
	encodingPlanSchema,
	liveChannelPlanSchema,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());

function fixture(kind: "live" | "plan", name: string) {
	return JSON.parse(
		readFileSync(
			new URL(
				`../../../../packages/core/src/${kind}/__fixtures__/${name}.plan.json`,
				import.meta.url,
			),
			"utf8",
		),
	);
}

async function captureMuxing(
	ops: CompiledOperation[],
	step: string,
	endpoint: string,
) {
	return capturePost(
		ops,
		step,
		(operation, ids) =>
			`/v1/encoding/encodings/${ids.get(String(operation.refs.encodingId))}/muxings/${endpoint}`,
	);
}

async function capturePost(
	ops: CompiledOperation[],
	step: string,
	path: (
		operation: CompiledOperation,
		ids: ReadonlyMap<string, string>,
	) => string,
) {
	const operation = ops.find((op) => op.step === step);
	if (!operation) throw new Error(`Missing compiled muxing ${step}`);
	const ids = new Map(ops.map((op, index) => [op.step, `synthetic-${index}`]));
	const calls: unknown[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe(path(operation, ids));
		expect(init.method).toBe("POST");
		calls.push(JSON.parse(String(init.body)));
		return Response.json({ data: { result: { id: "muxing-id" } } });
	});
	await executeStep(operation, {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "synthetic-only",
				stamp: {
					jobId: "job-id",
					currentStep: () => step,
					adoptWindow: () => false,
				},
			},
			async () => {},
		),
		ids,
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	});
	expect(calls).toHaveLength(1);
	return { body: calls[0], ids };
}

const cases = [
	{
		kind: "FMP4",
		endpoint: "fmp4",
		streamKey: "v360",
		name: "Video FMP4 Muxing 360p",
		fields: {
			segmentLength: 4,
			segmentNaming: "v_%number%.m4s",
			initSegmentName: "v-init.mp4",
		},
	},
	{
		kind: "CMAF",
		endpoint: "cmaf",
		streamKey: "v360",
		name: "Video CMAF Muxing 360p",
		fields: {
			segmentLength: 4,
			segmentNamingTemplate: "v_{rand_chars:8}_%number%.m4s",
			initSegmentNameTemplate: "v-{rand_chars:8}.mp4",
			framesPerCmafChunk: 6,
		},
	},
	{
		kind: "TS",
		endpoint: "ts",
		streamKey: "v360",
		name: "Video TS Muxing 360p",
		fields: { segmentLength: 4, segmentNaming: "v_%number%.ts" },
	},
	{
		kind: "MP4",
		endpoint: "mp4",
		streamKey: "v360",
		name: "Video MP4 Muxing 360p",
		fields: {
			filename: "video.mp4",
			fragmentDuration: 4000,
			minimumFragmentDuration: 1.25,
			manifestType: "HLS_BYTE_RANGES",
		},
	},
	{
		kind: "WEBM",
		endpoint: "webm",
		streamKey: "v360",
		name: "Video WebM Muxing 360p",
		fields: {
			segmentLength: 4,
			segmentNaming: "v_%number%.chk",
			initSegmentName: "v-init.hdr",
		},
	},
	{
		kind: "PROGRESSIVE_TS",
		endpoint: "progressive-ts",
		streamKey: "v360",
		name: "Video Progressive TS Muxing 360p",
		fields: { filename: "video.ts", segmentLength: 4, startOffset: 2 },
	},
	{
		kind: "PROGRESSIVE_MOV",
		endpoint: "progressive-mov",
		streamKey: "v360",
		name: "Video Progressive MOV Muxing 360p",
		fields: { filename: "video.mov" },
	},
	{
		kind: "PROGRESSIVE_WEBM",
		endpoint: "progressive-webm",
		streamKey: "v360",
		name: "Video Progressive WebM Muxing 360p",
		fields: { filename: "video.webm" },
	},
	{
		kind: "PROGRESSIVE_WAV",
		endpoint: "progressive-wav",
		streamKey: "a128",
		name: "Audio WAV Muxing 1536kbps",
		fields: { filename: "audio.wav" },
	},
	{
		kind: "TEXT",
		endpoint: "text",
		streamKey: "vtt",
		name: undefined,
		fields: { filename: "captions.vtt" },
	},
	{
		kind: "CHUNKED_TEXT",
		endpoint: "chunked-text",
		streamKey: "vtt",
		name: undefined,
		fields: { segmentLength: 9, segmentNaming: "v_%number%.vtt" },
	},
] as const;

const conditionModeCases = [
	["CREATE_MUXING_CHUNKED_TEXT", "chunked-text", "vtt", { segmentLength: 4 }],
	["CREATE_MUXING_CMAF", "cmaf", "v360", { segmentLength: 4 }],
	["CREATE_MUXING_FMP4", "fmp4", "v360", { segmentLength: 4 }],
	["CREATE_MUXING_MP3", "mp3", "a128", { filename: "file.mp3" }],
	["CREATE_MUXING_PACKED_AUDIO", "packed-audio", "a128", { segmentLength: 4 }],
	[
		"CREATE_MUXING_PROGRESSIVE_WAV",
		"progressive-wav",
		"a128",
		{ filename: "file.wav" },
	],
	[
		"CREATE_MUXING_SEGMENTED_RAW",
		"segmented-raw",
		"a128",
		{ segmentLength: 4 },
	],
	["CREATE_MUXING_TEXT", "text", "vtt", { filename: "file.vtt" }],
	["CREATE_MUXING_WEBM", "webm", "v360", { segmentLength: 4 }],
] as const;

it.each(
	conditionModeCases,
)("posts the optional stream condition mode for %s", async (kind, endpoint, streamKey, fields) => {
	const ops = compilePlan(
		encodingPlanSchema.parse(fixture("plan", "fixed-bitrate-hls-vtt-on-aws")),
	);
	const step = "muxing:conditionally-delivered";
	for (const streamConditionsMode of [
		"DROP_MUXING",
		"DROP_STREAM",
		undefined,
	] as const) {
		const operation = {
			step,
			kind,
			payload: {
				...fields,
				outputPath: "conditional/",
				...(streamConditionsMode ? { streamConditionsMode } : {}),
			},
			refs: {
				encodingId: "encoding",
				streamId: `stream:${streamKey}`,
				outputId: "output:origin",
			},
		} satisfies CompiledOperation;
		const { body, ids } = await captureMuxing(
			[...ops, operation],
			step,
			endpoint,
		);
		expect(body).toMatchObject({
			...fields,
			streams: [{ streamId: ids.get(`stream:${streamKey}`) }],
			outputs: [
				{ outputId: ids.get("output:origin"), outputPath: "conditional/" },
			],
		});
		if (streamConditionsMode === undefined) {
			expect(body).not.toHaveProperty("streamConditionsMode");
		} else {
			expect(body).toHaveProperty("streamConditionsMode", streamConditionsMode);
		}
	}
});

it.each(
	cases,
)("serializes $endpoint muxing controls and generated fields", async ({
	kind,
	endpoint,
	streamKey,
	fields,
	name,
}) => {
	const base = encodingPlanSchema.parse(
		fixture("plan", "fixed-bitrate-hls-vtt-on-aws"),
	);
	const rendition = base.renditions.find((r) => r.key === streamKey);
	if (!rendition) throw new Error(`Missing rendition ${streamKey}`);
	const normalizedRendition =
		kind === "WEBM" || kind === "PROGRESSIVE_WEBM"
			? {
					key: streamKey,
					ingestKey: "video",
					codec: "VP9",
					height: 360,
					bitrate: 300000,
				}
			: kind === "PROGRESSIVE_WAV"
				? {
						key: streamKey,
						ingestKey: "audio",
						codec: "PCM",
						name: "PCM audio",
						rate: 48000,
						channelLayout: "STEREO",
						sampleFormat: "S16LE",
						bitrate: 1536000,
					}
				: rendition;
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: [normalizedRendition],
		muxings: [
			{
				key: "main",
				kind,
				streamKey,
				...fields,
				destination: {
					outputKey: "origin",
					path: "chosen/path",
					acl: "PUBLIC_READ",
				},
			},
		],
		manifests: [],
	});
	const { body, ids } = await captureMuxing(
		compilePlan(plan),
		"muxing:main",
		endpoint,
	);
	const expectedFields =
		kind === "MP4"
			? {
					filename: "video.mp4",
					fragmentDuration: 4000,
					minimumFragmentDuration: 1.25,
					fragmentedMP4MuxingManifestType: "HLS_BYTE_RANGES",
				}
			: fields;
	expect(body).toMatchObject({
		...expectedFields,
		...(name === undefined ? {} : { name }),
		streams: [{ streamId: ids.get(`stream:${streamKey}`) }],
		outputs: [
			{
				outputId: ids.get("output:origin"),
				outputPath: "chosen/path",
				acl: [{ permission: "PUBLIC_READ" }],
			},
		],
		customData: { bitovp: { job: "job-id", step: "muxing:main" } },
	});
	if (kind === "PROGRESSIVE_WEBM") {
		expect(body).not.toHaveProperty("manifestType");
		expect(body).not.toHaveProperty("segmentLength");
	}
});

it("posts an on-demand Progressive WebM with its native fields and no separate segment names", async () => {
	const base = encodingPlanSchema.parse(fixture("plan", "vp9-webm-fixed-dash"));
	const muxing = base.muxings.find((row) => row.kind === "WEBM");
	if (muxing?.kind !== "WEBM") throw new Error("Missing WebM muxing");
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: base.renditions.filter((row) => row.key === muxing.streamKey),
		muxings: [
			{
				key: muxing.key,
				kind: "PROGRESSIVE_WEBM",
				streamKey: muxing.streamKey,
				destination: { outputKey: "origin", path: "published/video" },
				filename: "dash.webm",
				manifestType: "DASH_ON_DEMAND",
				segmentLength: 3.5,
			},
		],
		manifests: [
			{
				key: "dash",
				kind: "DASH",
				profile: "ON_DEMAND",
				destination: { outputKey: "origin", path: "published/manifests" },
				detailed: {
					additionalRepresentations: [
						{ type: "PROGRESSIVE_WEBM", muxingKey: muxing.key },
					],
				},
			},
		],
	});
	const operations = compilePlan(plan);
	const { body } = await captureMuxing(
		operations,
		`muxing:${muxing.key}`,
		"progressive-webm",
	);
	expect(body).toMatchObject({
		filename: "dash.webm",
		manifestType: "DASH_ON_DEMAND",
		segmentLength: 3.5,
	});
	expect(body).not.toHaveProperty("segmentNaming");
	expect(body).not.toHaveProperty("initSegmentName");

	const representation = operations.find(
		(op) => op.kind === "CREATE_DASH_REPRESENTATION_PROGRESSIVE_WEBM",
	);
	if (!representation)
		throw new Error("Missing manual Progressive WebM representation");
	const posted = await capturePost(
		operations,
		representation.step,
		(_operation, ids) =>
			`/v1/encoding/manifests/dash/${ids.get("manifest:dash")}/periods/${ids.get("manifest:dash:period")}/adaptationsets/${ids.get("manifest:dash:additional-aset:0")}/representations/progressive-webm`,
	);
	expect(posted.body).toMatchObject({
		filePath: "../video/dash.webm",
		encodingId: posted.ids.get("encoding"),
		muxingId: posted.ids.get(`muxing:${muxing.key}`),
	});
});

it("posts segmented WebM templates in place of the legacy literal names", async () => {
	const base = encodingPlanSchema.parse(fixture("plan", "vp9-webm-fixed-dash"));
	const muxing = base.muxings.find((row) => row.kind === "WEBM");
	if (muxing?.kind !== "WEBM") throw new Error("Missing WebM muxing");
	const fields = {
		initSegmentNameTemplate: "init_{rand_chars:8}.hdr",
		segmentNamingTemplate: "video_%number%_{segment_rand_chars:6}.chk",
	};
	const plan = encodingPlanSchema.parse({
		...base,
		muxings: [{ ...muxing, ...fields }],
		manifests: [],
	});
	const { body } = await captureMuxing(
		compilePlan(plan),
		`muxing:${muxing.key}`,
		"webm",
	);
	expect(body).toMatchObject(fields);
	expect(body).not.toHaveProperty("initSegmentName");
	expect(body).not.toHaveProperty("segmentNaming");
});

it("derives the FMP4 emsg flag from the Live SCTE-35 setting", async () => {
	const plan = liveChannelPlanSchema.parse({
		...fixture("live", "live-rtmp-simple"),
		adMarkers: { scte35: true },
	});
	const { body } = await captureMuxing(
		compileLiveChannel(plan),
		"muxing:v1080",
		"fmp4",
	);
	expect(body).toMatchObject({ signalScte35AsEmsg: true });
});

it("preserves the MP4 Dolby Vision sample entry", async () => {
	const plan = encodingPlanSchema.parse(
		fixture("plan", "dolby-dv-3ladder-profile5-dash-ondemand"),
	);
	const muxing = plan.muxings.find(
		(row) => row.kind === "MP4" && row.dolbyVisionConfiguration,
	);
	if (muxing?.kind !== "MP4") throw new Error("Missing Dolby Vision MP4");
	const { body } = await captureMuxing(
		compilePlan(plan),
		`muxing:${muxing.key}`,
		"mp4",
	);
	expect(body).toMatchObject({
		dolbyVisionConfiguration: muxing.dolbyVisionConfiguration,
	});
});

it.each([
	"VOD",
	"Live",
] as const)("serializes %s fMP4 compatibility fields and omits the fixed init name", async (mode) => {
	const fields = {
		initSegmentNameTemplate: "init_{rand_chars:8}.mp4",
		minimumSegmentLength: 1.125,
		ptsAlignMode: "ALIGN_ZERO_NEGATIVE_CTO",
		writeDurationPerSample: false,
	} as const;
	const base =
		mode === "VOD"
			? encodingPlanSchema.parse(
					fixture("plan", "fixed-bitrate-hls-vtt-on-aws"),
				)
			: liveChannelPlanSchema.parse(fixture("live", "live-rtmp-simple"));
	const first = base.muxings.find((row) => row.kind === "FMP4");
	if (!first) throw new Error("Missing fMP4 fixture muxing");
	const changed = {
		...base,
		muxings: base.muxings.map((row) =>
			row.key === first.key ? { ...row, ...fields } : row,
		),
	};
	const ops =
		mode === "VOD"
			? compilePlan(encodingPlanSchema.parse(changed))
			: compileLiveChannel(liveChannelPlanSchema.parse(changed));
	const { body } = await captureMuxing(ops, `muxing:${first.key}`, "fmp4");
	expect(body).toMatchObject(fields);
	expect(body).not.toHaveProperty("initSegmentName");
});

it.each([
	["MP4", "mp4", "test.mp4"],
	["TS", "ts", undefined],
	["PROGRESSIVE_TS", "progressive-ts", "test.ts"],
	["PROGRESSIVE_MOV", "progressive-mov", "test.mov"],
	["PROGRESSIVE_WEBM", "progressive-webm", "test.webm"],
	["BROADCAST_TS", "broadcast-ts", "test.ts"],
	["MXF", "mxf", "test.mxf"],
] as const)("sends the conditional track policy for %s", async (kind, endpoint, filename) => {
	const base = encodingPlanSchema.parse(
		fixture("plan", "fixed-bitrate-hls-vtt-on-aws"),
	);
	const video = base.renditions.find((r) => r.key === "v360");
	const audio = base.renditions.find((r) => r.key === "a128");
	if (!video || !audio) throw new Error("Missing input tracks");
	const renditions = [
		kind === "PROGRESSIVE_WEBM"
			? {
					key: video.key,
					ingestKey: video.ingestKey,
					codec: "VP9",
					height: 360,
					bitrate: 300_000,
				}
			: kind === "MXF"
				? {
						key: video.key,
						ingestKey: video.ingestKey,
						codec: "H262",
						rate: 25,
					}
				: video,
		{
			...(kind === "MXF"
				? {
						key: audio.key,
						ingestKey: audio.ingestKey,
						codec: "PCM",
						name: "XDCAM PCM",
						bitrate: 1_152_000,
						rate: 48_000,
					}
				: kind === "PROGRESSIVE_WEBM"
					? { ...audio, codec: "OPUS" }
					: audio),
			conditions: {
				attribute: "AUDIOSTREAMCOUNT",
				operator: "GREATER_THAN",
				value: "0",
			},
		},
	];
	const plan = encodingPlanSchema.parse({
		...base,
		renditions,
		muxings: [
			{
				key: "delivery",
				kind,
				streamKey: video.key,
				additionalStreamKeys: [audio.key],
				streamConditionsMode: "DROP_STREAM",
				...(filename ? { filename } : {}),
				destination: { outputKey: "origin", path: "delivery/", acl: "PRIVATE" },
			},
		],
		manifests: [],
	});
	const { body, ids } = await captureMuxing(
		compilePlan(plan),
		"muxing:delivery",
		endpoint,
	);
	expect(body).toMatchObject({
		...(filename && { filename }),
		streamConditionsMode: "DROP_STREAM",
		streams: [
			{ streamId: ids.get(`stream:${video.key}`) },
			{ streamId: ids.get(`stream:${audio.key}`) },
		],
		outputs: [
			{
				outputId: ids.get("output:origin"),
				outputPath: "delivery/",
				acl: [{ permission: "PRIVATE" }],
			},
		],
	});
});
