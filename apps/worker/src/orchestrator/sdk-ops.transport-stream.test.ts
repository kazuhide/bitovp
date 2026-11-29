import { randomUUID } from "node:crypto";
import {
	type CompiledOperation,
	compileLiveChannel,
	compilePlan,
	curlForStep,
	encodingPlanSchema,
	liveChannelPlanSchema,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import live from "../../../../packages/core/src/live/__fixtures__/live-hls-ts-muxed.plan.json";
import vod from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

const encodingId = randomUUID();
const videoId = randomUUID();
const audioId = randomUUID();
const outputId = randomUUID();
const createdId = randomUUID();
const destination = { outputKey: "origin", path: "delivery/", acl: "PRIVATE" };
const tsFields = {
	segmentLength: 4,
	minimumSegmentLength: 1.5,
	startOffset: 0,
	segmentNamingTemplate: "scene_{rand_chars:8}_%number%.ts",
	configuration: {
		programNumber: 7,
		pmtPid: 100,
		pcrPid: 256,
		pcrInterval: 40,
		streamPids: { v540: 256, a128: 257 },
	},
};
const broadcastFields = {
	filename: "channel.ts",
	configuration: {
		programNumber: 13,
		pmtPid: 120,
		pcrInterval: 60,
		streamPids: { v540: 300, a128: 301 },
		muxrate: 0,
		variableMuxRate: false,
		patRepetitionRatePerSec: 8,
		pmtRepetitionRatePerSec: 9,
		initialProgramClockReference: 0,
		initialPresentationTimeStamp: 90_000,
		insertProgramClockRefOnPes: false,
		trackAlignPes: { v540: true, a128: false },
	},
};

function vodMuxing(fields: object, kind: "TS" | "BROADCAST_TS") {
	const plan = encodingPlanSchema.parse({
		...vod,
		renditions: vod.renditions.filter(
			({ key }) => key === "v540" || key === "a128",
		),
		muxings: [
			{
				key: "delivery",
				kind,
				streamKey: "v540",
				additionalStreamKeys: ["a128"],
				destination,
				...fields,
			},
		],
		manifests: [],
	});
	return compilePlan(plan).find(({ step }) => step === "muxing:delivery");
}

async function transmit(
	operation: CompiledOperation | undefined,
	slug: "ts" | "broadcast-ts",
	fields: object,
	owned?: boolean,
) {
	if (!operation) throw new Error("Missing transport stream operation");
	const jobId = randomUUID();
	const { refs, step } = operation;
	const audit = vi.fn(async () => {});
	const fetch = vi.fn(async (_url: string, _request: RequestInit) =>
		Response.json(
			{
				status: "SUCCESS",
				data: { result: { id: createdId } },
			},
			{ status: 201 },
		),
	);
	vi.stubGlobal("fetch", fetch);
	const ids = new Map<string, string>();
	for (const [key, id] of [
		[refs.encodingId, encodingId],
		[refs.streamId, videoId],
		[
			Array.isArray(refs.additionalStreamIds)
				? refs.additionalStreamIds[0]
				: undefined,
			audioId,
		],
		[refs.outputId, outputId],
	] as const) {
		if (typeof key !== "string")
			throw new Error("Missing transport stream reference");
		ids.set(key, id);
	}
	const result = await executeStep(operation, {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "fixture",
				tenantOrgId: "tenant-fixture",
				bitmovinAccountId: "fixture",
				stamp: owned ? { jobId, currentStep: () => step } : undefined,
			},
			audit,
		),
		ids,
		resolveCredential: async () => {
			throw new Error("Unexpected credential lookup");
		},
		poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
	});
	expect(result.resourceId).toBe(createdId);
	expect(fetch).toHaveBeenCalledOnce();
	const [url, request] = fetch.mock.calls[0] ?? [];
	expect(url).toBe(
		`https://api.bitmovin.com/v1/encoding/encodings/${encodingId}/muxings/${slug}`,
	);
	expect(request?.method).toBe("POST");
	const body = JSON.parse(String(request?.body));
	expect(body).toMatchObject({
		name: expect.any(String),
		streams: [{ streamId: videoId }, { streamId: audioId }],
		outputs: [
			{
				outputId,
				outputPath: destination.path,
				acl: [{ permission: "PRIVATE" }],
			},
		],
		...fields,
	});
	if (owned) {
		expect(body.customData).toMatchObject({ bitovp: { job: jobId, step } });
	} else {
		const curl = curlForStep({ ...operation, ...result, status: "DONE" });
		if (!curl.ok) throw new Error(curl.code);
		const curlBody = / {2}--data '([\s\S]*)'$/.exec(curl.command)?.[1];
		expect(JSON.parse(curlBody ?? "null")).toEqual(body);
	}
	return body;
}

afterEach(() => vi.unstubAllGlobals());

it.each([
	"VOD",
	"Live",
] as const)("dispatches authored segmented TS fields from %s", async (mode) => {
	const operation =
		mode === "VOD"
			? vodMuxing(tsFields, "TS")
			: compileLiveChannel(
					liveChannelPlanSchema.parse({
						...live,
						muxings: live.muxings.map((muxing) =>
							muxing.key === "v540"
								? { ...muxing, ...tsFields, destination }
								: muxing,
						),
					}),
				).find(({ step }) => step === "muxing:v540");
	const body = await transmit(operation, "ts", {
		minimumSegmentLength: 1.5,
		startOffset: 0,
		segmentNamingTemplate: tsFields.segmentNamingTemplate,
		configuration: {
			programNumber: 7,
			pmt: { pid: 100 },
			pcr: { pid: 256, interval: 40 },
			videoStreams: [{ streamId: videoId, pid: 256 }],
			audioStreams: [{ streamId: audioId, pid: 257 }],
		},
	});
	expect(body).not.toHaveProperty("segmentNaming");
});

it.each([
	false,
	true,
])("dispatches Broadcast TS transport and role-specific PIDs (stamped %s)", async (owned) => {
	await transmit(
		vodMuxing(broadcastFields, "BROADCAST_TS"),
		"broadcast-ts",
		{
			filename: "channel.ts",
			configuration: {
				program: {
					programNumber: 13,
					pidForPMT: 120,
					programClockRefInterval: 60,
					insertProgramClockRefOnPes: false,
				},
				videoStreams: [
					{ streamId: videoId, packetIdentifier: 300, alignPes: true },
				],
				audioStreams: [
					{ streamId: audioId, packetIdentifier: 301, alignPes: false },
				],
				transport: {
					muxrate: 0,
					variableMuxRate: false,
					patRepetitionRatePerSec: 8,
					pmtRepetitionRatePerSec: 9,
					initialProgramClockReference: 0,
					initialPresentationTimeStamp: 90_000,
				},
			},
		},
		owned,
	);
});
