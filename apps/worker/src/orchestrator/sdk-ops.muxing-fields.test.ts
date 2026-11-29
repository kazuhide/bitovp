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
	const operation = ops.find((op) => op.step === step);
	if (!operation) throw new Error(`Missing compiled muxing ${step}`);
	const ids = new Map(ops.map((op, index) => [op.step, `synthetic-${index}`]));
	const calls: unknown[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe(
			`/v1/encoding/encodings/${ids.get(String(operation.refs.encodingId))}/muxings/${endpoint}`,
		);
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
		"manifestType" in fields
			? {
					filename: fields.filename,
					fragmentDuration: fields.fragmentDuration,
					fragmentedMP4MuxingManifestType: fields.manifestType,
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
