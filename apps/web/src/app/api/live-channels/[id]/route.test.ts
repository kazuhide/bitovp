import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initStepLog } from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoqObservationError } from "@/lib/server/moq-observations";

const moqCleanup = vi.hoisted(() => ({ snapshot: vi.fn(), cleanup: vi.fn() }));
vi.mock("@/lib/server/moq-archive-cleanup", () => ({
	snapshotMoqArchiveCleanup: moqCleanup.snapshot,
	cleanupDeletedMoqArchives: moqCleanup.cleanup,
}));

const readEncodingObservations = vi.hoisted(() => vi.fn(async () => new Map()));
vi.mock("@/lib/server/encoding-observation", () => ({
	readEncodingObservations,
}));
const findUnique = vi.fn();
const aisaOwnerId = "00000000-0000-4000-8000-0000000000a2";
const update = vi.fn();
const credentialFindMany = vi.fn();
const channelDeleteMany = vi.fn();
const vmafDeleteMany = vi.fn();
const vmafFindFirst = vi.fn();
const vmafCount = vi.fn();
const auditCreate = vi.fn();
const heartbeatEvents = vi.fn().mockResolvedValue([]);
const latestRun = vi.fn().mockResolvedValue(null);
const lockedChannel = vi.fn();
const lockedRun = vi.fn();
const archivedChannels = vi.fn();
const openStop = vi.fn();
const lockRows = vi.fn();
const getLiveChannelQueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/queue", () => ({
	getLiveChannelQueue,
}));

// Interactive $transaction: invoke the callback with a tx exposing the model
// methods the route uses. `vmafJob.count` is the in-transaction race re-assert
// the delete grew — the same three-part guard the VOD path has, because a live
// capture keeps scoring for minutes after the channel stops and this path used
// to destroy a PENDING report mid-write while DELETE /api/vmaf-jobs/{id}
// answered 409 for the same row.
const tx = {
	feederSession: { findFirst: vi.fn(async () => null) },
	vmafJob: { deleteMany: vmafDeleteMany, count: vmafCount },
	liveChannel: {
		findUnique: lockedChannel,
		update,
		findMany: archivedChannels,
		deleteMany: channelDeleteMany,
	},
	liveChannelRun: { findFirst: lockedRun },
	liveEffectClaim: { findFirst: openStop, findMany: vi.fn(async () => []) },
	$queryRaw: lockRows,
};
const $transaction = vi.fn((cb: (t: typeof tx) => Promise<unknown>) => cb(tx));

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: {
			actor: `user:${aisaOwnerId}`,
			actorUserId: aisaOwnerId,
			effectiveUserId: aisaOwnerId,
			role: "ADMIN",
			actorRole: "ADMIN",
			isImpersonating: false,
		},
		prisma: {
			webhookRegistration: { findFirst: vi.fn().mockResolvedValue(null) },
			webhookEvent: { findMany: heartbeatEvents },
			appSetting: { findUnique: vi.fn().mockResolvedValue(null) },
			liveChannel: { findUnique, update, deleteMany: channelDeleteMany },
			liveChannelRun: { findFirst: latestRun },
			liveEffectClaim: { findMany: vi.fn().mockResolvedValue([]) },
			credential: { findMany: credentialFindMany },
			vmafJob: {
				deleteMany: vmafDeleteMany,
				findFirst: vmafFindFirst,
				count: vmafCount,
			},
			auditLog: { create: auditCreate },
			$transaction,
		},
	}),
}));

import { DELETE, GET, PATCH } from "./route";

const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c0";

function ctx(id: string) {
	return { params: Promise.resolve({ id }) };
}
function delReq() {
	return new Request(`http://test/api/live-channels/${CHANNEL_ID}`, {
		method: "DELETE",
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	getLiveChannelQueue.mockReset().mockImplementation(() => {
		throw new Error("Redis unavailable");
	});
	moqCleanup.snapshot.mockReset().mockResolvedValue([]);
	moqCleanup.cleanup.mockReset().mockResolvedValue({ removed: 0, failed: 0 });
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW_USER_ID", aisaOwnerId);
	latestRun.mockReset().mockResolvedValue(null);
	lockedChannel
		.mockReset()
		.mockImplementation(() => findUnique.mock.results.at(-1)?.value);
	openStop.mockReset().mockResolvedValue(null);
	archivedChannels.mockReset().mockResolvedValue([]);
	lockedRun.mockReset().mockImplementation((args) => latestRun(args));
	lockRows.mockResolvedValue([]);
	// Ordering is cosmetic here, and my earlier comment claiming otherwise was
	// wrong: `vi.clearAllMocks` calls `mockClear`, which resets calls but KEEPS
	// implementations, and this project sets no `clearMocks`/`mockReset` in its
	// vitest config. So these defaults were always `null`/`0`, exactly as their
	// names say — I verified it rather than reasoning about it. The guard went
	// unexercised for the plain reason that no test ever OVERRODE the passive
	// defaults, which is what the cases below fix (review catch).
	vmafFindFirst.mockResolvedValue(null);
	vmafCount.mockResolvedValue(0);
	vmafDeleteMany.mockResolvedValue({ count: 0 });
	// Guarded parent delete affects 1 row by default (terminal row present).
	channelDeleteMany.mockResolvedValue({ count: 1 });
	auditCreate.mockResolvedValue({});
	credentialFindMany.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("MoQ archive channel deletion", () => {
	it("cleans only the locked snapshot after the database commit", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			plan: {},
		});
		const snapshot = [{ runId: "owned-run" }];
		moqCleanup.snapshot.mockResolvedValue(snapshot);
		let committed = false;
		$transaction.mockImplementationOnce(async (cb) => {
			const value = await cb(tx);
			committed = true;
			return value;
		});
		moqCleanup.cleanup.mockImplementationOnce(async () => {
			expect(committed).toBe(true);
			return { removed: 1, failed: 0 };
		});
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(200);
		expect(moqCleanup.cleanup).toHaveBeenCalledWith(snapshot);
	});
	it("keeps archive files on failed deletion or uncertain provider termination", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			plan: {},
		});
		channelDeleteMany.mockResolvedValueOnce({ count: 0 });
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(409);
		expect(moqCleanup.cleanup).not.toHaveBeenCalled();
		moqCleanup.snapshot.mockRejectedValueOnce(
			new MoqObservationError(409, "MOQ_ARCHIVE_PROVIDER_UNCONFIRMED"),
		);
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(409);
		expect(moqCleanup.cleanup).not.toHaveBeenCalled();
	});
});

describe("GET /api/live-channels/[id]", () => {
	const initialChannel = {
		id: CHANNEL_ID,
		status: "CREATED",
		origin: "MANAGED",
		liveEffectFenceVersion: 0,
		initialProvisionQueuedAt: new Date("2026-12-05T10:00:00Z"),
		plan: {},
		runs: [],
	};

	it.each([
		{ scenario: "before the first airing", runs: [] },
		{
			scenario: "with a historical output prefix",
			runs: [{ id: CHANNEL_ID, seq: 2, outputPrefix: "previous-scheme/run-2" }],
		},
	])("uses the channel viewing endpoints in the player and copies $scenario", async ({
		runs,
	}) => {
		const plan = JSON.parse(
			readFileSync(
				join(
					__dirname,
					"../../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
				),
				"utf8",
			),
		);
		const originPlayback = {
			dash: "https://origin.example.com/endpoint/live.mpd",
		};
		findUnique.mockResolvedValueOnce({
			...initialChannel,
			plan,
			originPlayback,
			runs,
		});
		const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		const body = await response.json();
		expect(response.status).toBe(200);
		expect(body.plan.originPlayback).toEqual(originPlayback);
		expect(body).not.toHaveProperty("originPlayback");
		expect(body.playbackLinks[0]).toMatchObject({
			key: "origin:dash",
			url: originPlayback.dash,
		});
	});

	it("projects the admitted handoff for a mixed-case ID without the queue", async () => {
		findUnique.mockResolvedValueOnce(initialChannel);
		const response = await GET(
			new Request("http://test"),
			ctx(CHANNEL_ID.toUpperCase()),
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toMatchObject({
			status: "CREATED",
			currentRun: null,
			queuedStart: true,
		});
		expect(body).not.toHaveProperty("initialProvisionQueuedAt");
		expect(getLiveChannelQueue).not.toHaveBeenCalled();
	});

	it.each([
		["idle channel or unconfirmed handoff", { initialProvisionQueuedAt: null }],
		["failed delivery", { status: "ERROR" }],
		["later generation", { liveEffectFenceVersion: 2 }],
		["imported channel", { origin: "AISA_IMPORTED" }],
		["materialized run", { runs: [{ id: CHANNEL_ID, seq: 1 }] }],
	])("withholds queued start with %s", async (_scenario, patch) => {
		findUnique.mockResolvedValueOnce({ ...initialChannel, ...patch });
		const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).not.toHaveProperty("queuedStart");
		expect(body).not.toHaveProperty("initialProvisionQueuedAt");
		expect(getLiveChannelQueue).not.toHaveBeenCalled();
	});

	it("keeps slow upload details in the operator log and out of both public heartbeat snapshots", async () => {
		const uploadOutliers = [
			{ segmentOutputPath: "private/sub/part-1.m4s", durationMs: 100 },
		];
		const lastHeartbeat = {
			raw: {
				ingest: { status: "CONNECTED" },
				output: {
					segments: { uploadOutliers, totalProcessingStatsMs: { mean: 3 } },
				},
			},
		};
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "RUNNING",
			plan: {},
			lastHeartbeat,
			runs: [{ id: "run-1", seq: 1, status: "RUNNING", lastHeartbeat }],
		});
		const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		for (const snapshot of [
			body.lastHeartbeat,
			body.currentRun.lastHeartbeat,
		]) {
			expect(snapshot.raw.ingest.status).toBe("CONNECTED");
			expect(snapshot.raw.output.segments).toEqual({
				totalProcessingStatsMs: { mean: 3 },
			});
		}
		expect(JSON.stringify(body)).not.toContain("private/sub/");
		expect(lastHeartbeat.raw.output.segments.uploadOutliers).toBe(
			uploadOutliers,
		);
	});

	it("adds run-bound Push reception without rewriting the poll observation", async () => {
		const encodingId = "525a5c3b-7116-448e-ad00-4830a509b709";
		const run = {
			id: "run-push",
			seq: 1,
			bitmovinEncodingId: encodingId,
			createdAt: new Date("2026-09-07T07:00:00Z"),
			lastHeartbeat: {
				at: "poll-time",
				raw: { ingest: { status: "WAITING_FOR_FIRST_CONNECT" } },
			},
		};
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "RUNNING",
			plan: {},
			runs: [run],
		});
		heartbeatEvents.mockResolvedValueOnce([
			{
				receivedAt: new Date("2026-09-07T07:04:00Z"),
				raw: {
					eventType: "LIVE_ENCODING_HEARTBEAT",
					webhookId: "0a704021-a067-12b7-81a0-7aa96ede7789",
					encoding: { id: encodingId },
					value: {
						timestamp: "2026-09-07T07:03:59Z",
						ingest: { status: "CONNECTED" },
					},
				},
			},
		]);
		const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.currentRun.lastHeartbeat).toEqual(run.lastHeartbeat);
		expect(body.heartbeatReception).toMatchObject({
			state: "available",
			runId: "run-push",
			latest: {
				sampledAt: "2026-09-07T07:03:59Z",
				raw: { ingest: { status: "CONNECTED" } },
			},
		});
	});

	it("400s a non-uuid id", async () => {
		const res = await GET(
			new Request("http://test/api/live-channels/nope"),
			ctx("nope"),
		);
		expect(res.status).toBe(400);
		expect(findUnique).not.toHaveBeenCalled();
	});

	it("404s a missing channel", async () => {
		findUnique.mockResolvedValueOnce(null);
		const res = await GET(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`),
			ctx(CHANNEL_ID),
		);
		expect(res.status).toBe(404);
		expect(credentialFindMany).not.toHaveBeenCalled();
	});

	it("limits input and manifest receipts to this run and omits VOD fields", async () => {
		const run = {
			id: "run-2",
			seq: 2,
			status: "RUNNING",
			bitmovinEncodingId: "enc-2",
		};
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			name: "ch",
			status: "RUNNING",
			plan: { planVersion: 1 },
			runs: [run],
		});
		const stamps = {
			inputChangedAt: null,
			manifestReadyAt: "2026-12-17T00:00:00.000Z",
		};
		readEncodingObservations.mockResolvedValueOnce(
			new Map([
				[
					run.id,
					{
						...stamps,
						stages: [{ type: "Encoding" }],
						manifests: [{ manifestId: "not-for-live" }],
					},
				],
			]),
		);
		const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		expect(readEncodingObservations).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			[{ id: run.id, bitmovinEncodingId: run.bitmovinEncodingId, live: true }],
		);
		expect((await response.json()).currentRun.encodingObservation).toEqual(
			stamps,
		);
	});
	it("the CURRENT run rides the detail response — newest by seq, null for a never-run channel (ledger #108 PR2)", async () => {
		const run = {
			id: "run-2",
			seq: 2,
			status: "RUNNING",
			encoderIp: "203.0.113.9",
			streamKey: "sk-live",
			lastHeartbeatAt: new Date("2026-08-17T04:00:00.000Z"),
		};
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			name: "ch",
			status: "RUNNING",
			plan: { planVersion: 1 },
			runs: [run],
		});
		let res = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		let json = (await res.json()) as Record<string, unknown>;
		expect((json.currentRun as Record<string, unknown>).seq).toBe(2);
		// The include is pinned too: newest FIRST, exactly one.
		const args = findUnique.mock.calls[0]?.[0] as {
			include: { runs: { orderBy: unknown; take: number } };
		};
		expect(args.include.runs.orderBy).toEqual({ seq: "desc" });
		expect(args.include.runs.take).toBe(1);

		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			name: "never-ran",
			status: "CREATED",
			plan: { planVersion: 1 },
			runs: [],
		});
		res = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		json = (await res.json()) as Record<string, unknown>;
		expect(json.currentRun).toBeNull();
	});

	it("reports which live-to-VOD families the recording can carry, with the reason only for ADMIN (row #323)", async () => {
		// The CHANNEL column is judged — the same log the POST route reads —
		// so the run row deliberately carries a different (empty) log here.
		const run = { id: "run-3", seq: 3, status: "STOPPED", stepLog: [] };
		const row = {
			id: CHANNEL_ID,
			name: "ch",
			status: "STOPPED",
			plan: { planVersion: 1 },
			stepLog: [
				{
					step: "muxing:v540",
					kind: "CREATE_MUXING_TS",
					payload: { outputPath: "output/ch/video/540p" },
					refs: {},
					status: "DONE",
				},
				{
					step: "muxing:archive",
					kind: "CREATE_MUXING_MP4",
					payload: { outputPath: "output/ch/archive", filename: "rec.mp4" },
					refs: {},
					status: "DONE",
				},
			],
			runs: [run],
		};
		findUnique.mockResolvedValue(row);
		const viewer = (await (
			await GET(new Request("http://test"), ctx(CHANNEL_ID))
		).json()) as { liveToVodFamilies: unknown };
		expect(viewer.liveToVodFamilies).toEqual({
			supported: ["HLS"],
			unsupported: [{ family: "DASH" }],
		});
		const admin = (await (
			await GET(
				new Request("http://test", {
					headers: { "x-bitovp-actor": "session" },
				}),
				ctx(CHANNEL_ID),
			)
		).json()) as {
			liveToVodFamilies: { unsupported: { technicalDetail?: string }[] };
		};
		expect(admin.liveToVodFamilies.unsupported[0]?.technicalDetail).toMatch(
			/2700/,
		);
		// An unreadable log is null, never a guessed "both": the POST says why.
		findUnique.mockResolvedValue({ ...row, stepLog: "not a step log" });
		const broken = (await (
			await GET(new Request("http://test"), ctx(CHANNEL_ID))
		).json()) as { liveToVodFamilies: unknown };
		expect(broken.liveToVodFamilies).toBeNull();
	});

	it("removes provider diagnostics from VIEWER DTOs and exposes them only after the trusted ADMIN role", async () => {
		const raw = {
			status: "ERROR",
			errorCode: "L2V_PROVIDER_STATUS_FAILED",
			technicalDetail: "provider stack /private/path",
			error: "legacy provider English",
			manifests: [],
			families: [
				{
					type: "HLS",
					status: "ERROR",
					errorCode: "L2V_PROVIDER_STATUS_FAILED",
					technicalDetail: "manifest status 403",
				},
			],
		};
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			plan: null,
			liveToVod: raw,
			runs: [{ id: "run-1", seq: 1, status: "STOPPED", liveToVod: raw }],
		});

		const viewer = await GET(new Request("http://test"), ctx(CHANNEL_ID));
		const viewerBody = await viewer.json();
		expect(viewerBody.technicalDetailsAllowed).toBe(false);
		expect(JSON.stringify(viewerBody)).not.toMatch(
			/provider stack|private\/path|provider English|manifest status 403/,
		);

		const admin = await GET(
			new Request("http://test", {
				headers: { "x-bitovp-actor": "session" },
			}),
			ctx(CHANNEL_ID),
		);
		const adminBody = await admin.json();
		expect(adminBody.technicalDetailsAllowed).toBe(true);
		expect(adminBody.liveToVod.technicalDetail).toBe(
			"provider stack [PATH_REDACTED]",
		);
		expect(adminBody.currentRun.liveToVod.families[0].technicalDetail).toBe(
			"manifest status 403",
		);

		const usersAdmin = await GET(
			new Request("http://test", {
				headers: {
					"x-bitovp-actor": "user:admin-id",
					"x-bitovp-role": "ADMIN",
				},
			}),
			ctx(CHANNEL_ID),
		);
		expect((await usersAdmin.json()).technicalDetailsAllowed).toBe(true);

		for (const actor of ["none", "anonymous", "token:unresolved"]) {
			const denied = await GET(
				new Request("http://test", {
					headers: {
						"x-bitovp-actor": actor,
						"x-bitovp-role": "ADMIN",
					},
				}),
				ctx(CHANNEL_ID),
			);
			const deniedBody = await denied.json();
			expect(deniedBody.technicalDetailsAllowed).toBe(false);
			expect(JSON.stringify(deniedBody)).not.toMatch(/provider stack/);
		}
	});

	it("derives the channel's playback links server-side", async () => {
		/**
		 * The same move as the VOD route . A live
		 * plan's manifests live under `liveManifests` and its destination paths
		 * carry no trailing slash, so this also pins the directory join: the URL
		 * must be `…/output/live-fixture/stream.m3u8`, not `…/live-fixturestream…`.
		 */
		const credentialId = "00000000-0000-4000-8000-000000000002";
		const plan = JSON.parse(
			readFileSync(
				join(
					__dirname,
					"../../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
				),
				"utf8",
			),
		);
		findUnique.mockResolvedValueOnce({
			runs: [],
			id: CHANNEL_ID,
			plan,
		});
		credentialFindMany.mockResolvedValueOnce([
			{
				id: credentialId,
				provider: "AWS_S3",
				config: {
					region: "ap-northeast-1",
					// The live wizard has no ACL field yet, so a declared base is the
					// only route to a playable live URL today.
					publicBaseUrls: { "sample-output-bucket": "https://cdn.example.com" },
				},
			},
		]);

		const res = await GET(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`),
			ctx(CHANNEL_ID),
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.playbackLinks).toEqual([
			{
				key: "hls",
				kind: "HLS",
				label: "Live HLS Manifest",
				path: "output/live-rtmp-simple/stream.m3u8",
				url: "https://cdn.example.com/output/live-rtmp-simple/stream.m3u8",
				via: "publicBaseUrls",
			},
			{
				key: "dash",
				kind: "DASH",
				label: "Live DASH Manifest",
				path: "output/live-rtmp-simple/stream.mpd",
				url: "https://cdn.example.com/output/live-rtmp-simple/stream.mpd",
				via: "publicBaseUrls",
			},
		]);
	});

	it("links follow the CURRENT run's subtree — a re-aired run's manifests are not at the plan's paths (ledger #155)", async () => {
		const credentialId = "00000000-0000-4000-8000-000000000002";
		const plan = JSON.parse(
			readFileSync(
				join(
					__dirname,
					"../../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
				),
				"utf8",
			),
		);
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			plan,
			runs: [
				{
					id: "cafebabe-0000-4000-8000-000000000000",
					seq: 2,
					status: "RUNNING",
					outputPrefix: "output/live-rtmp-simple/runs/2-cafebabe",
				},
			],
		});
		credentialFindMany.mockResolvedValueOnce([
			{
				id: credentialId,
				provider: "AWS_S3",
				config: {
					region: "ap-northeast-1",
					publicBaseUrls: { "sample-output-bucket": "https://cdn.example.com" },
				},
			},
		]);
		const res = await GET(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`),
			ctx(CHANNEL_ID),
		);
		const body = await res.json();
		expect(
			(body.playbackLinks as { key: string; url: string }[]).map((l) => l.url),
		).toEqual([
			"https://cdn.example.com/output/live-rtmp-simple/runs/2-cafebabe/stream.m3u8",
			"https://cdn.example.com/output/live-rtmp-simple/runs/2-cafebabe/stream.mpd",
		]);
	});

	it("links go EMPTY when the run's stored prefix cannot be re-derived — never guessed paths (ledger #155)", async () => {
		const plan = JSON.parse(
			readFileSync(
				join(
					__dirname,
					"../../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
				),
				"utf8",
			),
		);
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			plan,
			runs: [
				{
					id: "cafebabe-0000-4000-8000-000000000000",
					seq: 2,
					status: "RUNNING",
					// A prefix no current derivation produces (e.g. an older
					// build's scheme): the route must refuse to guess.
					outputPrefix: "somewhere/else/runs/2-cafebabe",
				},
			],
		});
		const res = await GET(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`),
			ctx(CHANNEL_ID),
		);
		const body = await res.json();
		expect(body.playbackLinks).toEqual([]);
		expect(credentialFindMany).not.toHaveBeenCalled();
	});
});

describe("DELETE /api/live-channels/[id] — the live VMAF guard", () => {
	/**
	 * A review deleted all three parts of this guard — pre-check, in-tx
	 * re-assert, and the 409 branch — and the entire web suite still passed,
	 * because the harness seeded the mocks to their passive values and no test
	 * ever overrode them. So the previous round added the guard and nothing
	 * entered it.
	 *
	 * A terminal CHANNEL is not a terminal CAPTURE: `POST …/capture-vmaf` keeps
	 * scoring for minutes after the channel stops, and this path used to destroy
	 * that PENDING/RUNNING report mid-write while `DELETE /api/vmaf-jobs/{id}`
	 * answered 409 for the same row.
	 */
	function terminal() {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			bitmovinAccountId: null,
		});
	}

	it("409s and deletes NOTHING when a capture is already scoring", async () => {
		terminal();
		vmafFindFirst.mockResolvedValue({ status: "RUNNING" });
		const res = await DELETE(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`, {
				method: "DELETE",
			}),
			ctx(CHANNEL_ID),
		);
		expect(res.status).toBe(409);
		expect((await res.json()).error).toContain("still RUNNING");
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	it("409s via the SENTINEL when one starts scoring inside the transaction", async () => {
		// The pre-check sees nothing, the in-tx count sees one. Asserting the body
		// proves the sentinel branch was entered rather than routeError's 500.
		terminal();
		vmafFindFirst.mockResolvedValue(null);
		vmafCount.mockResolvedValue(1);
		const res = await DELETE(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`, {
				method: "DELETE",
			}),
			ctx(CHANNEL_ID),
		);
		expect(res.status).toBe(409);
		expect((await res.json()).error).toContain("started scoring");
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	it("deletes when nothing is scoring, child rows first", async () => {
		terminal();
		const res = await DELETE(
			new Request(`http://test/api/live-channels/${CHANNEL_ID}`, {
				method: "DELETE",
			}),
			ctx(CHANNEL_ID),
		);
		expect(res.status).toBe(200);
		expect(vmafCount).toHaveBeenCalled();
		expect(vmafDeleteMany).toHaveBeenCalled();
		expect(channelDeleteMany).toHaveBeenCalled();
	});
});

describe("DELETE /api/live-channels/[id]", () => {
	it("retains an ERROR encoder after a pre-send STOP failure until its own terminal status is confirmed", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "ERROR",
			stepLog: [],
			plan: {},
			bitmovinEncodingId: "encoder-a",
			encoderStoppedConfirmedFor: null,
		});
		lockedRun.mockResolvedValue({
			id: "run",
			status: "ERROR",
			bitmovinEncodingId: "encoder-a",
			encoderStoppedConfirmedFor: null,
			stepLog: [],
		});
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(409);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it("uses a persisted Analysis binding without a plan marker for DELETE owner authorization", async () => {
		vi.stubEnv(
			"BITOVP_AISA_LIVE_PREVIEW_USER_ID",
			"00000000-0000-4000-8000-000000000099",
		);
		const run = {
			id: "run",
			aisaAnalysisId: "analysis",
			aisaStatus: "RUNNING",
		};
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			plan: {},
			stepLog: [],
			runs: [run],
		});
		lockedRun.mockResolvedValue(run);
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(404);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it("retains an unresolved STOP on a locally stopped channel", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			error: "Unconfirmed",
			plan: {},
			stepLog: [],
		});
		openStop.mockResolvedValue({ id: "uncertain" });
		const result = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(result.status).toBe(409);
		expect((await result.json()).error).toContain(
			"stop for this broadcast is still unconfirmed",
		);
		expect(openStop).toHaveBeenCalledWith({
			where: {
				liveChannelId: CHANNEL_ID,
				action: "STOP",
				OR: [
					{ liveChannelRunId: { in: [] } },
					{ state: "CLAIMED" },
					{ state: "DISPATCHING", expiresAt: { gt: expect.any(Date) } },
					{ stopAnalysisSendId: { not: null } },
				],
				state: {
					in: expect.arrayContaining(["CLAIMED", "DISPATCHING", "AMBIGUOUS"]),
				},
			},
			select: { id: true },
		});
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it("retains a displaced encoder on an older airing even when the current airing is clean", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "STOPPED",
			plan: {},
			stepLog: [],
		});
		archivedChannels.mockResolvedValue([
			{
				id: CHANNEL_ID,
				name: "Channel",
				status: "STOPPED",
				bitmovinAccountId: "account",
				stepLog: [],
				effectClaims: [],
				runs: [
					{ id: "new-run", stepLog: [] },
					{
						id: "previous-run",
						status: "ERROR",
						previousProviderEncodingIds: ["old-encoder"],
						stepLog: [],
					},
				],
			},
		]);
		const result = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(result.status).toBe(409);
		expect((await result.json()).error).toContain("displaced encoders");
		expect(archivedChannels).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: CHANNEL_ID }),
			}),
		);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	const managedPlan = { start: { aiSceneAnalysisLive: {} } };
	const analysisId = "a0000000-0000-4000-8000-000000000002";
	const runId = "a0000000-0000-4000-8000-000000000001";
	function unattemptedLog() {
		return initStepLog([
			{
				step: "analysis",
				kind: "CREATE_AISA_LIVE_ANALYSIS",
				payload: {},
				refs: {},
			},
			{
				step: "encoding",
				kind: "RESOLVE_AISA_LIVE_ENCODING",
				payload: {},
				refs: { analysisId: "analysis" },
			},
			{
				step: "start",
				kind: "START_AISA_LIVE_ANALYSIS",
				payload: {},
				refs: { analysisId: "analysis", encodingId: "encoding" },
			},
			{
				step: "await:running",
				kind: "AWAIT_LIVE_RUNNING",
				payload: {},
				refs: { analysisId: "analysis", encodingId: "encoding" },
			},
		]);
	}
	function uncreatedError() {
		const stepLog = unattemptedLog();
		return {
			channel: {
				id: CHANNEL_ID,
				status: "ERROR",
				plan: managedPlan,
				bitmovinAccountId: "account",
				bitmovinEncodingId: null,
				stepLog,
				liveEffectFenceVersion: 0,
			},
			run: {
				id: runId,
				seq: 1,
				status: "ERROR",
				cancelRequested: false,
				aisaAnalysisId: null as string | null,
				bitmovinEncodingId: null as string | null,
				stepLog: structuredClone(stepLog),
			},
		};
	}
	it.each([
		"fresh-run",
		"initial-analysis-before-resolve",
	])("does not use an outer safe observation to delete pending AISA ownership: %s", async (race) => {
		const before = uncreatedError();
		const oldProof = {
			kind: "NEVER_STARTED",
			basis: "CREATE_NOT_DISPATCHED",
			runId,
			observedAt: "2026-11-07T00:00:00Z",
		};
		findUnique.mockResolvedValueOnce({
			...before.channel,
			status: race === "fresh-run" ? "STOPPED" : "CREATED",
		});
		latestRun.mockResolvedValueOnce(
			race === "fresh-run"
				? { ...before.run, status: "STOPPED", aisaFinalization: oldProof }
				: null,
		);
		let currentChannel = before.channel;
		let currentRun = before.run;
		lockedChannel.mockImplementation(async () => currentChannel);
		lockedRun.mockImplementation(async () => currentRun);
		let resume!: () => void;
		let observed!: () => void;
		const paused = new Promise<void>((resolve) => {
			observed = resolve;
		});
		const released = new Promise<void>((resolve) => {
			resume = resolve;
		});
		vmafFindFirst.mockImplementationOnce(async () => {
			observed();
			await released;
			return null;
		});
		const request = DELETE(delReq(), ctx(CHANNEL_ID));
		await paused;
		const dispatched = unattemptedLog();
		const create = dispatched[0];
		if (!create) throw new Error("missing CREATE fixture");
		create.status = "DONE";
		create.resourceId = analysisId;
		create.response = { aisaCreateDispatched: true };
		currentChannel = {
			...before.channel,
			stepLog: dispatched,
			liveEffectFenceVersion: race === "fresh-run" ? 1 : 0,
		};
		currentRun = {
			...before.run,
			id: race === "fresh-run" ? "a0000000-0000-4000-8000-000000000004" : runId,
			seq: race === "fresh-run" ? 2 : 1,
			aisaAnalysisId: analysisId,
			stepLog: dispatched,
		};
		resume();
		const response = await request;
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "AISA_FINALIZATION_PENDING" },
		});
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
		expect(auditCreate).not.toHaveBeenCalled();
	});
	it("deletes a zero-resource managed ERROR only after confirming both current logs contain no CREATE dispatch", async () => {
		const { channel, run } = uncreatedError();
		const preflight = run.stepLog[0];
		if (!preflight) throw new Error("missing CREATE fixture");
		preflight.status = "FAILED";
		preflight.startedAt = "2026-11-07T00:00:00Z";
		findUnique.mockResolvedValueOnce(channel);
		latestRun.mockResolvedValueOnce(run);
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(200);
		expect(channelDeleteMany).toHaveBeenCalledTimes(1);
		expect(update).not.toHaveBeenCalled();
		const queries = lockRows.mock.calls.map(([strings]) => strings.join("?"));
		expect(queries[0]).toMatch(/LiveChannel.*FOR UPDATE/);
		expect(queries[1]).toMatch(/LiveChannelRun.*FOR UPDATE/);
		expect(lockRows.mock.invocationCallOrder[1]).toBeLessThan(
			lockedRun.mock.invocationCallOrder[0] ?? 0,
		);
		expect(lockedRun.mock.invocationCallOrder[0]).toBeLessThan(
			vmafDeleteMany.mock.invocationCallOrder[0] ?? 0,
		);
	});
	it.each([
		"ERROR",
		"CREATED",
	])("deletes a channel-only POST %s with no run and no provider CREATE dispatch", async (status) => {
		// POST commits the channel before enqueueing. Queue failure marks ERROR;
		// no worker reached ensureCurrentRun, so there is no run/proof to consult.
		const { channel } = uncreatedError();
		findUnique.mockResolvedValueOnce({
			...channel,
			status,
			error:
				status === "ERROR" ? "Enqueue failed — start the channel again" : null,
		});
		lockedRun.mockResolvedValueOnce(null);
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(200);
		expect(lockedRun).toHaveBeenCalledWith({
			where: { liveChannelId: CHANNEL_ID },
			orderBy: { seq: "desc" },
		});
		expect(channelDeleteMany).toHaveBeenCalledTimes(1);
		expect(update).not.toHaveBeenCalled();
	});
	it.each([
		"CREATE-dispatch",
		"encoding-id",
		"partial-log",
		"unknown-log",
	])("retains channel-only ERROR with unsafe or unknown ownership: %s", async (unsafe) => {
		const { channel } = uncreatedError();
		const create = channel.stepLog[0];
		if (!create) throw new Error("missing CREATE fixture");
		if (unsafe === "CREATE-dispatch")
			create.response = { aisaCreateDispatched: true };
		if (unsafe === "partial-log") channel.stepLog.pop();
		findUnique.mockResolvedValueOnce({
			...channel,
			...(unsafe === "encoding-id" ? { bitmovinEncodingId: analysisId } : {}),
			...(unsafe === "unknown-log" ? { stepLog: "invalid" } : {}),
		});
		lockedRun.mockResolvedValueOnce(null);
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(409);
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it.each([
		"channel-dispatch",
		"run-dispatch",
		"channel-start-dispatch",
		"run-start-dispatch",
		"cancel-pending",
		"channel-encoding-identity-gap",
		"channel-partial-log",
		"run-partial-log",
		"analysis-identity-gap",
		"encoding-identity-mismatch",
		"missing-run",
	])("retains an unproved managed ERROR: %s", async (unsafe) => {
		const { channel, run } = uncreatedError();
		const channelCreate = channel.stepLog[0];
		const runCreate = run.stepLog[0];
		if (!channelCreate || !runCreate) throw new Error("missing CREATE fixture");
		if (unsafe === "missing-run")
			channelCreate.response = { aisaCreateDispatched: true };
		if (unsafe === "channel-dispatch")
			channelCreate.response = { aisaCreateDispatched: true };
		if (unsafe === "run-dispatch")
			runCreate.response = { aisaCreateDispatched: true };
		const channelStart = channel.stepLog[2];
		const runStart = run.stepLog[2];
		if (!channelStart || !runStart) throw new Error("missing START fixture");
		if (unsafe === "channel-start-dispatch")
			channelStart.response = { aisaStartDispatched: true };
		if (unsafe === "run-start-dispatch")
			runStart.response = { aisaStartDispatched: true };
		if (unsafe === "cancel-pending") run.cancelRequested = true;
		if (unsafe === "channel-partial-log") channel.stepLog.pop();
		if (unsafe === "run-partial-log") run.stepLog.pop();
		findUnique.mockResolvedValueOnce({
			...channel,
			...(unsafe === "channel-encoding-identity-gap"
				? { bitmovinEncodingId: "a0000000-0000-4000-8000-000000000003" }
				: {}),
		});
		latestRun.mockResolvedValueOnce({
			...run,
			...(unsafe === "analysis-identity-gap"
				? { aisaAnalysisId: analysisId }
				: {}),
			...(unsafe === "encoding-identity-mismatch"
				? { bitmovinEncodingId: "a0000000-0000-4000-8000-000000000003" }
				: {}),
		});
		if (unsafe === "missing-run") lockedRun.mockResolvedValueOnce(null);
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(409);
		expect(vmafDeleteMany).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it.each([
		"CREATE_NOT_DISPATCHED",
		"BOUND_CREATED_NOT_STARTED",
		"ambiguous",
	])("requires the exact never-started cancellation proof for deletion: %s", async (basis) => {
		const runId = "a0000000-0000-4000-8000-000000000001";
		const analysisId = "a0000000-0000-4000-8000-000000000002";
		const encodingId = "a0000000-0000-4000-8000-000000000003";
		const stepLog = initStepLog([
			{
				step: "analysis",
				kind: "CREATE_AISA_LIVE_ANALYSIS",
				payload: {},
				refs: {},
			},
			{
				step: "encoding",
				kind: "RESOLVE_AISA_LIVE_ENCODING",
				payload: {},
				refs: { analysisId: "analysis" },
			},
			{
				step: "start",
				kind: "START_AISA_LIVE_ANALYSIS",
				payload: {},
				refs: { analysisId: "analysis", encodingId: "encoding" },
			},
			{
				step: "await:running",
				kind: "AWAIT_LIVE_RUNNING",
				payload: {},
				refs: { analysisId: "analysis", encodingId: "encoding" },
			},
		]);
		const bound = basis === "BOUND_CREATED_NOT_STARTED";
		for (const entry of stepLog) {
			if (
				bound &&
				["CREATE_AISA_LIVE_ANALYSIS", "RESOLVE_AISA_LIVE_ENCODING"].includes(
					entry.kind,
				)
			) {
				entry.status = "DONE";
				entry.resourceId =
					entry.kind === "CREATE_AISA_LIVE_ANALYSIS" ? analysisId : encodingId;
			}
			if (basis === "ambiguous" && entry.kind === "CREATE_AISA_LIVE_ANALYSIS")
				entry.response = { aisaCreateDispatched: true };
		}
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "STOPPED",
			bitmovinAccountId: "account",
			plan: { start: { aiSceneAnalysisLive: {} } },
			stepLog,
			bitmovinEncodingId: bound ? encodingId : null,
			encoderStoppedConfirmedFor: bound ? encodingId : null,
		});
		latestRun.mockResolvedValueOnce({
			id: runId,
			stepLog,
			aisaAnalysisId: bound ? analysisId : null,
			bitmovinEncodingId: bound ? encodingId : null,
			aisaStatus: bound ? "CREATED" : null,
			providerStatus: bound ? "CREATED" : null,
			encoderStoppedConfirmedFor: bound ? encodingId : null,
			aisaFinalization: {
				kind: "NEVER_STARTED",
				basis: bound ? basis : "CREATE_NOT_DISPATCHED",
				runId,
				observedAt: "2026-11-07T00:00:00Z",
				...(bound
					? {
							analysisId,
							encodingId,
							analysisStatus: "CREATED",
							encodingStatus: "CREATED",
						}
					: {}),
			},
		});
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(basis === "ambiguous" ? 409 : 200);
		expect(channelDeleteMany).toHaveBeenCalledTimes(
			basis === "ambiguous" ? 0 : 1,
		);
	});
	it("retains a managed run whose Encoding ended before Analysis finalization was confirmed", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "STOPPED",
			bitmovinAccountId: "account",
			plan: {
				start: { aiSceneAnalysisLive: { preset: "AISA_PREVIEW_MANAGED" } },
			},
		});
		latestRun.mockResolvedValueOnce({
			aisaAnalysisId: "analysis-1",
			bitmovinEncodingId: "encoding-1",
			aisaStatus: "RUNNING",
			providerStatus: "FINISHED",
		});
		const response = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(response.status).toBe(409);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it("400s a non-uuid id before touching the DB", async () => {
		const res = await DELETE(delReq(), ctx("nope"));
		expect(res.status).toBe(400);
		expect(findUnique).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	it("404s a missing channel", async () => {
		findUnique.mockResolvedValueOnce(null);
		const res = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(res.status).toBe(404);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	it("keeps an active run when the channel has already lost its primary", async () => {
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			status: "ERROR",
			bitmovinEncodingId: null,
			stepLog: [],
			plan: {},
		});
		lockedRun.mockResolvedValue({
			id: "run",
			status: "RUNNING",
			bitmovinEncodingId: "still-active",
			stepLog: [],
		});
		expect((await DELETE(delReq(), ctx(CHANNEL_ID))).status).toBe(409);
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});
	it.each([
		"PROVISIONING",
		"RUNNING",
		"STOPPING",
	])("409s a non-terminal channel (%s) without deleting", async (status) => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status,
			bitmovinAccountId: null,
		});
		const res = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(res.status).toBe(409);
		expect($transaction).not.toHaveBeenCalled();
		expect(channelDeleteMany).not.toHaveBeenCalled();
	});

	it.each([
		"CREATED",
		"STOPPED",
		"ERROR",
	])("deletes a terminal channel (%s) and cascades its live VMAF jobs", async (status) => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status,
			bitmovinAccountId: null,
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 1 });
		const res = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ id: CHANNEL_ID, deleted: true });
		// LIVE VmafJobs link via params.liveChannelId (JSON path, no FK) — deleted
		// FIRST; the status-guarded channel delete follows; FeederSessions +
		// LiveHeartbeats cascade by FK.
		// Status-FILTERED, never bare: it must match the guard that ran a line
		// earlier, or a PENDING report gets deleted out from under the scorer while
		// DELETE /api/vmaf-jobs/{id} answers 409 for the same row.
		expect(vmafDeleteMany).toHaveBeenCalledWith({
			where: {
				params: { path: ["liveChannelId"], equals: CHANNEL_ID },
				status: { in: ["FINISHED", "ERROR"] },
			},
		});
		expect(channelDeleteMany).toHaveBeenCalledWith({
			where: {
				id: CHANNEL_ID,
				status: { notIn: ["PROVISIONING", "RUNNING", "STOPPING"] },
			},
		});
		expect($transaction).toHaveBeenCalledTimes(1);
	});

	it("rolls back and 409s when the row races out of a terminal state (guarded delete hits 0 rows)", async () => {
		// findUnique sees a terminal row, but between the read and the atomic
		// deleteMany the channel left the terminal set (e.g. /actions claimed
		// CREATED|ERROR→PROVISIONING concurrently): the guard matches 0 rows → the
		// whole tx rolls back, so dependents are NOT left deleted.
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "ERROR",
			bitmovinAccountId: null,
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 1 });
		channelDeleteMany.mockResolvedValueOnce({ count: 0 });
		const res = await DELETE(delReq(), ctx(CHANNEL_ID));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: expect.stringMatching(/changed state/i),
		});
		expect(auditCreate).not.toHaveBeenCalled();
	});

	it("writes an audit record with the cascade count", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			status: "STOPPED",
			bitmovinAccountId: "00000000-0000-4000-8000-00000000000a",
		});
		vmafDeleteMany.mockResolvedValueOnce({ count: 2 });
		await DELETE(delReq(), ctx(CHANNEL_ID));
		const arg = auditCreate.mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect(arg.data).toMatchObject({
			method: "DELETE",
			path: `/api/live-channels/${CHANNEL_ID}`,
			statusCode: 200,
		});
		expect(arg.data.response).toMatchObject({ deletedVmafJobs: 2 });
	});
});

/**
 *  — the runtime cap against the program it backstops.
 * `program-schedule.ts` sets the precedence: "the STOP row is the intended
 * end; `maxRunMinutes` is the backstop". A backstop that lands FIRST is the
 * misconfiguration, and until now the PATCH accepted any 1…10080 without ever
 * looking at the channel's own programEndAt.
 */
describe("PATCH /api/live-channels/[id] — the cap against the program window", () => {
	const CREATED_AT = new Date("2026-09-01T12:00:00.000Z");

	function patchReq(body: unknown) {
		return new Request(`http://test/api/live-channels/${CHANNEL_ID}`, {
			method: "PATCH",
			body: JSON.stringify(body),
		});
	}

	beforeEach(() => {
		lockedChannel.mockImplementation((args) => findUnique(args));
		update.mockImplementation(
			async ({ data }: { data: { maxRunMinutes: number | null } }) => ({
				id: CHANNEL_ID,
				maxRunMinutes: data.maxRunMinutes,
			}),
		);
	});

	it.each([
		"LIVE_STANDARD",
		"LIVE_LOWER_LATENCY",
	])("updates a running %s channel's viewing URLs without touching the encoder plan, and rejects stale edits", async (presetConfiguration) => {
		const plan = JSON.parse(
			readFileSync(
				join(
					__dirname,
					"../../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
				),
				"utf8",
			),
		);
		plan.renditions[0].presetConfiguration = presetConfiguration;
		const next =
			presetConfiguration === "LIVE_STANDARD"
				? {}
				: {
						hls: "https://view.example.com/updated.m3u8",
						dash: "https://view.example.com/updated.mpd",
					};
		const originPlayback = { hls: "https://view.example.com/master.m3u8" };
		const row = {
			id: CHANNEL_ID,
			origin: "MANAGED",
			status: "RUNNING",
			plan,
			originPlayback,
			runs: [],
		};
		lockedChannel.mockResolvedValue(row);
		const edit = (previousOriginPlayback: Record<string, string>) =>
			PATCH(
				patchReq({ originPlayback: next, previousOriginPlayback }),
				ctx(CHANNEL_ID),
			);
		expect((await edit({})).status).toBe(409);
		expect(update).not.toHaveBeenCalled();
		update.mockResolvedValueOnce({ id: CHANNEL_ID, originPlayback: next });
		expect((await edit(originPlayback)).status).toBe(200);
		expect(update).toHaveBeenCalledWith({
			where: { id: CHANNEL_ID },
			data: { originPlayback: next },
			select: { id: true, originPlayback: true },
		});
		expect(JSON.stringify(auditCreate.mock.calls)).not.toContain(
			"view.example.com",
		);
		expect(getLiveChannelQueue).not.toHaveBeenCalled();
	});

	it("refuses signed and publishing URLs before opening a transaction", async () => {
		for (const url of [
			"https://origin.example.com/foo?sig=secret",
			"https://publish.example.com/ingest/publishing-secret-0123456789abcdef/Streams(video-1500K)",
		]) {
			const response = await PATCH(
				patchReq({ previousOriginPlayback: {}, originPlayback: { hls: url } }),
				ctx(CHANNEL_ID),
			);
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain("secret");
		}
		expect($transaction).not.toHaveBeenCalled();
		expect(auditCreate).not.toHaveBeenCalled();
	});

	it("hides a runtime-cap edit when only the airing retains an Analysis binding", async () => {
		const row = {
			id: CHANNEL_ID,
			origin: "MANAGED",
			plan: {},
			runs: [{ aisaStatus: "RUNNING" }],
			programEndAt: null,
		};
		findUnique.mockResolvedValue(row);
		lockedChannel.mockResolvedValue(row);
		vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "false");
		try {
			expect(
				(await PATCH(patchReq({ maxRunMinutes: 1 }), ctx(CHANNEL_ID))).status,
			).toBe(404);
			expect(update).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("refuses a cap that would stop the channel before its program ends", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: new Date("2026-09-01T13:00:00.000Z"),
			runningSince: null,
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: 30 }), ctx(CHANNEL_ID));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({
			error:
				"maxRunMinutes=30 ends the run by 2026-09-01T12:30:00.000Z; the program end at 2026-09-01T13:00:00.000Z is after that",
		});
		expect(update).not.toHaveBeenCalled();
	});

	/**
	 * The boundary, in THIS suite. Core and the create/arm routes each pin the
	 * inclusive/exclusive edge of `programEndBeyondRunWindow`, and a reviewer's
	 * `<` → `<=` flip died in all three — but not here, because every arm above
	 * sits strictly to one side of the bound. A suite that cannot see the edge
	 * of the rule it exercises is a suite that will pass through the day the
	 * edge moves.
	 *
	 * 12:00 + 60 min lands exactly on a 13:00 program end. Refused: at that
	 * instant the sweep is stopping the channel, so the program does not get
	 * its last moment either way.
	 */
	it("refuses a cap whose deadline lands EXACTLY on programEndAt", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: new Date("2026-09-01T13:00:00.000Z"),
			runningSince: null,
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: 60 }), ctx(CHANNEL_ID));
		expect(res.status).toBe(422);
		// The WHOLE sentence, like the create route's boundary arm: a substring
		// on the knob name alone cannot tell this message from any other refusal
		// the same knob could produce.
		expect(await res.json()).toEqual({
			error:
				"maxRunMinutes=60 ends the run by 2026-09-01T13:00:00.000Z; the program end at 2026-09-01T13:00:00.000Z is after that",
			details: { code: "LIVE_CHANNEL_RUNTIME_CAP_BEFORE_PROGRAM_END" },
		});
		expect(update).not.toHaveBeenCalled();
	});

	it("accepts a cap one minute past the program end — the other side of that edge", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: new Date("2026-09-01T13:00:00.000Z"),
			runningSince: null,
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: 61 }), ctx(CHANNEL_ID));
		expect(res.status).toBe(200);
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({ data: { maxRunMinutes: 61 } }),
		);
	});

	it("accepts a cap that outlives the program, measured from runningSince", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: new Date("2026-09-01T13:00:00.000Z"),
			// Running from 12:30, so a 40-minute cap reaches 13:10.
			runningSince: new Date("2026-09-01T12:30:00.000Z"),
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: 40 }), ctx(CHANNEL_ID));
		expect(res.status).toBe(200);
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({ data: { maxRunMinutes: 40 } }),
		);
	});

	it("clearing the cap is never refused — null removes the backstop, it cannot cut a program short", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: new Date("2027-01-01T00:00:00.000Z"),
			runningSince: null,
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: null }), ctx(CHANNEL_ID));
		expect(res.status).toBe(200);
	});

	it("a channel with no scheduled program accepts any cap", async () => {
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			bitmovinAccountId: null,
			programEndAt: null,
			runningSince: null,
			createdAt: CREATED_AT,
		});
		const res = await PATCH(patchReq({ maxRunMinutes: 1 }), ctx(CHANNEL_ID));
		expect(res.status).toBe(200);
	});
});

it("selects the durable cancellation flag for the detail UI", async () => {
	findUnique.mockResolvedValue({
		id: CHANNEL_ID,
		status: "STOPPING",
		liveEffectFenceVersion: 4,
		plan: {},
		stepLog: [],
		runs: [
			{ id: "run-cancel", seq: 1, status: "STOPPING", cancelRequested: true },
		],
	});
	const response = await GET(
		new Request("http://test/api/live-channels/channel-cancel"),
		{ params: Promise.resolve({ id: CHANNEL_ID }) },
	);
	expect(response.status).toBe(200);
	expect((await response.json()).currentRun.cancelRequested).toBe(true);
	expect(
		findUnique.mock.calls[0]?.[0].include.runs.select.cancelRequested,
	).toBe(true);
});

it("offers an actionable archive Stop revision for a running managed probe with no primary", async () => {
	const accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const encoderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	findUnique.mockResolvedValueOnce({
		id: CHANNEL_ID,
		origin: "MANAGED",
		purpose: "PROBE",
		status: "RUNNING",
		bitmovinAccountId: accountId,
		bitmovinEncodingId: null,
		liveEffectFenceVersion: 3,
		plan: { bitmovin: { accountId } },
		stepLog: [],
		runs: [
			{
				id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				seq: 1,
				status: "RUNNING",
				bitmovinEncodingId: null,
				previousProviderEncodingIds: [encoderId],
				stepLog: [],
			},
		],
	});
	const response = await GET(new Request("http://test"), ctx(CHANNEL_ID));
	expect(
		findUnique.mock.calls[0]?.[0].include.runs.select
			.encoderStoppedConfirmedFor,
	).toBe(true);
	expect(response.status).toBe(200);
	expect((await response.json()).archivedStopRevision).toMatch(
		/^[0-9a-f]{64}$/,
	);
});
