import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const channelFindUnique = vi.fn();
const feederFindMany = vi.fn();
const attemptFindMany = vi.fn();
const outputCredentials = vi.fn();
const sourceTables = {
	credential: { findMany: outputCredentials },
	feederSession: { findMany: feederFindMany },
	feederPushAttempt: { findMany: attemptFindMany },
};
const runFindFirst = vi.fn();
const vmafCreate = vi.fn();
const vmafUpdate = vi.fn();
const vmafRead = vi.fn();
const queueAdd = vi.fn();
const listObjects = vi.fn();
const locks = vi.fn();
const txChannelRead = vi.fn();
const txRunRead = vi.fn();
const browserForCredentialId = vi.fn(async (..._args: unknown[]) => ({
	listObjects,
	headObject: vi.fn(),
	getObject: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@/lib/server/storage", () => ({
	browserForCredentialId: (...args: unknown[]) =>
		browserForCredentialId(...args),
}));

let qcVmafEnabled = true;

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		prisma: {
			$transaction: async (fn: (tx: unknown) => unknown) =>
				fn({
					$queryRaw: locks,
					...sourceTables,
					liveChannel: { findUnique: txChannelRead },
					liveChannelRun: { findFirst: txRunRead },
					vmafJob: { create: vmafCreate },
				}),
			// : the flag gate reads through the same context. The
			// harness default is ON so every pre-existing case keeps testing
			// what it was written for; the off-case pin flips it.
			appSetting: {
				findUnique: async () => ({ value: { qcVmaf: qcVmafEnabled } }),
			},
			liveChannel: { findUnique: channelFindUnique },
			liveChannelRun: { findFirst: runFindFirst },
			...sourceTables,
			vmafJob: { create: vmafCreate, findUnique: vmafRead, update: vmafUpdate },
		},
	}),
}));

vi.mock("@/lib/server/queue", () => ({
	getVmafQueue: () => ({ add: queueAdd }),
}));

import { liveChannelPlanSchema } from "@bitovp/core";
import { liveVmafPushProof } from "@bitovp/db";
import { POST } from "./route";

const CHANNEL_ID = "00000000-0000-4000-8000-0000000000bb";
const VMAF_JOB_ID = "00000000-0000-4000-8000-0000000000aa";
const ORG = "00000000-0000-4000-8000-0000000000cc";
const RUN = {
	id: "00000000-0000-4000-8000-0000000000dd",
	organizationId: ORG,
	liveChannelId: CHANNEL_ID,
	seq: 1,
	status: "RUNNING",
	bitmovinEncodingId: "encoding-current",
	encoderIp: "203.0.113.7",
	streamKey: "capturekey",
	outputPrefix: "",
	createdAt: new Date("2026-09-01T00:00:00Z"),
};
const FEEDER = {
	id: "00000000-0000-4000-8000-0000000000ee",
	liveChannelId: CHANNEL_ID,
	organizationId: ORG,
	liveChannelRunId: RUN.id,
	status: "PUSHING",
	protocol: "RTMP",
	target: { url: "rtmp://203.0.113.7/live", streamKey: "capturekey" },
	playbackMode: "LOOP",
	publisherGeneration: 1,
	ownerGeneration: 1,
	publisherClaimedAt: new Date("2026-09-01T00:01:00Z"),
	publisherReleasedAt: null,
	committedAt: null,
	commitAt: null,
	startedAt: new Date("2026-09-01T00:01:02Z"),
	stoppedAt: null,
	processGoneAt: null,
	pid: 135,
	ownerId: "owner",
	ownerLeaseAt: new Date(),
	sourceCredentialId: "00000000-0000-4000-8000-000000000001",
	sourceBucket: "private-bucket",
	sourceKey: "private-source.mp4",
	sourceEtag: '"quoted-source-etag"',
	sourceVersionId: "private-version",
	sourceGeneration: null,
	sourceSize: 5000000000n,
	sourceSha256: "a".repeat(64),
	loopProfile: {
		version: 1,
		mode: "normalized",
		fps: 30,
		frames: 300,
		loopSeconds: 10,
		audioEndSec: 10,
		sourceSha256: "a".repeat(64),
		normalizer: {
			version: 2,
			encoder: "h264_nvenc",
			loopSha256: "c".repeat(64),
		},
		recordedAt: "2026-09-01T00:00:59.000Z",
	},
};
const ATTEMPT = {
	id: "00000000-0000-4000-8000-0000000000ff",
	organizationId: ORG,
	liveChannelRunId: RUN.id,
	feederSessionId: FEEDER.id,
	ownerGeneration: 1,
	publisherGeneration: 1,
	attemptNo: 1,
	pid: 135,
	startedAt: new Date("2026-09-01T00:01:00Z"),
	processSpawnedAt: new Date("2026-09-01T00:01:01Z"),
	evidenceNotBefore: new Date("2026-09-01T00:01:01Z"),
	sourceSha256: FEEDER.sourceSha256,
	codecDecision: {
		mode: "copy",
		reasons: [],
		normalise: null,
		liveVmafPushV1: liveVmafPushProof(
			FEEDER,
			RUN.bitmovinEncodingId,
			{
				size: Number(FEEDER.sourceSize),
				etag: FEEDER.sourceEtag,
				versionId: FEEDER.sourceVersionId,
			},
			FEEDER.sourceSha256,
			FEEDER.loopProfile.normalizer.loopSha256,
		),
	},
	endedAt: null,
	providerStatus: "CONNECTED",
	providerSampleAt: new Date("2026-09-01T00:01:04Z"),
	providerAcceptedAt: new Date("2026-09-01T00:01:05Z"),
};
const PLAN = {
	planVersion: 1,
	name: "capture",
	bitmovin: { cloudRegion: "AWS_AP_NORTHEAST_1", encoderVersion: "STABLE" },
	liveInput: { key: "main", kind: "RTMP" },
	outputs: [
		{
			key: "out",
			kind: "S3",
			credentialId: "3e6ffbdd-3e6f-4bdd-8e6f-fbdd3e6f4bdd",
			bucket: "bucket",
		},
	],
	ingest: [{ key: "video", inputPath: "live", position: 0 }],
	renditions: [
		{
			key: "v720",
			codec: "H264",
			ingestKey: "video",
			height: 720,
			bitrate: 3000000,
		},
	],
	muxings: [
		{
			key: "v720",
			kind: "TS",
			streamKey: "v720",
			segmentLength: 6,
			segmentNaming: "segment_%number%.ts",
			destination: { outputKey: "out", path: "live/video/720p" },
		},
	],
	liveManifests: [
		{
			key: "hls",
			kind: "HLS",
			manifestName: "stream.m3u8",
			destination: { outputKey: "out", path: "live" },
		},
	],
	start: { streamKey: "capturekey" },
};

const OUTPUT = {
	id: PLAN.outputs[0]?.credentialId,
	organizationId: ORG,
	provider: "AWS_S3",
	config: { region: "us-east-1" },
	updatedAt: new Date("2026-08-01T00:00:00Z"),
};
const GENERIC = {
	...OUTPUT,
	provider: "GENERIC_S3",
	config: { host: "origin-a.invalid" },
};
function genericOutput() {
	channelFindUnique.mockResolvedValue({
		id: CHANNEL_ID,
		organizationId: ORG,
		status: "RUNNING",
		bitmovinEncodingId: RUN.bitmovinEncodingId,
		plan: { ...PLAN, outputs: [{ ...PLAN.outputs[0], kind: "GENERIC_S3" }] },
	});
	outputCredentials.mockResolvedValue([GENERIC]);
}
function postCapture(body: unknown = {}) {
	return POST(
		new Request(`http://test/api/live-channels/${CHANNEL_ID}/capture-vmaf`, {
			method: "POST",
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id: CHANNEL_ID }) },
	);
}

beforeEach(() => {
	const validated = liveChannelPlanSchema.safeParse(PLAN);
	expect(validated.error?.issues).toBeUndefined();
	qcVmafEnabled = true;
	vi.clearAllMocks();
	outputCredentials.mockReset().mockResolvedValue([OUTPUT]);
	feederFindMany.mockReset();
	attemptFindMany.mockReset();
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	channelFindUnique.mockResolvedValue({
		id: CHANNEL_ID,
		organizationId: ORG,
		status: "RUNNING",
		bitmovinEncodingId: RUN.bitmovinEncodingId,
		plan: PLAN,
	});
	// The RUNNING channel's current run — the capture pins it (review-284 m4).
	runFindFirst.mockResolvedValue(RUN);
	listObjects.mockImplementation(async ({ prefix }) => ({
		prefixes: [],
		objects: ["segment_1.ts", "seg-{rand_chars:8}-1.ts"].map((name) => ({
			key: `${prefix}${name}`,
			size: 188,
			lastModified: new Date(Date.now() - 1000).toISOString(),
		})),
	}));
	txChannelRead.mockImplementation(
		() => channelFindUnique.mock.results.at(-1)?.value,
	);
	txRunRead.mockImplementation(() => runFindFirst.mock.results.at(-1)?.value);
	locks.mockResolvedValue([{ id: CHANNEL_ID }]);
	feederFindMany.mockResolvedValue([{ ...FEEDER, ownerLeaseAt: new Date() }]);
	attemptFindMany.mockResolvedValue([ATTEMPT]);
	vmafCreate.mockResolvedValue({ id: VMAF_JOB_ID });
	queueAdd.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("POST /api/live-channels/[id]/capture-vmaf", () => {
	it.each([
		["{rand_chars:8}", "Ab12Cd34"],
		["{segment_rand_chars}", "9".repeat(32)],
	])("enqueues a numbered %s template after finding actual expanded segment objects", async (token, random) => {
		const plan = liveChannelPlanSchema.parse(PLAN);
		const muxing = plan.muxings[0];
		if (!muxing || muxing.kind === "MP4") throw new Error("missing muxing");
		muxing.segmentNamingTemplate = `part_${token}_%number%.mp4`;
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan,
		});
		listObjects.mockImplementation(async ({ prefix }) => ({
			prefixes: [],
			objects: [
				{
					key: `${prefix}part_${random}_17.mp4`,
					size: 188,
					lastModified: new Date(Date.now() - 1000).toISOString(),
				},
			],
		}));
		expect((await postCapture()).status).toBe(201);
		expect(vmafCreate).toHaveBeenCalledTimes(1);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it.each([
		0, 1,
	])("rejects random-only naming on video target %i before reading storage or creating a capture job", async (index) => {
		const plan = liveChannelPlanSchema.parse(PLAN);
		const first = plan.renditions[0],
			firstMuxing = plan.muxings[0];
		if (first?.codec !== "H264" || !firstMuxing)
			throw new Error("Missing fixtures");
		plan.renditions.push({ ...first, key: "v360", height: 360 });
		plan.muxings.push({
			...firstMuxing,
			key: "v360",
			streamKey: "v360",
			destination: { outputKey: "out", path: "live/video/360p" },
		});
		const target = plan.muxings[index];
		if (!target || target.kind === "MP4")
			throw new Error("Missing capture target");
		target.segmentNamingTemplate = "seg_{segment_rand_chars:8}.mp4";
		// The parsed schema's literal default must not mask the effective template.
		expect(target.segmentNaming).toContain("%number%");
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan,
		});
		const response = await postCapture();
		expect(response.status).toBe(409);
		const body = await response.json();
		expect(body.error).toMatch(/%number%.*order/i);
		expect(body.details).toMatchObject({
			code: "LIVE_VMAF_SEGMENT_NUMBER_REQUIRED",
			rendition: index === 0 ? "v720" : "v360",
		});
		expect(feederFindMany).not.toHaveBeenCalled();
		expect(runFindFirst).not.toHaveBeenCalled();
		expect(listObjects).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it.each([
		1, 2,
	])("only enqueues when the MSL muxing has one readable mirror (%i)", async (count) => {
		outputCredentials.mockResolvedValue([GENERIC]);
		const mirrored = liveChannelPlanSchema.parse(PLAN);
		const credentialId = PLAN.outputs[0]?.credentialId;
		if (!credentialId) throw new Error("fixture credential missing");
		mirrored.outputs = [
			{
				key: "out",
				name: "MSL primary",
				kind: "AKAMAI_MSL",
				credentialId,
				streamFormat: "HLS",
				mslVersion: "MSL4",
			},
		];
		mirrored.deliveryMirrors = [];
		for (let i = 0; i < count; i++) {
			mirrored.outputs.push({
				key: `storage-${i}`,
				name: `Storage mirror ${i}`,
				kind: "GENERIC_S3",
				credentialId,
				bucket: `bucket-${i}`,
			});
			mirrored.deliveryMirrors.push({ outputKey: `storage-${i}` });
		}
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan: mirrored,
		});
		const response = await postCapture();
		expect(response.status).toBe(count === 1 ? 201 : 409);
		if (count === 1) {
			expect(listObjects).toHaveBeenCalledWith(
				expect.objectContaining({
					bucket: "bucket-0",
					prefix: "live/video/720p/",
				}),
			);
			expect(vmafCreate).toHaveBeenCalledTimes(1);
			expect(queueAdd).toHaveBeenCalledTimes(1);
		} else {
			expect(listObjects).not.toHaveBeenCalled();
			expect(vmafCreate).not.toHaveBeenCalled();
			expect(queueAdd).not.toHaveBeenCalled();
		}
	});
	it.each([
		"LiveChannel",
		"LiveChannelRun",
		"FeederSession",
		"FeederPushAttempt",
	])("refuses a capture without waiting on a concurrent %s writer", async (busyTable) => {
		// Terminal reconciliation owns run → channel; Start/revive owns
		// channel → run. Model either writer already owning its first row.
		locks.mockImplementation(async (sql: TemplateStringsArray) => {
			const query = sql.join("?");
			if (query.includes(`FROM "${busyTable}"`)) {
				if (!query.includes("SKIP LOCKED")) {
					throw new Error("blocking lock conflicts with lifecycle writer");
				}
				return [];
			}
			return [{ id: CHANNEL_ID }];
		});
		const response = await postCapture();
		expect(response.status).toBe(409);
		expect((await response.json()).details.code).toBe(
			"LIVE_VMAF_READINESS_UNOBSERVABLE",
		);
		expect(txChannelRead).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		0, 1, 2, 3,
	])("refuses when lock query %i returns no exact row", async (index) => {
		locks.mockImplementation(async () =>
			locks.mock.calls.length === index + 1 ? [] : [{ id: CHANNEL_ID }],
		);
		expect((await postCapture()).status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("refuses readiness that expires while waiting for the transaction lock", async () => {
		const started = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(started);
		locks.mockImplementation(async () => {
			clock.mockReturnValue(started + 15_000);
			return [{ id: CHANNEL_ID }];
		});
		try {
			expect((await postCapture()).status).toBe(409);
			expect(vmafCreate).not.toHaveBeenCalled();
			expect(queueAdd).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});
	it.each([
		{ id: "new-run" },
		{ status: "STOPPED" },
		{ bitmovinEncodingId: "new-encoding" },
		{ outputPrefix: "foreign" },
		{ createdAt: new Date("2026-09-08") },
	])("refuses a run change after storage reads: %j", async (change) => {
		txRunRead.mockResolvedValue({ ...RUN, ...change });
		expect((await postCapture()).status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("refuses a changed plan under the channel lock", async () => {
		txChannelRead.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan: { ...PLAN, name: "edited" },
		});
		expect((await postCapture()).status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it("locks channel then run, after storage and before job creation", async () => {
		expect((await postCapture()).status).toBe(201);
		expect(String(locks.mock.calls[0]?.[0])).toContain('FROM "LiveChannel"');
		expect(String(locks.mock.calls[1]?.[0])).toContain('FROM "LiveChannelRun"');
		expect(listObjects.mock.invocationCallOrder[0]).toBeLessThan(
			locks.mock.invocationCallOrder[0] ?? 0,
		);
		expect(String(locks.mock.calls[2]?.[0])).toContain('FROM "FeederSession"');
		expect(String(locks.mock.calls[3]?.[0])).toContain(
			'FROM "FeederPushAttempt"',
		);
		expect(locks.mock.invocationCallOrder[3]).toBeLessThan(
			vmafCreate.mock.invocationCallOrder[0] ?? 0,
		);
	});
	it("refuses a mismatched current encoding before storage reads", async () => {
		runFindFirst.mockResolvedValueOnce({
			...RUN,
			bitmovinEncodingId: "prior-encoding",
		});
		expect((await postCapture()).status).toBe(409);
		expect(listObjects).not.toHaveBeenCalled();
	});
	it("storage failures are actionable and never expose upstream messages", async () => {
		listObjects.mockRejectedValue(new Error("secret URL"));
		const response = await postCapture();
		expect(response.status).toBe(409);
		const result = await response.json();
		expect(result.details.code).toBe("LIVE_VMAF_READINESS_UNOBSERVABLE");
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it.each([
		["before confirmation", 9_000, 0, 409],
		["crosses the confirmed start", 2_001, 0, 409],
		["fully after confirmation", 2_000, 0, 201],
		["already outside the requested window", 10_001, 0, 409],
		["ages out under the admission locks", 9_999, 2, 409],
		["still at the window boundary under the admission locks", 9_999, 1, 201],
		["ambiguous second-resolution admission time", 500, 0, 409],
		["exact admission millisecond", 0, 0, 409],
	] as const)("uses the worker's frozen push window for readiness (%s)", async (_name, age, delay, status) => {
		const started = Math.floor(Date.now() / 1000) * 1000 + 500;
		const clock = vi.spyOn(Date, "now").mockReturnValue(started);
		const providerAcceptedAt = new Date(
			started - (age >= 9_999 ? 40_000 : 8_000),
		);
		attemptFindMany.mockResolvedValue([{ ...ATTEMPT, providerAcceptedAt }]);
		listObjects.mockImplementation(async ({ prefix }) => ({
			prefixes: [],
			objects: [
				{
					key: `${prefix}segment_1.ts`,
					size: 188,
					lastModified: new Date(started - age).toISOString(),
				},
			],
		}));
		locks.mockImplementation(async () => {
			clock.mockReturnValue(started + delay);
			return [{ id: CHANNEL_ID }];
		});
		try {
			const response = await postCapture({ windowSeconds: 10 });
			expect(response.status).toBe(status);
			if (status === 409) {
				expect(vmafCreate).not.toHaveBeenCalled();
				expect(queueAdd).not.toHaveBeenCalled();
				if (!delay)
					expect((await response.json()).details.code).toBe(
						"LIVE_VMAF_FIRST_SEGMENT_PENDING",
					);
			} else {
				expect(vmafCreate.mock.calls[0]?.[0].data.createdAt).toEqual(
					new Date(started + delay),
				);
				expect(queueAdd).toHaveBeenCalledOnce();
			}
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		["empty middle segment", -12_000, 0, 0, 409],
		["ambiguous last second", -500, 188, 499, 201],
		["same second becomes eligible", -500, 188, 500, 409],
		["future object becomes eligible", 200, 188, 201, 409],
		["empty new tail after a gap", -500, 0, 500, 409],
	] as const)("revalidates the contiguous run at exact admission (%s)", async (_name, offset, size, delay, status) => {
		const checked = Math.floor(Date.now() / 1000) * 1000 + 500;
		const clock = vi.spyOn(Date, "now").mockReturnValue(checked);
		const plan = liveChannelPlanSchema.parse({
			...PLAN,
			muxings: PLAN.muxings.map((m) => ({
				...m,
				kind: "FMP4",
				segmentNaming: "segment_%number%.m4s",
				initSegmentName: "init.mp4",
			})),
		});
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan,
		});
		attemptFindMany.mockResolvedValue([
			{ ...ATTEMPT, providerAcceptedAt: new Date(checked - 30_000) },
		]);
		listObjects.mockImplementation(async ({ prefix }) => {
			const media = (name: string, ms: number, bytes = 188) => ({
				key: `${prefix}${name}`,
				lastModified: new Date(checked + ms).toISOString(),
				size: bytes,
			});
			return {
				prefixes: [],
				objects: [
					media("segment_1.m4s", -21_000),
					media("init.mp4", -16_000),
					media(
						_name === "empty new tail after a gap"
							? "segment_6.m4s"
							: "segment_2.m4s",
						offset,
						size,
					),
					media("segment_3.m4s", -9_000),
					media("segment_4.m4s", -3_000),
				],
			};
		});
		locks.mockImplementation(async () => {
			clock.mockReturnValue(checked + delay);
			return [{ id: CHANNEL_ID }];
		});
		try {
			const res = await postCapture({ windowSeconds: 60 });
			expect(res.status).toBe(status);
			expect(listObjects).toHaveBeenCalledTimes(1);
			expect(vmafCreate).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
			expect(queueAdd).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
		} finally {
			clock.mockRestore();
		}
	});
	it("does not queue capture when current-run readiness has never been observed", async () => {
		runFindFirst.mockResolvedValueOnce({ ...RUN, originObservation: null });
		listObjects.mockResolvedValue({ prefixes: [], objects: [] });
		expect((await postCapture()).status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("does not treat one historically published rendition as readiness for every target", async () => {
		runFindFirst.mockResolvedValueOnce({
			...RUN,
			originObservation: {
				publish: "PUBLISHED",
				lastFetchAtMs: 1,
				playlists: { "old/v720.m3u8": { segmentCount: 1 } },
			},
		});
		listObjects.mockResolvedValue({ prefixes: [], objects: [] });
		expect((await postCapture()).status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("pins a Live capture to its run even with a retired video preset", async () => {
		const plan = liveChannelPlanSchema.parse(PLAN);
		const video = plan.renditions[0];
		if (video?.codec !== "H264") throw new Error("Missing H.264 fixture");
		video.presetConfiguration = "LIVE_LOWER_LATENCY";
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan,
		});
		expect((await postCapture()).status).toBe(201);
		expect(vmafCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					params: expect.objectContaining({ liveChannelRunId: RUN.id }),
				}),
			}),
		);
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it("creates a LIVE VmafJob and enqueues it (default window)", async () => {
		const res = await postCapture();
		expect(res.status).toBe(201);
		const body = await res.json();
		expect(body).toMatchObject({
			id: VMAF_JOB_ID,
			mode: "LIVE",
			status: "PENDING",
			windowSeconds: 120,
		});
		// Created with mode LIVE + params carrying the channel + window.
		expect(vmafCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					mode: "LIVE",
					handoffKind: "LIVE_VMAF",
					status: "PENDING",
					// review-284 m4: the run on air is PINNED so a re-air between
					// queue and processing cannot swap the subtree under the job.
					params: {
						liveChannelId: CHANNEL_ID,
						windowSeconds: 120,
						liveChannelRunId: RUN.id,
						liveSource: expect.objectContaining({
							version: 1,
							feederSessionId: FEEDER.id,
							feederPushAttemptId: ATTEMPT.id,
							sourceSha256: FEEDER.sourceSha256,
							loopSha256: FEEDER.loopProfile.normalizer.loopSha256,
							proofSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
						}),
					},
				}),
			}),
		);
		// Enqueued with jobId = vmafJobId.
		expect(queueAdd).toHaveBeenCalledWith(
			"vmaf",
			{ vmafJobId: VMAF_JOB_ID },
			expect.objectContaining({ jobId: VMAF_JOB_ID }),
		);
	});

	it("refuses a non-S3 capture target at REQUEST time — the worker's late throw, moved to the click (ledger #137(d))", async () => {
		channelFindUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			plan: {
				planVersion: 1,
				name: "msl",
				bitmovin: { cloudRegion: "AUTO", encoderVersion: "STABLE" },
				liveInput: { key: "main", kind: "RTMP" },
				outputs: [
					{
						key: "origin",
						kind: "AKAMAI_MSL",
						credentialId: "3e6ffbdd-3e6f-4bdd-8e6f-fbdd3e6f4bdd",
						name: "MSL",
						streamFormat: "HLS",
					},
				],
				ingest: [{ key: "video", inputPath: "live", position: 0 }],
				renditions: [
					{
						key: "v720",
						codec: "H264",
						ingestKey: "video",
						height: 720,
						bitrate: 3000000,
					},
				],
				muxings: [
					{
						key: "v720",
						kind: "TS",
						streamKey: "v720",
						segmentLength: 6,
						segmentNaming: "seg-{rand_chars:8}-%number%.ts",
						destination: { outputKey: "origin", path: "live-msl/video/720p" },
					},
				],
				liveManifests: [
					{
						key: "hls",
						kind: "HLS",
						manifestName: "stream.m3u8",
						name: "HLS",
						destination: { outputKey: "origin", path: "live-msl" },
					},
				],
				start: { streamKey: "capturekey" },
			},
		});
		const res = await postCapture();
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(
			/AKAMAI_MSL.*INGEST target with no readable origin/,
		);
		expect(body).toMatchObject({
			details: {
				code: "LIVE_VMAF_OUTPUT_UNREADABLE",
				output: "origin",
				rendition: "v720",
			},
		});
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("ACCEPTS an Akamai Object Storage target — GENERIC_S3 is the S3 family (C10), ledger #190", async () => {
		outputCredentials.mockResolvedValue([GENERIC]);
		channelFindUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			organizationId: ORG,
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			status: "RUNNING",
			plan: {
				planVersion: 1,
				name: "aos",
				bitmovin: { cloudRegion: "AUTO", encoderVersion: "STABLE" },
				liveInput: { key: "main", kind: "RTMP" },
				outputs: [
					{
						key: "origin",
						kind: "GENERIC_S3",
						credentialId: "3e6ffbdd-3e6f-4bdd-8e6f-fbdd3e6f4bdd",
						name: "AOS",
						bucket: "aos-bucket",
					},
				],
				ingest: [{ key: "video", inputPath: "live", position: 0 }],
				renditions: [
					{
						key: "v720",
						codec: "H264",
						ingestKey: "video",
						height: 720,
						bitrate: 3000000,
					},
				],
				muxings: [
					{
						key: "v720",
						kind: "TS",
						streamKey: "v720",
						segmentLength: 6,
						segmentNaming: "seg-{rand_chars:8}-%number%.ts",
						destination: { outputKey: "origin", path: "live-msl/video/720p" },
					},
				],
				liveManifests: [
					{
						key: "hls",
						kind: "HLS",
						manifestName: "stream.m3u8",
						name: "HLS",
						destination: { outputKey: "origin", path: "live-msl" },
					},
				],
				start: { streamKey: "capturekey" },
			},
		});
		// The whole point of AKR-E57-009: this used to 409 before the job was
		// ever queued, so a RUNNING AOS channel could not be measured at all.
		const res = await postCapture();
		expect(res.status).toBe(201);
		expect(vmafCreate).toHaveBeenCalled();
	});

	it("refuses when a LATER rendition lands on an unreadable output — the worker scores every target, not just the first (review of #190)", async () => {
		channelFindUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			plan: {
				planVersion: 1,
				name: "mixed",
				bitmovin: { cloudRegion: "AUTO", encoderVersion: "STABLE" },
				liveInput: { key: "main", kind: "RTMP" },
				outputs: [
					{
						key: "origin",
						kind: "GENERIC_S3",
						credentialId: "3e6ffbdd-3e6f-4bdd-8e6f-fbdd3e6f4bdd",
						name: "AOS",
						bucket: "aos-bucket",
					},
					{
						key: "mslx",
						kind: "AKAMAI_MSL",
						credentialId: "3e6ffbdd-3e6f-4bdd-8e6f-fbdd3e6f4bdd",
						name: "MSL",
						streamFormat: "HLS",
					},
				],
				ingest: [{ key: "video", inputPath: "live", position: 0 }],
				renditions: [
					{
						key: "v720",
						codec: "H264",
						ingestKey: "video",
						height: 720,
						bitrate: 3000000,
					},
					{
						key: "v1080",
						codec: "H264",
						ingestKey: "video",
						height: 1080,
						bitrate: 5000000,
					},
				],
				muxings: [
					{
						key: "v720",
						kind: "TS",
						streamKey: "v720",
						segmentLength: 6,
						segmentNaming: "seg-{rand_chars:8}-%number%.ts",
						destination: { outputKey: "origin", path: "live-msl/video/720p" },
					},
					{
						key: "v1080",
						kind: "TS",
						streamKey: "v1080",
						segmentLength: 6,
						segmentNaming: "seg-{rand_chars:8}-%number%.ts",
						destination: { outputKey: "mslx", path: "live-msl/video/1080p" },
					},
				],
				liveManifests: [
					{
						key: "hls",
						kind: "HLS",
						manifestName: "stream.m3u8",
						name: "HLS",
						destination: { outputKey: "origin", path: "live-msl" },
					},
				],
				start: { streamKey: "capturekey" },
			},
		});
		// targets[0] is the readable AOS rendition; targets[1] lands on MSL.
		// Inspecting only the first returned 201 here and threw in the worker
		// after the operator walked away.
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect((await res.json()).error).toMatch(/v1080.*INGEST target/);
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("a legacy channel with NO run rows cannot establish current-run readiness", async () => {
		runFindFirst.mockResolvedValueOnce(null);
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("honours a custom window", async () => {
		await postCapture({ windowSeconds: 60 });
		expect(vmafCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					params: {
						liveChannelId: CHANNEL_ID,
						windowSeconds: 60,
						liveChannelRunId: RUN.id,
						liveSource: expect.objectContaining({
							version: 1,
							feederSessionId: FEEDER.id,
							feederPushAttemptId: ATTEMPT.id,
							sourceSha256: FEEDER.sourceSha256,
							loopSha256: FEEDER.loopProfile.normalizer.loopSha256,
							proofSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
						}),
					},
				}),
			}),
		);
	});

	it("404s on an unknown channel", async () => {
		channelFindUnique.mockResolvedValueOnce(null);
		expect((await postCapture()).status).toBe(404);
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("409s when the channel is not RUNNING", async () => {
		channelFindUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "STOPPED",
		});
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "LIVE_VMAF_NOT_RUNNING", status: "STOPPED" },
		});
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	/**
	 * FIRST PUBLISH . The billed run of 2026-08-29 clicked
	 * Capture ~20 s after RUNNING; the route said 201 and the job died with
	 * "4 of 4 rendition(s) not scored … live capture found no segments". The
	 * encoder's own first publish was 36 765 ms in. RUNNING + a feeder was
	 * everything this route asked, and neither answers "is it on air".
	 */
	it("409s while the origin observer says this run is still AWAITING its first segment", async () => {
		listObjects.mockResolvedValue({ prefixes: [], objects: [] });
		runFindFirst.mockResolvedValueOnce({
			...RUN,
			originObservation: {
				lastFetchAtMs: 1,
				playlists: {},
				publish: "AWAITING",
			},
		});
		const res = await postCapture();
		expect(res.status).toBe(409);
		// The reason and the thing to wait for, both named — the panel renders
		// this sentence verbatim under the button that was just clicked.
		const body = await res.json();
		expect(body.error).toMatch(/Not every capture target.*wait briefly/s);
		expect(body.details.code).toBe("LIVE_VMAF_FIRST_SEGMENT_PENDING");
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		// The WIRING, not only the rule: this fake ignores `select`, so without
		// this line a route that forgot to load the column would keep every arm
		// above green and read `undefined` against a real database.
		expect(runFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				select: expect.objectContaining({
					bitmovinEncodingId: true,
					createdAt: true,
					outputPrefix: true,
				}),
			}),
		);
	});

	it("accepts once the observer has recorded a publish for the run", async () => {
		runFindFirst.mockResolvedValueOnce({
			...RUN,
			originObservation: {
				publish: "PUBLISHED",
				playlists: { "live/v1080.m3u8": { segmentCount: 4 } },
			},
		});
		expect((await postCapture()).status).toBe(201);
		expect(vmafCreate).toHaveBeenCalled();
	});

	it("accepts current storage evidence even when the HLS observer is absent or unavailable", async () => {
		// Four worlds reach here and none of them is "not published": a run
		// the sweep has not visited yet (RUNNING for less than one 10 s tick),
		// an empty record, an origin the observer cannot read at all (it is
		// HLS-only and driver-readable-only, so a DASH-only channel would
		// otherwise become permanently unmeasurable), and a row written before
		// the field existed. Failing closed here would trade one honest late
		// ERROR for a lockout.
		for (const originObservation of [
			null,
			{},
			{
				lastFetchAtMs: 1,
				unavailableReason: "no HLS media playlists in the plan",
			},
			{ playlists: { "live/v1080.m3u8": { segmentCount: 9 } } },
		]) {
			vmafCreate.mockClear();
			runFindFirst.mockResolvedValueOnce({
				...RUN,
				originObservation,
			});
			expect((await postCapture()).status).toBe(201);
			expect(vmafCreate).toHaveBeenCalledTimes(1);
		}
	});

	it.each([
		undefined,
		new Date("bad"),
		RUN.createdAt,
		new Date(RUN.createdAt.getTime() + 1),
	])("refuses an output without a pre-broadcast credential or origin pin (%s)", async (updatedAt) => {
		genericOutput();
		outputCredentials.mockResolvedValue([{ ...GENERIC, updatedAt }]);
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect((await res.json()).details.code).toBe(
			"LIVE_VMAF_READINESS_UNOBSERVABLE",
		);
		expect(browserForCredentialId).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("rejects a credential of the wrong provider before the storage read", async () => {
		genericOutput();
		outputCredentials.mockResolvedValue([OUTPUT]);
		expect((await postCapture()).status).toBe(409);
		expect(browserForCredentialId).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it("binds the endpoint at readiness, rejects a same-id switch in the transaction and never returns a hostname", async () => {
		genericOutput();
		outputCredentials
			.mockResolvedValueOnce([GENERIC])
			.mockResolvedValueOnce([
				{ ...GENERIC, config: { host: "origin-b.invalid" } },
			]);
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect(await res.text()).not.toMatch(/origin-[ab]\.invalid/);
		expect(browserForCredentialId).toHaveBeenCalledWith(
			expect.anything(),
			GENERIC.id,
			expect.any(Function),
			expect.objectContaining({
				expectedCredential: expect.objectContaining({
					provider: GENERIC.provider,
					updatedAt: GENERIC.updatedAt,
				}),
			}),
		);
		const stopIf = browserForCredentialId.mock.calls[0]?.[2];
		if (typeof stopIf !== "function") throw Error("expected storage preflight");
		expect(stopIf(GENERIC.config)).toBe(false);
		expect(stopIf({ host: "origin-b.invalid" })).toBe(true);
		expect(stopIf({ ...GENERIC.config, accessStyle: "VIRTUAL_HOSTED" })).toBe(
			true,
		);
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		"unchanged",
		"at run creation",
		"before readiness",
		"after readiness",
	])("does not assume a Generic S3 endpoint pin identifies the account (%s)", async (when) => {
		genericOutput();
		const destination = createHash("sha256")
			.update(
				JSON.stringify([
					GENERIC.provider,
					GENERIC.id,
					"https://origin-a.invalid",
					true,
					"bucket",
				]),
			)
			.digest("hex");
		runFindFirst.mockResolvedValue({
			...RUN,
			originObservation: { outputDestinations: { out: destination } },
		});
		// A secret-only edit can select another account with the same bucket,
		// endpoint and credential id. The selected columns expose only its date.
		if (when === "after readiness")
			outputCredentials.mockResolvedValueOnce([GENERIC]);
		if (when !== "unchanged")
			outputCredentials.mockResolvedValue([
				{
					...GENERIC,
					updatedAt:
						when === "at run creation"
							? RUN.createdAt
							: new Date(RUN.createdAt.getTime() + 1),
				},
			]);
		const res = await postCapture();
		if (when === "unchanged") {
			expect(res.status).toBe(201);
			expect(queueAdd).toHaveBeenCalledOnce();
			return;
		}
		expect(res.status).toBe(409);
		expect(browserForCredentialId).toHaveBeenCalledTimes(
			when === "after readiness" ? 1 : 0,
		);
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("honors a pinned OCI namespace across key rotation and unrelated observer ticks", async () => {
		genericOutput();
		const oci = {
			...GENERIC,
			provider: "OCI_OBJECT_STORAGE",
			config: { namespace: "tenantone", region: "ap-osaka-1" },
		};
		const destination = createHash("sha256")
			.update(
				JSON.stringify([
					oci.provider,
					oci.id,
					"https://tenantone.compat.objectstorage.ap-osaka-1.oraclecloud.com",
					true,
					"bucket",
				]),
			)
			.digest("hex");
		const originObservation = { outputDestinations: { out: destination } };
		runFindFirst.mockResolvedValue({ ...RUN, originObservation });
		txRunRead.mockResolvedValue({
			...RUN,
			originObservation: { ...originObservation, lastFetchAtMs: 1 },
		});
		outputCredentials.mockResolvedValue([
			{ ...oci, updatedAt: new Date(RUN.createdAt.getTime() + 1000) },
		]);
		expect((await postCapture()).status).toBe(201);
		expect(runFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				select: expect.objectContaining({ originObservation: true }),
			}),
		);
		expect(outputCredentials).toHaveBeenCalledWith({
			where: { organizationId: ORG, id: { in: [oci.id] } },
			select: {
				id: true,
				organizationId: true,
				provider: true,
				config: true,
				updatedAt: true,
			},
		});
		expect(JSON.stringify(vmafCreate.mock.calls)).not.toContain(
			"tenantone.compat.objectstorage.ap-osaka-1.oraclecloud.com",
		);
	});
	it("refuses a changed or invalid origin witness even if credential dates look old", async () => {
		genericOutput();
		runFindFirst.mockResolvedValue({
			...RUN,
			originObservation: { outputDestinations: { out: "f".repeat(64) } },
		});
		expect((await postCapture()).status).toBe(409);
		expect(browserForCredentialId).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it.each([
		{ encoderIp: null },
		{ encoderIp: "203.0.113.19" },
		{ streamKey: "alternate" },
	])("refuses the connected attempt if this run has different ingest coordinates %j", async (change) => {
		runFindFirst.mockResolvedValue({ ...RUN, ...change });
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect(listObjects).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(await res.text()).not.toMatch(/203\.0\.113|capturekey|alternate/);
	});
	const srtInput = { kind: "SRT", key: "main", mode: "LISTENER", port: 2088 };
	const srtTarget = { host: RUN.encoderIp, port: 2088 };
	const primary = { applicationName: "primary", streamKey: "primary-key" };
	const redundantInput = {
		kind: "REDUNDANT_RTMP",
		key: "main",
		ingestPoints: [primary],
	};
	const primaryTarget = {
		url: "rtmp://203.0.113.7/primary",
		streamKey: "primary-key",
	};
	const contribution = {
		...FEEDER.target,
		url: "rtmp://203.0.113.7/contribution",
	};
	it.each([
		[PLAN.liveInput, FEEDER.target, 409, ["contribution"]],
		[PLAN.liveInput, contribution, 201, ["contribution"]],
		[PLAN.liveInput, contribution, 201, ["contribution", "contribution"]],
		[PLAN.liveInput, FEEDER.target, 409, ["live", "contribution"]],
		[
			PLAN.liveInput,
			{ ...FEEDER.target, url: "rtmp://203.0.113.18/live" },
			409,
		],
		[PLAN.liveInput, { ...FEEDER.target, streamKey: "alternate" }, 409],
		[
			PLAN.liveInput,
			{ ...FEEDER.target, url: "rtmp://203.0.113.7/live/" },
			201,
		],
		[srtInput, srtTarget, 201],
		[srtInput, { ...srtTarget, host: "203.0.113.18" }, 409],
		[srtInput, { ...srtTarget, port: 2089 }, 409],
		[{ ...srtInput, credentialId: FEEDER.sourceCredentialId }, srtTarget, 409],
		[redundantInput, primaryTarget, 201],
		[
			{
				...redundantInput,
				ingestPoints: [
					primary,
					{ applicationName: "backup", streamKey: "backup-key" },
				],
			},
			primaryTarget,
			409,
		],
		[
			{
				kind: "REDUNDANT_RTMP",
				key: "main",
				staticIngestPoints: [{ name: "static" }],
			},
			{ url: "rtmps://live-input.bitmovin.com/live", streamKey: "primary-key" },
			409,
		],
	] as const)("requires the actual verified push to target this unambiguous input %#", async (liveInput, target, status, paths?: readonly string[]) => {
		const video = paths?.map((inputPath, i) => ({
			key: `input-${i}`,
			inputPath,
			position: 0,
		}));
		const plan = {
			...PLAN,
			liveInput,
			...(video
				? {
						// Do not choose an unrelated ingest by position. The compiler
						// resolves the application by each rendition's ingestKey.
						ingest: [...PLAN.ingest, ...video],
						renditions: video.map(({ key }, i) => ({
							...PLAN.renditions[0],
							key: `v${i}`,
							ingestKey: key,
							bitrate: 3000000 + i,
						})),
						muxings: video.map((_, i) => ({
							...PLAN.muxings[0],
							key: `v${i}`,
							streamKey: `v${i}`,
							destination: { outputKey: "out", path: `live/video/${i}` },
						})),
					}
				: {}),
		};
		expect(liveChannelPlanSchema.safeParse(plan).error?.issues).toBeUndefined();
		channelFindUnique.mockResolvedValue({
			id: CHANNEL_ID,
			organizationId: ORG,
			status: "RUNNING",
			bitmovinEncodingId: RUN.bitmovinEncodingId,
			plan,
		});
		const feeder = {
			...FEEDER,
			protocol: "host" in target ? "SRT_CALLER" : "RTMP",
			target,
			ownerLeaseAt: new Date(),
		};
		feederFindMany.mockResolvedValue([feeder]);
		// The attempt really did send to the chosen listener. A run-wide
		// heartbeat cannot establish that any other listener was the input.
		attemptFindMany.mockResolvedValue([
			{
				...ATTEMPT,
				codecDecision: {
					...ATTEMPT.codecDecision,
					liveVmafPushV1: liveVmafPushProof(
						feeder,
						RUN.bitmovinEncodingId,
						{
							size: Number(feeder.sourceSize),
							etag: feeder.sourceEtag,
							versionId: feeder.sourceVersionId,
						},
						feeder.sourceSha256,
						feeder.loopProfile.normalizer.loopSha256,
					),
				},
			},
		]);
		const res = await postCapture();
		expect(res.status).toBe(status);
		expect(await res.text()).not.toMatch(
			/203\.0\.113|capturekey|alternate|primary-key|liveVmafPushV1/,
		);
		if (status === 409) {
			expect(listObjects).not.toHaveBeenCalled();
			expect(vmafCreate).not.toHaveBeenCalled();
		}
	});
	it("requires actual acquisition evidence even for an otherwise valid loop profile", async () => {
		attemptFindMany.mockResolvedValue([
			{ ...ATTEMPT, codecDecision: { mode: "copy", normalise: null } },
		]);
		expect((await postCapture()).status).toBe(409);
		expect(listObjects).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it("binds exactly one current-run publisher and never returns private coordinates", async () => {
		const res = await postCapture();
		expect(res.status).toBe(201);
		expect(browserForCredentialId.mock.calls[0]?.[3]).toMatchObject({
			requireCredentialEndpoint: true,
		});
		expect(feederFindMany).toHaveBeenCalledTimes(2);
		expect(attemptFindMany).toHaveBeenCalledTimes(2);
		expect(runFindFirst.mock.calls[0]?.[0]).toMatchObject({
			select: { encoderIp: true, streamKey: true },
		});
		for (const [query] of feederFindMany.mock.calls)
			expect(query).toMatchObject({
				where: { organizationId: ORG, liveChannelId: CHANNEL_ID },
				select: { target: true },
				take: 2,
			});
		for (const [query] of attemptFindMany.mock.calls)
			expect(query).toMatchObject({
				where: {
					organizationId: ORG,
					OR: expect.arrayContaining([
						{ liveChannelRunId: RUN.id },
						{ feederSessionId: FEEDER.id },
					]),
				},
				take: 2,
			});
		expect(await res.text()).not.toMatch(
			/private-|sourceSha256|liveSource|feeder(S|P)|loopSha256/,
		);
		expect(JSON.stringify(vmafCreate.mock.calls[0])).not.toMatch(
			/private-|quoted-source-etag|capturekey|203\.0\.113|liveVmafPushV1/,
		);
	});
	it.each([
		{ status: "STOPPED" },
		{ status: "DOWNLOADING" },
		{ playbackMode: "ONCE" },
		{ liveChannelRunId: null },
		{ liveChannelRunId: "foreign" },
		{ organizationId: "foreign" },
		{ sourceSize: null },
		{ sourceSize: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
		{ sourceSha256: null },
		{ sourceEtag: null, sourceVersionId: null },
		{ ownerLeaseAt: new Date(Date.now() - 91000) },
		{ publisherReleasedAt: new Date() },
		{ loopProfile: { ...FEEDER.loopProfile, sourceSha256: "b".repeat(64) } },
		{ loopProfile: { ...FEEDER.loopProfile, normalizer: { version: 1 } } },
		{ loopProfile: { ...FEEDER.loopProfile, loopSeconds: 11 } },
	])("refuses missing, expired or ambiguous publisher evidence %# before storage", async (change) => {
		feederFindMany.mockResolvedValueOnce([{ ...FEEDER, ...change }]);
		const res = await postCapture();
		expect(res.status).toBe(409);
		expect(await res.text()).not.toMatch(/private-|capturekey/);
		expect(listObjects).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		{ id: "foreign", liveChannelRunId: "foreign" },
		{ organizationId: "foreign" },
		{ feederSessionId: "foreign" },
		{ ownerGeneration: 2 },
		{ publisherGeneration: 2 },
		{ attemptNo: 2 },
		{ processSpawnedAt: null },
		{ evidenceNotBefore: null },
		{ pid: 136 },
		{ endedAt: new Date() },
		{ providerAcceptedAt: null },
		{ providerStatus: "UNKNOWN" },
		{ providerSampleAt: null },
		{ sourceSha256: "b".repeat(64) },
		{ codecDecision: { mode: "transcode", normalise: null } },
		{ codecDecision: { mode: "copy", normalise: { height: 720 } } },
	])("refuses invalid attempt evidence %# before storage", async (change) => {
		attemptFindMany.mockResolvedValueOnce([{ ...ATTEMPT, ...change }]);
		expect((await postCapture()).status).toBe(409);
		expect(listObjects).not.toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
	});
	it.each([
		"other session",
		"other attempt",
		"takeover",
		"source version",
		"source hash",
		"profile",
		"confirmation",
		"claim",
	])("rejects %s during storage read even when the run is unchanged", async (change) => {
		const prospect = { ...FEEDER };
		const nextAttempt = { ...ATTEMPT };
		const feeders = [prospect];
		const attempts = [nextAttempt];
		if (change === "other session")
			feeders.push({ ...FEEDER, id: "another-session" });
		if (change === "other attempt")
			attempts.push({ ...ATTEMPT, id: "another-attempt" });
		if (change === "takeover")
			prospect.ownerGeneration = nextAttempt.ownerGeneration = 2;
		if (change === "source version") prospect.sourceVersionId = "new-version";
		if (change === "source hash") {
			prospect.sourceSha256 = nextAttempt.sourceSha256 = "f".repeat(64);
			prospect.loopProfile = {
				...prospect.loopProfile,
				sourceSha256: prospect.sourceSha256,
			};
		}
		if (change === "profile")
			prospect.loopProfile = {
				...prospect.loopProfile,
				normalizer: {
					...prospect.loopProfile.normalizer,
					loopSha256: "d".repeat(64),
				},
			};
		if (change === "confirmation")
			nextAttempt.providerAcceptedAt = new Date("2026-09-01T00:02:00Z");
		if (change === "claim")
			prospect.publisherGeneration = nextAttempt.publisherGeneration = 2;
		feederFindMany
			.mockResolvedValueOnce([FEEDER])
			.mockResolvedValueOnce(feeders);
		attemptFindMany
			.mockResolvedValueOnce([ATTEMPT])
			.mockResolvedValueOnce(attempts);
		expect((await postCapture()).status).toBe(409);
		expect(listObjects).toHaveBeenCalled();
		expect(vmafCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("rechecks the readiness deadline after the final source read", async () => {
		const started = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(started);
		attemptFindMany
			.mockResolvedValueOnce([ATTEMPT])
			.mockImplementationOnce(async () => {
				clock.mockReturnValue(started + 15001);
				return [ATTEMPT];
			});
		try {
			expect((await postCapture()).status).toBe(409);
			expect(vmafCreate).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});
	it("409s when the channel has no attached feeder (not pseudo-live)", async () => {
		feederFindMany.mockResolvedValueOnce([]);
		const res = await postCapture();
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.error).toMatch(/pseudo-live feeder/);
		expect(body.details.code).toBe("LIVE_VMAF_FEEDER_REQUIRED");
		expect(vmafCreate).not.toHaveBeenCalled();
	});

	it("rejects an out-of-range window", async () => {
		expect((await postCapture({ windowSeconds: 5 })).status).toBe(400);
		expect((await postCapture({ windowSeconds: 9999 })).status).toBe(400);
	});

	it.each([
		"PENDING",
		"RUNNING",
		"FINISHED",
		"ERROR",
		"unreadable",
	])("preserves %s and the accepted id when only the Redis acknowledgement is lost", async (state) => {
		queueAdd.mockRejectedValueOnce(new Error("redis down"));
		if (state === "unreadable")
			vmafRead.mockRejectedValueOnce(new Error("database down"));
		else vmafRead.mockResolvedValueOnce({ status: state });
		const response = await postCapture();
		const uncertain = state === "PENDING" || state === "unreadable";
		expect(response.status).toBe(uncertain ? 202 : 200);
		expect(await response.json()).toMatchObject({
			id: VMAF_JOB_ID,
			mode: "LIVE",
			windowSeconds: 120,
			status: uncertain ? "PENDING" : state,
			...(uncertain && { code: "QUEUE_ACK_UNCONFIRMED" }),
		});
		expect(vmafRead).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: VMAF_JOB_ID }),
			}),
		);
		expect(vmafUpdate).not.toHaveBeenCalled();
		expect(vmafCreate).toHaveBeenCalledOnce();
		expect(queueAdd).toHaveBeenCalledOnce();
	});
});

it("CPU-only refuses Live capture without a measurement", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const res = await postCapture();
	expect(res.status).toBe(409);
	expect(await res.json()).toMatchObject({
		details: { code: "LOCAL_GPU_DISABLED" },
	});
	expect(vmafCreate).not.toHaveBeenCalled();
	expect(queueAdd).not.toHaveBeenCalled();
});
