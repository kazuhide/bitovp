import {
	LIVE_VERIFICATION_PATH,
	type LiveVerificationOperation,
	verificationRequestSha256,
} from "@bitovp/core";
import { type AppPrismaClient, liveJournal } from "@bitovp/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

const queueAdd = vi.fn();
const queueGet = vi.fn();
const getFeeder = vi.fn();
const updateFeeder = vi.fn();
const queued = (id: string, state = "waiting") => ({
	id,
	name: "feeder",
	data: { feederSessionId: id, action: "start" },
	getState: async () => state,
});
const seal = vi.fn();
const stop = vi.fn();
const create = vi.fn(async ({ data }) => data);
const update = vi.fn(async () => ({ count: 1 }));
const channelId = "11111111-1111-4111-8111-111111111111";
const verificationId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const target = { channelId, runId, encodingId: "A", generation: 1 };
const feed = {
	liveChannelId: channelId,
	source: {
		credentialId: "44444444-4444-4444-8444-444444444444",
		bucket: "media",
		key: "intro.mp4",
	},
	protocol: "RTMP",
	target: { url: "rtmp://203.0.113.7/live", streamKey: "private" },
	playbackMode: "ONCE",
};
const record = { outputKey: "origin" };
const verificationKey = "verify:demo:scenario:LIVE_CHANNEL";
const events: { eventType: string; details: unknown }[] = [];
let current = target;
let status = "RUNNING";
let within = false;
let switchAtLock = false;
function change() {
	current = {
		...target,
		runId: "55555555-5555-4555-8555-555555555555",
		encodingId: "B",
		generation: 2,
	};
}
const prisma = {
	verificationResourceIntent: {
		findUnique: vi.fn(async () => ({
			id: verificationId,
			kind: "LIVE_CHANNEL",
			organizationId: "org",
			scenario: "scenario",
			verificationKey,
			localId: channelId,
			providerId: "A",
			state: "CONFIRMED",
			recoveryOwner: null,
			eventSeq: events.length,
			events,
		})),
		updateMany: vi.fn(async () => ({ count: 1 })),
	},
	verificationResourceIntentEvent: {
		create: vi.fn(async ({ data }) => {
			expect(within).toBe(true);
			events.push(data);
		}),
	},
	liveChannel: {
		findUnique: vi.fn(async () => ({
			id: channelId,
			status,
			liveEffectFenceVersion: current.generation,
			bitmovinEncodingId: current.encodingId,
			runs: [
				{
					id: current.runId,
					seq: 1,
					status,
					bitmovinEncodingId: current.encodingId,
				},
			],
			updatedAt: new Date(),
			liveToVod: null,
			stepLog: [
				{
					step: "output:origin",
					kind: "CREATE_OUTPUT_S3",
					payload: {},
					refs: {},
					status: "DONE",
					resourceId: "output",
				},
				{
					step: "muxing:v1080",
					kind: "CREATE_MUXING_FMP4",
					payload: { outputPath: "output/ch/video/1080p" },
					refs: {},
					status: "DONE",
				},
				{
					step: "manifest:hls",
					kind: "CREATE_MANIFEST_HLS",
					payload: { outputPath: "output/ch", manifestName: "stream.m3u8" },
					refs: {},
					status: "DONE",
				},
			],
		})),
		updateMany: update,
	},
	liveChannelRun: {
		findUnique: vi.fn(async () => ({
			id: current.runId,
			liveChannelId: channelId,
		})),
		findFirst: vi.fn(async () => ({ id: current.runId })),
		updateMany: update,
	},
	feederSession: {
		count: vi.fn(async () => 0),
		create,
		findUnique: getFeeder,
		update: updateFeeder,
		updateMany: updateFeeder,
	},
	$queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
		expect(within).toBe(true);
		expect(sql.join(" ")).toContain("FOR UPDATE");
		if (switchAtLock && sql.join(" ").includes('FROM "LiveChannel"')) change();
		return [{ id: current.runId }];
	}),
	$transaction: async (work: (tx: unknown) => Promise<unknown>) => {
		within = true;
		try {
			return await work(prisma);
		} finally {
			within = false;
		}
	},
};
const tenant = { actor: "user:operator", isImpersonating: false };
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant,
		prisma,
		credentials: { get: async () => ({ provider: "AWS_S3" }) },
	}),
}));
vi.mock("@/lib/server/queue", () => ({
	getLiveChannelQueue: () => ({ add: queueAdd }),
	getFeederQueue: () => ({ add: queueAdd, getJob: queueGet }),
}));
vi.mock("@/lib/server/storage", () => ({
	sealSourceIdentity: (...args: unknown[]) => seal(...args),
}));
vi.mock("../../[id]/actions/route", () => ({
	POST: (req: Request) => stop(req),
}));
vi.mock("../../../feeder-sessions/[id]/actions/route", () => ({
	POST: (req: Request) => stop(req),
}));
const journal = () =>
	liveJournal(prisma as unknown as AppPrismaClient, verificationKey);
const url = `http://test${LIVE_VERIFICATION_PATH}`;
const post = (payload: unknown) =>
	POST(new Request(url, { method: "POST", body: JSON.stringify(payload) }));
async function prepare(operation: "feed" | "record", playbackMode = "ONCE") {
	const body = operation === "feed" ? { ...feed, playbackMode } : record;
	const request: LiveVerificationOperation = {
		operation,
		requestId: "request-1",
		bodySha256: verificationRequestSha256(body),
	};
	await journal().prepare(target, request);
	return { verificationId, target, request, body };
}
beforeEach(async () => {
	vi.clearAllMocks();
	tenant.isImpersonating = false;
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	events.length = 0;
	status = "RUNNING";
	getFeeder.mockReset().mockImplementation(async ({ where }) => ({
		id: where.id,
		liveChannelId: channelId,
		liveChannelRunId: runId,
		status: "CREATED",
		ownerGeneration: 0,
		ownerId: null,
	}));
	queueGet.mockReset().mockImplementation(async (id) => queued(id));
	updateFeeder.mockReset().mockResolvedValue({ count: 0 });
	current = target;
	switchAtLock = false;
	seal.mockResolvedValue({ ok: true, identity: { etag: "e", size: 40 } });
	queueAdd.mockImplementation(async () => {
		expect(within).toBe(false);
		expect(events.at(-1)?.eventType).toBe("LIVE_ACCEPTED");
	});
	await journal().bind(target);
});
afterEach(() => {
	vi.unstubAllEnvs();
});
describe("Live verification v1", () => {
	it("withholds the mirror confirmation actor during impersonation", async () => {
		tenant.isImpersonating = true;
		const cap = await GET(
			new Request(`${url}?verificationId=${verificationId}`),
		);
		expect(cap.status).toBe(200);
		expect(await cap.json()).not.toHaveProperty("actor");
	});
	it("requires a reservation and target and forwards the exact generation to Stop", async () => {
		const cap = await GET(
			new Request(`${url}?verificationId=${verificationId}`),
		);
		expect(cap.headers.get("Cache-Control")).toBe("no-store");
		expect(await cap.json()).toMatchObject({
			verificationId,
			scenario: "scenario",
			organizationId: "org",
			actor: "user:operator",
			version: 1,
		});
		expect((await post({ action: "stop", verificationId })).status).toBe(400);
		expect(
			(
				await post({
					action: "stop",
					verificationId,
					target: { ...target, generation: 2 },
				})
			).status,
		).toBe(409);
		expect(
			(
				await post({
					action: "stop-feeder",
					verificationId,
					target,
					feederId: channelId,
				})
			).status,
		).toBe(409);
		expect(stop).not.toHaveBeenCalled();
		stop.mockResolvedValueOnce(new Response(null, { status: 202 }));
		expect(
			(await post({ action: "stop", verificationId, target })).status,
		).toBe(202);
		expect(await stop.mock.calls[0]?.[0].json()).toEqual({
			action: "stop",
			target: { runId, encodingId: "A", generation: 1 },
		});
	});
	it.each([
		"feed",
		"record",
	] as const)("reloads the committed %s ID after a lost response without another enqueue", async (operation) => {
		if (operation === "record") status = "STOPPED";
		const data = await prepare(operation);
		const response = await post(data);
		expect(response.status).toBeLessThan(300);
		const restored = await journal().load();
		const id = restored[operation]?.issuedId;
		expect(id).toBeTruthy();
		const receipt = await GET(
			new Request(
				`${url}?verificationId=${verificationId}&requestId=request-1`,
			),
		);
		expect(await receipt.json()).toMatchObject({
			target,
			request: { operation, issuedId: id },
		});
		const replay = await post(data);
		expect(await replay.json()).toMatchObject(
			operation === "feed"
				? { id, replayed: true }
				: { attemptId: id, liveChannelRunId: runId, replayed: true },
		);
		expect(
			(await post({ ...data, target: { ...target, encodingId: "B" } })).status,
		).toBe(409);
		expect(
			(await post({ ...data, body: { ...data.body, outputKey: "other" } }))
				.status,
		).toBe(409);
		expect(queueAdd).toHaveBeenCalledTimes(1);
		expect(events.filter((e) => e.eventType === "LIVE_ACCEPTED")).toHaveLength(
			1,
		);
		expect(JSON.stringify(events)).not.toContain("private");
	});
	it("recovers a concurrent receipt when the first submission occupies the channel during the retry", async () => {
		const data = await prepare("feed");
		const issued = "77777777-7777-4777-8777-777777777777";
		prisma.feederSession.count
			.mockResolvedValueOnce(0)
			.mockResolvedValueOnce(0)
			.mockImplementationOnce(async () => {
				events.push({
					eventType: "LIVE_ACCEPTED",
					details: { ...data.request, issuedId: issued },
				});
				return 1;
			});
		const response = await post(data);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: issued, replayed: true });
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		"waiting",
		"claimed",
		"claimed and queue unavailable",
	])("checks the exact LOOP start after Redis loses a reply (%s)", async (mode) => {
		const data = await prepare("feed", "LOOP");
		queueAdd.mockRejectedValueOnce(new Error("acknowledgement lost"));
		if (mode !== "waiting") {
			getFeeder.mockImplementation(async ({ where }) => ({
				id: where.id,
				liveChannelId: channelId,
				liveChannelRunId: runId,
				status: "PUSHING",
				ownerGeneration: 1,
				ownerId: "worker",
			}));
			if (mode === "claimed and queue unavailable")
				queueGet.mockRejectedValue(new Error("redis unavailable"));
			else queueGet.mockResolvedValue(null);
		}
		const response = await post(data);
		const id = (await journal().load()).feed?.issuedId;
		expect(id).toBeTruthy();
		expect(updateFeeder).not.toHaveBeenCalled();
		expect(response.status).toBeLessThan(300);
		expect(await response.json()).toMatchObject({ id });
		expect(queueGet).toHaveBeenCalledWith(id);
		expect(getFeeder).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id } }),
		);
		const receipt = await GET(
			new Request(
				`${url}?verificationId=${verificationId}&requestId=request-1`,
			),
		);
		expect(await receipt.json()).toMatchObject({
			request: { issuedId: id },
			dispatch: mode === "waiting" ? "QUEUED" : "CLAIMED",
		});
		expect((await post(data)).status).toBe(200);
		expect(create).toHaveBeenCalledTimes(1);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it.each([
		"missing",
		"queue unavailable",
		"wrong job",
		"wrong payload",
		"stop job",
		"wrong airing",
		"terminal",
		"failed",
		"completed",
		"unknown",
	])("retains ownership but never acknowledges or repeats an unproven LOOP start (%s)", async (mode) => {
		const data = await prepare("feed", "LOOP");
		queueAdd.mockRejectedValueOnce(new Error("timeout"));
		queueGet.mockImplementation(async (id: string) => {
			if (mode === "missing") return undefined;
			if (mode === "queue unavailable") throw new Error("unavailable");
			if (mode === "wrong job") return { ...queued(id), id: "other" };
			if (mode === "wrong payload")
				return {
					...queued(id),
					data: { feederSessionId: "other", action: "start" },
				};
			if (mode === "stop job")
				return { ...queued(id), data: { feederSessionId: id, action: "stop" } };
			return queued(
				id,
				["terminal", "wrong airing"].includes(mode) ? "waiting" : mode,
			);
		});
		if (["terminal", "wrong airing"].includes(mode))
			getFeeder.mockImplementation(async ({ where }) => ({
				id: where.id,
				liveChannelId: channelId,
				liveChannelRunId: mode === "wrong airing" ? "other" : runId,
				status: mode === "terminal" ? "STOPPED" : "CREATED",
				ownerGeneration: 0,
				ownerId: null,
			}));
		const response = await post(data);
		const id = (await journal().load()).feed?.issuedId;
		expect(id).toBeTruthy();
		expect(updateFeeder).not.toHaveBeenCalled();
		expect(response.status).toBe(503);
		expect((await post(data)).status).toBe(503);
		const receipt = await GET(
			new Request(
				`${url}?verificationId=${verificationId}&requestId=request-1`,
			),
		);
		expect(await receipt.json()).toMatchObject({
			request: { issuedId: id },
			dispatch: "UNKNOWN",
		});
		expect(queueAdd).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledTimes(1);
		const changed = mode === "wrong airing";
		if (!changed)
			stop.mockResolvedValueOnce(new Response(null, { status: 202 }));
		const responseToStop = await post({
			action: "stop-feeder",
			verificationId,
			target,
			feederId: id,
		});
		expect(responseToStop.status).toBe(changed ? 409 : 202);
		expect(stop).toHaveBeenCalledTimes(changed ? 0 : 1);
	});
	it.each([
		"LOOP",
		"ONCE",
	])("retires an unclaimed %s verification start under the worker's CREATED fence even if Redis stays down", async (playbackMode) => {
		const data = await prepare("feed", playbackMode);
		queueAdd.mockRejectedValueOnce(new Error("lost"));
		queueGet.mockRejectedValue(new Error("unavailable"));
		expect((await post(data)).status).toBe(503);
		const id = (await journal().load()).feed?.issuedId;
		updateFeeder.mockResolvedValueOnce({ count: 1 });
		const response = await post({
			action: "stop-feeder",
			verificationId,
			target,
			feederId: id,
		});
		expect(response.status).toBe(200);
		expect(updateFeeder).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				id,
				liveChannelId: channelId,
				liveChannelRunId: runId,
				status: "CREATED",
				ownerId: null,
				ownerGeneration: 0,
				publisherGeneration: 0,
				startedAt: null,
				pid: null,
			}),
			data: { status: "STOPPED", stoppedAt: expect.any(Date) },
		});
		expect(stop).not.toHaveBeenCalled();
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it("refuses switching to B while sealing the source", async () => {
		const data = await prepare("feed");
		seal.mockImplementationOnce(async () => {
			change();
			return { ok: true };
		});
		expect((await post(data)).status).toBe(409);
		expect(seal).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		"feed",
		"record",
	] as const)("rechecks %s after locking, even if prior reads were A", async (operation) => {
		if (operation === "record") status = "STOPPED";
		const request = await prepare(operation);
		switchAtLock = true;
		expect((await post(request)).status).toBe(409);
		expect(current.encodingId).toBe("B");
		expect(create).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		expect((await journal().load())[operation]?.issuedId).toBeUndefined();
	});
});
