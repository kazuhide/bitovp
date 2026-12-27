import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveChannelPlanSchema, verificationRequestSha256 } from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
const update = vi.fn();
const updateMany = vi.fn();
const findMany = vi.fn();
const scheduleCreateMany = vi.fn<
	(args: { data: Record<string, unknown>[] }) => Promise<{ count: number }>
>(async () => ({ count: 0 }));
const scheduleFindMany = vi.fn(async () => []);
const getAccount = vi.fn();
const keyScope = {
	organizationId: "org",
	resourceScopeVersion: "00000000-0000-4000-8000-0000000000cd",
};
const keyAccount = vi.fn(async () => keyScope);
const reservationGet = vi.fn();
vi.mock("@/lib/server/bitmovin", () => ({
	bitmovinClientFromBinding: () => ({
		encoding: { live: { streamKeys: { get: reservationGet } } },
	}),
}));
const aisaOwnerId = "00000000-0000-4000-8000-0000000000a2";
const queueAdd = vi.fn();
// review-223 F4: the slate credential is checked at CREATION (422), not
// discovered broken at registration time.
const credFindUnique = vi.fn(async () => ({ provider: "AWS_S3" }));

// The creation is transactional : a channel with half its
// schedule rows would fire a START with no STOP. The tx double hands the
// callback the same delegates so assertions see every write.
const presetFindFirst = vi.fn();
const presetCreate = vi.fn();
/**
 * open alerts for the whole page come from ONE grouped read. The
 * default is an empty grouping — "looked, found none" — so every pre-existing
 * GET test keeps meaning what it meant.
 */
const alertGroupBy = vi.fn<
	(
		args: unknown,
	) => Promise<{ liveChannelId: string; _count: { _all: number } }[]>
>(async () => []);
/**
 * the newest run per channel is a separate BOUNDED statement
 * (`latestRunsFor`), not a nested `runs: { take: 1 }` on the channel query —
 * Prisma pushes no limit into that one, so it read every airing of every
 * channel on the page. The default is "no channel has run", which is what the
 * projection tests want; the health cases seed it explicitly.
 */
const queryRaw = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
// EV-01: the verification-key pre-check. Default null — "no row carries the
// key" — so every pre-existing case keeps meaning what it meant.
const findUnique = vi.fn(async (_args: unknown): Promise<unknown> => null);
const createRequests = new Map<
	string,
	{ requestSha256: string; resourceId: string }
>();
const createRequestFindFirst = vi.fn(
	async ({ where }: { where: { kind: string; requestKey: string } }) =>
		createRequests.get(`${where.kind}:${where.requestKey}`) ?? null,
);
const createRequestCreate = vi.fn(
	async ({
		data,
	}: {
		data: {
			kind: string;
			requestKey: string;
			requestSha256: string;
			resourceId: string;
		};
	}) => {
		const key = `${data.kind}:${data.requestKey}`;
		if (createRequests.has(key))
			throw {
				code: "P2002",
				meta: { target: null },
			};
		createRequests.set(key, {
			requestSha256: data.requestSha256,
			resourceId: data.resourceId,
		});
		return data;
	},
);
const prismaMock = {
	bitmovinAccount: { findUnique: keyAccount },
	createRequest: {
		findFirst: createRequestFindFirst,
		create: createRequestCreate,
	},
	liveChannel: { create, update, updateMany, findMany, findUnique },
	$queryRaw: queryRaw,
	preset: { findFirst: presetFindFirst, create: presetCreate },
	liveSchedule: { createMany: scheduleCreateMany, findMany: scheduleFindMany },
	alertEvent: { groupBy: alertGroupBy },
	credential: {
		findUnique: credFindUnique,
		findMany: vi.fn(
			async (): Promise<{ id: string; provider: string }[]> => [],
		),
	},
	$transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
		fn(prismaMock),
	),
	auditLog: { create: vi.fn(async () => ({})) },
};

let verifiedUserSession = false;
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: {
			organizationId: "org",
			actor: `user:${aisaOwnerId}`,
			actorUserId: aisaOwnerId,
			effectiveUserId: aisaOwnerId,
			role: "ADMIN",
			actorRole: "ADMIN",
			isImpersonating: false,
			payload: verifiedUserSession ? { mode: "users" } : undefined,
		},
		prisma: prismaMock,
		bitmovinAccounts: {
			get: getAccount,
			revealForEncoding: async () => keyScope,
		},
		// : rail 3b's resolver. These five route tests are the
		// ones whose route reaches `submitterValidationOptions`, which now
		// REQUIRES it — the other ~85 context mocks in this app are
		// untouched because their routes never ask. An empty set is the
		// honest default here: "looked, found none", which is what a
		// deployment with no MSL credentials returns.
		credentials: {
			publishingAuthCredentialIds: async () => new Set<string>(),
		},
	}),
}));

vi.mock("@/lib/server/queue", () => ({
	getLiveChannelQueue: () => ({ add: queueAdd }),
}));

/**
 * the arm-time SEAL for derived FEEDER rows. This route is the ONLY
 * door that creates them (`liveScheduleArmSchema` refuses a manual arm), so it
 * is the only place an arm-time seal can be taken.
 */
const sealSourceIdentity = vi.fn();
vi.mock("@/lib/server/storage", () => ({
	sealSourceIdentity: (...args: unknown[]) => sealSourceIdentity(...args),
}));

import { POST as savePreset } from "@/app/api/presets/route";
import { ACTOR_HEADER } from "@/lib/auth/api-token-gate";
import { GET, POST } from "./route";

const fixturePath = join(
	__dirname,
	"../../../../../../packages/core/src/live/__fixtures__/live-zixi.plan.json",
);
const plan = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<
	string,
	unknown
>;
const ACCOUNT_ID = "00000000-0000-4000-8000-00000000000a";
const CHANNEL_ID = "00000000-0000-4000-8000-0000000000bb";
const PRESET_ID = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";

function withAccount(base: Record<string, unknown> = plan) {
	return {
		...base,
		bitmovin: { ...(base.bitmovin as object), accountId: ACCOUNT_ID },
	};
}

function rtmpPlanFixture() {
	return JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
}

function moqPlan(kind: "FMP4" | "CMAF" = "FMP4"): Record<string, unknown> {
	const raw = rtmpPlanFixture();
	return withAccount({
		...raw,
		outputs: [
			{
				key: "relay",
				kind: "MOQ",
				credentialId: "00000000-0000-4000-8000-000000000002",
				name: "MoQ relay",
				trackNamespace: ["interop", "event-20261117"],
				draftVersion: "DRAFT_18",
			},
		],
		liveManifests: [],
		start: { ...raw.start, encodingOption: "CUSTOM" },
		muxings: raw.muxings.map(
			(muxing: { destination: object; streamKey: string }) => ({
				...muxing,
				kind,
				segmentLength: kind === "CMAF" ? 0.5 : 1,
				...(kind === "CMAF" && muxing.streamKey !== "a128"
					? { framesPerCmafChunk: 3 }
					: {}),
				destination: { ...muxing.destination, outputKey: "relay" },
			}),
		),
	});
}

function managedAisaPlan() {
	return {
		planVersion: 1,
		name: "Integrated AISA channel",
		bitmovin: {
			accountId: ACCOUNT_ID,
			cloudRegion: "GOOGLE_EUROPE_WEST_1",
			encoderVersion: "STABLE",
		},
		liveInput: { key: "main", kind: "RTMP" },
		outputs: [],
		ingest: [],
		renditions: [],
		muxings: [],
		liveManifests: [],
		start: {
			streamKey: "synthetickey",
			aiSceneAnalysisLive: {
				preset: "AISA_PREVIEW_MANAGED",
				outputId: "cccccccc-cccc-4ccc-accc-cccccccccccc",
				recordingPath: "channel/recording",
				analysisPath: "channel/analysis",
			},
		},
	};
}

const verifiedActor = "user:" + aisaOwnerId;
function postRequest(
	body: unknown,
	actor: string | null = verifiedActor,
): Request {
	return new Request("http://test/api/live-channels", {
		method: "POST",
		headers: actor ? { [ACTOR_HEADER]: actor } : {},
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	verifiedUserSession = false;
	vi.clearAllMocks();
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW_USER_ID", aisaOwnerId);
	createRequests.clear();
	queryRaw.mockReset().mockImplementation(async () => []);
	update.mockImplementation(async () => ({}));
	updateMany.mockImplementation(async () => ({ count: 1 }));
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	getAccount.mockResolvedValue({ id: ACCOUNT_ID });
	// The HEALTHIEST default: every source is there and names a version.
	sealSourceIdentity.mockImplementation(
		async (_ctx: unknown, _cred: string, _bucket: string, key: string) => ({
			ok: true,
			identity: { etag: `"etag-of-${key}"`, size: key.length },
		}),
	);
	create.mockImplementation(async ({ data }) => ({
		id: CHANNEL_ID,
		name: data.name,
		status: data.status,
		// The route's create SELECT carries the derived slot (review-223 F8);
		// the double echoes what a projected row would.
		programStartAt: data.programStartAt ?? null,
		programEndAt: data.programEndAt ?? null,
		maxRunMinutes: data.maxRunMinutes ?? null,
	}));
});

afterEach(() => {
	vi.unstubAllEnvs();
});

function assignedPlan(...keys: string[]) {
	const raw = rtmpPlanFixture();
	return withAccount({
		...raw,
		liveInput: {
			kind: "REDUNDANT_RTMP",
			key: "main",
			name: "fixed",
			staticIngestPoints: keys.map((streamKeyId, i) => ({
				name: i ? "backup" : "primary",
				streamKeyConfiguration: { type: "ASSIGN", streamKeyId },
			})),
		},
		start: { ...raw.start, streamKey: "autoprimary" },
	});
}
describe("reserved ingress create admission", () => {
	it("rejects duplicate UUID spellings before the first lookup", async () => {
		const response = await POST(
			postRequest({ plan: assignedPlan(PRESET_ID, PRESET_ID.toUpperCase()) }),
		);
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			details: { code: "LIVE_STREAM_KEY_DUPLICATE" },
		});
		expect(reservationGet).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		[
			409,
			"LIVE_STREAM_KEY_IN_USE",
			{
				type: "RESERVED",
				status: "ASSIGNED",
				assignedEncodingId: "other-encoder",
			},
		],
		[
			409,
			"LIVE_STREAM_KEY_RESELECT",
			{ type: "TEMPORARY", status: "UNASSIGNED" },
		],
		[
			503,
			"LIVE_STREAM_KEY_CHECK_PENDING",
			{
				type: "RESERVED",
				status: "UNASSIGNED",
				assignedIngestPointId: "stranded",
			},
		],
	] as const)("refuses the entire pair when the second reservation reports %s %s", async (status, code, metadata) => {
		reservationGet
			.mockResolvedValueOnce({
				id: CHANNEL_ID,
				type: "RESERVED",
				status: "UNASSIGNED",
			})
			.mockResolvedValueOnce({
				id: PRESET_ID,
				...metadata,
				streamKey: "synthetic-secret",
			});
		queryRaw.mockResolvedValueOnce([{ id: ACCOUNT_ID }]);
		const response = await POST(
			postRequest({ plan: assignedPlan(CHANNEL_ID, PRESET_ID) }),
		);
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ error: code, details: { code } });
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		expect(scheduleCreateMany).not.toHaveBeenCalled();
		expect(createRequestCreate).not.toHaveBeenCalled();
	});
	it("reports a transaction timeout as pending before any reservation write", async () => {
		reservationGet.mockResolvedValueOnce({
			id: PRESET_ID,
			type: "RESERVED",
			status: "UNASSIGNED",
		});
		prismaMock.$transaction.mockRejectedValueOnce({ code: "P2028" });
		const response = await POST(postRequest({ plan: assignedPlan(PRESET_ID) }));
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			details: { code: "LIVE_STREAM_KEY_CHECK_PENDING" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("holds the request when a local reservation lock times out", async () => {
		reservationGet.mockResolvedValueOnce({
			id: PRESET_ID,
			type: "RESERVED",
			status: "UNASSIGNED",
		});
		queryRaw
			.mockResolvedValueOnce([{ id: ACCOUNT_ID }])
			.mockRejectedValueOnce(new Error("lock timeout"));
		const response = await POST(postRequest({ plan: assignedPlan(PRESET_ID) }));
		expect(response.status).toBe(503);
		expect(queryRaw).toHaveBeenCalledTimes(2);
		expect(await response.json()).toMatchObject({
			details: { code: "LIVE_STREAM_KEY_CHECK_PENDING" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
});

describe("POST /api/live-channels", () => {
	it("stores origin viewing URLs outside the immutable encoder plan and provisioning operations", async () => {
		for (const hls of [
			"https://publish.example.com/ingest/publishing-secret-0123456789abcdef",
			"https://origin.example/live/publishing-secret.isml",
			"https://origin.example/live/publishing-secret%252Eisml%2FStreams(video-1500K)",
		]) {
			const invalid = await POST(
				postRequest({ plan: { ...withAccount(), originPlayback: { hls } } }),
			);
			expect(invalid.status).toBe(400);
			expect(await invalid.text()).not.toContain("publishing-secret");
		}
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		const originPlayback = { hls: "https://view.example.com/playlist.m3u8" };
		const res = await POST(
			postRequest({ plan: { ...withAccount(), originPlayback } }),
		);
		expect(res.status).toBe(201);
		const data = create.mock.calls[0]?.[0].data;
		expect(data.originPlayback).toEqual(originPlayback);
		expect(data.plan).not.toHaveProperty("originPlayback");
		expect(JSON.stringify(data.stepLog)).not.toContain("view.example.com");
	});
	it("persists and enqueues an MoQ-only expert plan with vault references", async () => {
		prismaMock.credential.findMany.mockResolvedValueOnce([
			{
				id: "00000000-0000-4000-8000-000000000002",
				provider: "MOQ",
			},
		]);
		const candidate = moqPlan();
		const response = await POST(postRequest({ plan: candidate }));
		expect(response.status).toBe(201);
		const data = create.mock.calls[0]?.[0].data;
		expect(data.plan.outputs).toEqual(candidate.outputs);
		expect(data.plan.liveManifests).toEqual([]);
		expect(
			data.stepLog.find(
				(step: { kind: string }) => step.kind === "CREATE_OUTPUT_MOQ",
			),
		).toMatchObject({
			kind: "CREATE_OUTPUT_MOQ",
			payload: {
				credentialId: "00000000-0000-4000-8000-000000000002",
				trackNamespace: ["interop", "event-20261117"],
				draftVersion: "DRAFT_18",
			},
		});
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it("saves and launches a CMAF MoQ template with its chunk settings", async () => {
		const candidate = moqPlan("CMAF");
		presetCreate.mockResolvedValueOnce({ id: PRESET_ID, revision: 1 });
		const saved = await savePreset(
			new Request("http://test/api/presets", {
				method: "POST",
				body: JSON.stringify({
					kind: "LIVE_PLAN",
					name: "CMAF MoQ",
					plan: candidate,
				}),
			}),
		);
		expect(saved.status).toBe(201);
		const persisted = presetCreate.mock.calls[0]?.[0].data;
		expect(persisted).toMatchObject({
			kind: "LIVE_PLAN",
			body: { muxings: candidate.muxings, liveManifests: [] },
		});

		presetFindFirst.mockResolvedValueOnce({ id: PRESET_ID });
		prismaMock.credential.findMany.mockResolvedValueOnce([
			{ id: "00000000-0000-4000-8000-000000000002", provider: "MOQ" },
		]);
		const response = await POST(
			postRequest({
				plan: persisted.body,
				presetId: PRESET_ID,
				presetRevision: 1,
			}),
		);
		expect(response.status).toBe(201);
		const data = create.mock.calls[0]?.[0].data;
		expect(data).toMatchObject({ presetId: PRESET_ID, presetRevision: 1 });
		expect(data.plan.muxings).toEqual(persisted.body.muxings);
		expect(
			data.stepLog.filter((step: { kind: string }) =>
				step.kind.startsWith("CREATE_MUXING_"),
			),
		).toEqual(
			["v1080", "v720", "v360", "a128"].map((key) =>
				expect.objectContaining({
					kind: "CREATE_MUXING_CMAF",
					payload: expect.objectContaining({
						segmentLength: 0.5,
						...(key !== "a128" ? { framesPerCmafChunk: 3 } : {}),
					}),
					refs: expect.objectContaining({
						outputId: "output:relay",
						streamId: `stream:${key}`,
					}),
				}),
			),
		);
		expect(data.stepLog).toContainEqual(
			expect.objectContaining({ kind: "START_LIVE_ENCODING" }),
		);
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it.each([
		"missing",
		"AWS_S3",
	])("rejects an MoQ credential unavailable as MOQ in this tenant (%s) before provisioning", async (provider) => {
		prismaMock.credential.findMany.mockResolvedValueOnce(
			provider === "missing"
				? []
				: [
						{
							id: "00000000-0000-4000-8000-000000000002",
							provider,
						},
					],
		);
		const response = await POST(postRequest({ plan: moqPlan() }));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			details: {
				issues: expect.arrayContaining([
					expect.objectContaining({ code: "LIVE_MOQ_CREDENTIAL_PROVIDER" }),
				]),
			},
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("persists the managed analysis lifecycle in the standard creation endpoint", async () => {
		vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
		const candidate = managedAisaPlan();
		const res = await POST(postRequest({ plan: candidate }));
		expect(res.status).toBe(201);
		const data = create.mock.calls[0]?.[0].data;
		expect(data.plan).toEqual(candidate);
		expect(data.stepLog.map((step: { kind: string }) => step.kind)).toEqual([
			"CREATE_AISA_LIVE_ANALYSIS",
			"RESOLVE_AISA_LIVE_ENCODING",
			"START_AISA_LIVE_ANALYSIS",
			"AWAIT_LIVE_RUNNING",
		]);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it("rejects managed creation with Preview disabled before writes or queueing", async () => {
		vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "false");
		const res = await POST(postRequest({ plan: managedAisaPlan() }));
		expect(res.status).toBe(404);
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("rejects managed scheduling before writes or queueing", async () => {
		vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
		const res = await POST(
			postRequest({
				plan: managedAisaPlan(),
				schedule: {
					streamUpAt: "2099-11-07T00:00:00Z",
					programStartAt: "2099-11-07T00:00:00Z",
					programEndAt: "2099-11-07T01:00:00Z",
				},
			}),
		);
		expect(res.status).toBe(400);
		expect((await res.json()).details.code).toBe("AISA_SCHEDULE_UNSUPPORTED");
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		{ regions: undefined },
		{ regions: [] },
	])("creates channels with omitted or empty fallbacks (%j) without an API field", async ({
		regions,
	}) => {
		const candidate = withAccount();
		Object.assign(candidate.bitmovin, { fallbackCloudRegions: regions });
		const response = await POST(postRequest({ plan: candidate }));
		expect(response.status).toBe(201);
		expect(
			create.mock.calls[0]?.[0].data.plan.bitmovin.fallbackCloudRegions,
		).toEqual(regions);
		const entries = create.mock.calls[0]?.[0].data.stepLog as {
			kind: string;
			payload: object;
		}[];
		expect(
			entries.find((entry) => entry.kind === "CREATE_ENCODING")?.payload,
		).not.toHaveProperty("fallbackCloudRegions");
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it.each([
		["AWS_US_WEST_2"],
		["AUTO"],
		["AWS_US_WEST_2", "AUTO"],
	])("rejects unsupported fallback regions %j before persistence or dispatch", async (...regions) => {
		const candidate = withAccount();
		Object.assign(candidate.bitmovin, {
			cloudRegion: "AWS_US_EAST_1",
			fallbackCloudRegions: regions,
		});
		const response = await POST(postRequest({ plan: candidate }));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			details: {
				issues: [expect.objectContaining({ code: "LIVE_FALLBACK_REGIONS" })],
			},
		});
		expect(prismaMock.$transaction).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(createRequestCreate).not.toHaveBeenCalled();
		expect(sealSourceIdentity).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it.each([
		["unknown level", 0, { level: "INVALID_LEVEL" }, "level"],
		["inherited function", 0, { level: "toString" }, "level"],
		["inherited object", 0, { level: "__proto__" }, "level"],
		["empty trellis", 0, { trellis: "" }, "trellis"],
		[
			"unknown preset",
			0,
			{ presetConfiguration: "INVALID_PRESET" },
			"presetConfiguration",
		],
		[
			"unknown color space",
			0,
			{ colorConfig: { colorSpace: "INVALID_COLOR_SPACE" } },
			"colorSpace",
		],
		[
			"unknown audio layout",
			1,
			{ channelLayout: "INVALID_LAYOUT" },
			"channelLayout",
		],
	] as const)("rejects %s before persisting or enqueueing", async (_name, index, patch, _field) => {
		const candidate: Record<string, unknown> = structuredClone(withAccount());
		const renditions = candidate.renditions as Record<string, unknown>[];
		Object.assign(renditions[index] as Record<string, unknown>, patch);
		const response = await POST(postRequest({ plan: candidate }));
		expect(response.status).toBe(400);
		expect(JSON.stringify(await response.json())).toContain("renditions");
		expect(create).not.toHaveBeenCalled();
		expect(createRequestCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it.each([
		"L4_1",
		"4.1",
	])("persists the recognized H264 level %s in canonical form", async (level) => {
		const candidate: Record<string, unknown> = structuredClone(withAccount());
		const renditions = candidate.renditions as Record<string, unknown>[];
		Object.assign(renditions[0] as Record<string, unknown>, { level });
		const response = await POST(postRequest({ plan: candidate }));
		expect(response.status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.plan.renditions[0].level).toBe(
			"L4_1",
		);
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it.each([
		"H264",
		"H265",
	] as const)("rejects unsupported %s codec settings before persisting or enqueueing", async (codec) => {
		for (const patch of [
			{ encodingMode: "TWO_PASS" },
			{
				burnInSrt: {
					inputKey: "subtitles",
					inputPath: "captions.srt",
					characterEncoding: "UTF_8",
				},
			},
		]) {
			const candidate: Record<string, unknown> = structuredClone(withAccount());
			const renditions = candidate.renditions as Record<string, unknown>[];
			delete (renditions[0] as Record<string, unknown>).level;
			Object.assign(renditions[0] as Record<string, unknown>, { codec }, patch);
			const response = await POST(postRequest({ plan: candidate }));
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				details: {
					issues: expect.arrayContaining([
						expect.objectContaining({
							code: "LIVE_RENDITION_FEATURE_UNSUPPORTED",
							path: `renditions[0].${Object.keys(patch)[0]}`,
						}),
					]),
				},
			});
			expect(create).not.toHaveBeenCalled();
			expect(createRequestCreate).not.toHaveBeenCalled();
			expect(queueAdd).not.toHaveBeenCalled();
		}
	});

	it("refuses a BARE plan — the wrapper is required (API-USAGE.md)", async () => {
		/**
		 * The behavioural half of the doc's wrapper claim. `api-usage-doc.test.ts`
		 * pinned it as `route.toContain("plan: z.unknown")`, which review showed
		 * is blind to the widening it exists to catch: `z.unknown.optional`
		 * CONTAINS `z.unknown`, so a route widened to accept both a wrapper and
		 * a bare plan keeps that guard green. This one fails.
		 */
		const res = await POST(postRequest(withAccount()));
		expect(res.status).toBe(400);
	});

	it("rejects malformed plans with field details", async () => {
		const res = await POST(postRequest({ plan: { planVersion: 1 } }));
		expect(res.status).toBe(400);
		expect(create).not.toHaveBeenCalled();
	});

	it("rejects a per-segment random token in a directly submitted fMP4 init template", async () => {
		const candidate = rtmpPlanFixture();
		const muxing = (candidate.muxings as Record<string, unknown>[])[0];
		if (muxing?.kind !== "FMP4") throw new Error("Missing fMP4 muxing");
		muxing.initSegmentNameTemplate = "init_{segment_rand_chars:8}.mp4";
		const response = await POST(postRequest({ plan: withAccount(candidate) }));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: "Validation failed",
			details: {
				fieldErrors: { muxings: [expect.stringContaining("{rand_chars:n}")] },
			},
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("rejects unknown plan keys (strict schema)", async () => {
		const res = await POST(
			postRequest({ plan: { ...withAccount(), surprise: true } }),
		);
		expect(res.status).toBe(400);
	});

	it("rejects plans failing error-level validator rails", async () => {
		const railBroken = structuredClone(withAccount()) as unknown as {
			muxings: { destination?: unknown }[];
		};
		// Live muxings must carry a destination — LIVE_MUXING_NO_DESTINATION.
		delete railBroken.muxings[0]?.destination;
		const res = await POST(postRequest({ plan: railBroken }));
		expect(res.status).toBe(400);
		const body = (await res.json()) as {
			details: { issues: { code: string }[] };
		};
		expect(
			body.details.issues.some((i) => i.code === "LIVE_MUXING_NO_DESTINATION"),
		).toBe(true);
		expect(create).not.toHaveBeenCalled();
	});

	it("rejects plans without a bitmovin account id", async () => {
		const res = await POST(postRequest({ plan }));
		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/accountId/);
	});

	it("rejects when the bitmovin account does not exist", async () => {
		getAccount.mockResolvedValueOnce(null);
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(400);
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("stamps template provenance when both fields arrive (ledger #109 PR4)", async () => {
		presetFindFirst.mockResolvedValueOnce({ id: PRESET_ID });
		const res = await POST(
			postRequest({
				plan: withAccount(),
				presetId: PRESET_ID,
				presetRevision: 5,
			}),
		);
		expect(res.status).toBe(201);
		expect(presetFindFirst).toHaveBeenCalledWith({
			where: { id: PRESET_ID, kind: "LIVE_PLAN" },
			select: { id: true },
		});
		const data = create.mock.calls[0]?.[0]?.data as Record<string, unknown>;
		expect(data.presetId).toBe(PRESET_ID);
		expect(data.presetRevision).toBe(5);
	});

	it("writes NULL provenance for ad-hoc channels; 400s a lone presetId; 400s an unknown or JOB-kind template", async () => {
		let res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(201);
		expect(
			(create.mock.calls[0]?.[0]?.data as Record<string, unknown>).presetId,
		).toBeNull();
		expect(presetFindFirst).not.toHaveBeenCalled();

		vi.clearAllMocks();
		getAccount.mockResolvedValue({ defaults: {} });
		res = await POST(postRequest({ plan: withAccount(), presetId: PRESET_ID }));
		expect(res.status).toBe(400);
		expect(create).not.toHaveBeenCalled();

		// A FULL_PLAN id fails the LIVE_PLAN-scoped existence check — the
		// kinds are not interchangeable.
		presetFindFirst.mockResolvedValueOnce(null);
		res = await POST(
			postRequest({
				plan: withAccount(),
				presetId: PRESET_ID,
				presetRevision: 1,
			}),
		);
		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatch(/template/i);
		expect(create).not.toHaveBeenCalled();
	});

	it("persists the parsed plan and records confirmed provisioning before acceptance", async () => {
		queueAdd.mockImplementationOnce(async () => {
			expect(updateMany).not.toHaveBeenCalled();
		});
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(201);
		expect(await res.json()).not.toHaveProperty("initialProvisionQueuedAt");

		const data = create.mock.calls[0]?.[0]?.data as Record<string, unknown>;
		expect(data.status).toBe("CREATED");
		expect(data.bitmovinAccountId).toBe(ACCOUNT_ID);
		const stepLog = data.stepLog as {
			step: string;
			status: string;
			kind: string;
		}[];
		expect(stepLog.length).toBeGreaterThan(10);
		expect(stepLog.every((s) => s.status === "PENDING")).toBe(true);
		expect(stepLog.at(0)?.step).toBe("live-input:main");
		expect(stepLog.at(-1)?.kind).toBe("AWAIT_LIVE_RUNNING");

		expect(queueAdd).toHaveBeenCalledWith(
			"live-channel",
			{ liveChannelId: CHANNEL_ID, action: "provision" },
			expect.objectContaining({ jobId: CHANNEL_ID }),
		);
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: {
				id: CHANNEL_ID,
				status: "CREATED",
				liveEffectFenceVersion: 0,
				initialProvisionQueuedAt: null,
			},
			data: { initialProvisionQueuedAt: expect.any(Date) },
		});
	});

	it("still accepts provisioning if the worker already claimed it", async () => {
		updateMany.mockResolvedValueOnce({ count: 0 });
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(201);
		expect(queueAdd).toHaveBeenCalledTimes(1);
		expect(updateMany).toHaveBeenCalledTimes(1);
	});

	it("marks the row ERROR when enqueueing fails (recoverable via start)", async () => {
		queueAdd.mockRejectedValueOnce(new Error("redis down"));
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(500);
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: { id: CHANNEL_ID, status: "CREATED", liveEffectFenceVersion: 0 },
				data: expect.objectContaining({ status: "ERROR" }),
			}),
		);
	});
});

describe("POST /api/live-channels with a program schedule (ledger #94)", () => {
	const CRED = "00000000-0000-4000-8000-0000000000c1";
	/** Tomorrow, so the future check passes without clock games. */
	const at = (h: number, m = 0) => {
		const d = new Date(Date.now() + 24 * 60 * 60_000);
		d.setUTCHours(h, m, 0, 0);
		return d.toISOString();
	};
	const SLOT = {
		streamUpAt: at(20, 45),
		programStartAt: at(21),
		programEndAt: at(22),
		slate: {
			source: { credentialId: CRED, bucket: "in", key: "slate.mp4" },
		},
	};

	it("the cap FORMULA on a literal clock — a bounds check that recomputes production's expression is a mirror and passes for a wrong formula (review-260 lens c)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-09-01T10:00:30.000Z"));
		try {
			const res = await POST(
				postRequest({
					plan: withAccount(),
					schedule: {
						streamUpAt: "2026-09-01T20:45:00.000Z",
						programStartAt: "2026-09-01T21:00:00.000Z",
						programEndAt: "2026-09-01T22:00:00.000Z",
					},
				}),
			);
			expect(res.status).toBe(201);
			const channelData = create.mock.calls[0]?.[0]?.data as {
				maxRunMinutes?: number;
			};
			// Independent literals: provision 10:00:30 → end 22:00 = 719.5
			// min, ceil ⇒ 720, + 30 margin = 750. NOT derived from the
			// production expression — and the half-minute clock makes ceil
			// and floor DISTINGUISHABLE (review-260: an exact 720 left a
			// ceil→floor mutation green in 43 tests).
			expect(channelData.maxRunMinutes).toBe(750);
		} finally {
			vi.useRealTimers();
		}
	});

	it("creates the derived rows transactionally AND provisions now — 作成=起動中 (ledger #125)", async () => {
		const res = await POST(
			postRequest({ plan: withAccount(), schedule: SLOT }),
		);
		expect(res.status).toBe(201);

		//  (owner): the scheduled path used to wait for its derived
		// START row; now EVERY create provisions immediately — billing starts
		// at creation and the wizard says so. No START row is derived.
		expect(queueAdd).toHaveBeenCalledTimes(1);

		// Derived rows: START and SLATE_IN at stream-up, STOP at end. The
		// slate carries source + slateUntil and NO fixed duration — the sweep
		// computes it at fire time, or a late provision would overrun the
		// program (the whole reason slateUntil exists).
		expect(scheduleCreateMany).toHaveBeenCalledTimes(1);
		const rows = scheduleCreateMany.mock.calls[0]?.[0]?.data as {
			action: string;
			fireAt: Date;
			slateSource?: unknown;
			slateUntil?: Date;
			slateDurationSeconds?: number;
		}[];
		expect(rows.map((r) => r.action)).toEqual(["SLATE_IN", "STOP"]);
		const slate = rows[0];
		expect(slate?.slateSource).toMatchObject({ bucket: "in" });
		expect(slate?.slateUntil?.toISOString()).toBe(SLOT.programStartAt);
		expect(slate?.slateDurationSeconds).toBeUndefined();

		/* The runtime backstop counts from immediate provisioning to program end; using the later input-start time would stop the program too early. */
		const channelData = create.mock.calls[0]?.[0]?.data as {
			maxRunMinutes?: number;
			programStartAt?: Date;
			programEndAt?: Date;
		};
		const expectedCap =
			Math.ceil((Date.parse(SLOT.programEndAt) - Date.now()) / 60_000) + 30;
		expect(channelData.maxRunMinutes).toBeGreaterThanOrEqual(expectedCap - 1);
		expect(channelData.maxRunMinutes).toBeLessThanOrEqual(expectedCap + 1);
		expect(channelData.programStartAt?.toISOString()).toBe(SLOT.programStartAt);
		expect(channelData.programEndAt?.toISOString()).toBe(SLOT.programEndAt);
	});

	it("answers 201 WITH the derived window and cap — no second GET needed (review-223 F8)", async () => {
		const res = await POST(
			postRequest({ plan: withAccount(), schedule: SLOT }),
		);
		expect(res.status).toBe(201);
		const body = (await res.json()) as {
			programStartAt: string | null;
			programEndAt: string | null;
			maxRunMinutes: number | null;
		};
		expect(body.programStartAt).toBe(SLOT.programStartAt);
		expect(body.programEndAt).toBe(SLOT.programEndAt);
		// #125: cap = provision(now)→end + margin; bounded, same arithmetic.
		const expectedCap =
			Math.ceil((Date.parse(SLOT.programEndAt) - Date.now()) / 60_000) + 30;
		expect(body.maxRunMinutes).toBeGreaterThanOrEqual(expectedCap - 1);
		expect(body.maxRunMinutes).toBeLessThanOrEqual(expectedCap + 1);
		// And the select itself asks for them — the double above would echo
		// nothing real if the route stopped selecting the columns.
		const select = create.mock.calls[0]?.[0]?.select as Record<string, unknown>;
		expect(select.programStartAt).toBe(true);
		expect(select.programEndAt).toBe(true);
		expect(select.maxRunMinutes).toBe(true);
	});

	it("rejects a slate whose credential does not exist — 422 at creation, not a scheduled failure (review-223 F4)", async () => {
		credFindUnique.mockResolvedValueOnce(
			null as unknown as { provider: string },
		);
		const res = await POST(
			postRequest({ plan: withAccount(), schedule: SLOT }),
		);
		expect(res.status).toBe(422);
		expect((await res.json()).error).toMatch(/credential does not exist/);
		expect(create).not.toHaveBeenCalled();
		expect(scheduleCreateMany).not.toHaveBeenCalled();
	});

	it("rejects a slate credential on an UNSUPPORTED driver, naming the supported set", async () => {
		credFindUnique.mockResolvedValueOnce({ provider: "SFTP" });
		const res = await POST(
			postRequest({ plan: withAccount(), schedule: SLOT }),
		);
		expect(res.status).toBe(422);
		const error = (await res.json()).error as string;
		expect(error).toContain("SFTP");
		expect(error).toContain("AWS_S3");
		expect(create).not.toHaveBeenCalled();
	});

	/** The route fixture is ZIXI; feeder-chain slots need an RTMP-family plan. */
	function withRtmpInput(base: Record<string, unknown>) {
		return {
			...base,
			liveInput: { key: "main", kind: "RTMP" },
		};
	}

	it("CPU-only rejects a program feeder before any schedule row or job is created", async ({
		onTestFinished,
	}) => {
		vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "LOCAL_GPU_DISABLED" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(scheduleCreateMany).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("a file-fed slot derives the FEEDER chain rows — no SLATE_IN, sources on the rows (ledger #96)", async () => {
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(201);
		const rows = scheduleCreateMany.mock.calls[0]?.[0]?.data as {
			action: string;
			feederSource?: { key?: string };
		}[];
		expect(rows.map((r) => r.action)).toEqual([
			"FEEDER_START",
			"FEEDER_SWITCH",
			"STOP",
		]);
		expect(rows[0]?.feederSource?.key).toBe("slate.mp4");
		expect(rows[1]?.feederSource?.key).toBe("ep1.mp4");
	});

	/**
	 *  (audit 2026-08-29 HIGH-4). `{credentialId, bucket, key}` names a
	 * LOCATION; a location is not a version. An object replaced under the same
	 * key between arm and air used to be pushed with no trace at all.
	 */
	it("SEALS each derived feeder row's source version onto the row", async () => {
		await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		const rows = scheduleCreateMany.mock.calls[0]?.[0]?.data as {
			action: string;
			feederSource?: { key?: string; identity?: Record<string, unknown> };
		}[];
		expect(rows[0]?.feederSource?.identity).toEqual({
			etag: '"etag-of-slate.mp4"',
			size: "slate.mp4".length,
		});
		expect(rows[1]?.feederSource?.identity).toEqual({
			etag: '"etag-of-ep1.mp4"',
			size: "ep1.mp4".length,
		});
		// One HEAD per DISTINCT source: two reads of one object could
		// legitimately disagree, and that would be recorded as two different
		// armings of the same file.
		expect(sealSourceIdentity).toHaveBeenCalledTimes(2);
	});

	it("refuses the whole create when a feed source cannot be read — 422, no channel", async () => {
		sealSourceIdentity.mockResolvedValue({
			ok: false,
			message: "Storage request failed: NoSuchKey (upstream 404)",
		});
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(422);
		await expect(res.json()).resolves.toMatchObject({
			error: expect.stringContaining("NoSuchKey"),
		});
		expect(create).not.toHaveBeenCalled();
	});

	it("a driver that cannot name a version leaves the row UNSEALED rather than refusing it", async () => {
		sealSourceIdentity.mockResolvedValue({ ok: true, identity: null });
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(201);
		const rows = scheduleCreateMany.mock.calls[0]?.[0]?.data as {
			feederSource?: { identity?: unknown };
		}[];
		expect(rows[0]?.feederSource).not.toHaveProperty("identity");
	});

	it("rejects a file-fed slot whose program credential does not exist — 422 at creation (ledger #96)", async () => {
		credFindUnique
			.mockResolvedValueOnce({ provider: "AWS_S3" }) // slate credential
			.mockResolvedValueOnce(null as unknown as { provider: string });
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(422);
		expect((await res.json()).error).toMatch(/program feed credential/);
		expect(create).not.toHaveBeenCalled();
	});

	it("rejects a program feed on a provider the feeder cannot download from — 422 with the set named (review-226 I2)", async () => {
		credFindUnique
			.mockResolvedValueOnce({ provider: "AWS_S3" }) // slate
			.mockResolvedValueOnce({ provider: "SFTP" }); // program feed
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(422);
		const error = (await res.json()).error as string;
		expect(error).toContain("SFTP");
		expect(error).toContain("not supported by the feeder");
		expect(create).not.toHaveBeenCalled();
	});

	it("a CHAIN slate is checked against the FEEDER set, not the splice set — swap, never disable (review-226 I2)", async () => {
		credFindUnique.mockResolvedValueOnce({ provider: "SFTP" }); // slate
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(422);
		expect((await res.json()).error).toContain("not supported by the feeder");
		expect(create).not.toHaveBeenCalled();
	});

	it("the SWAP itself, pinned by the one provider the sets disagree on: a GCS_SERVICE_ACCOUNT chain slate is 201 (feeder set) where the splice predicate would 422 (review-226 follow-up)", async () => {
		// SFTP above is in NEITHER set, so it can only prove "not disabled".
		// GCS_SERVICE_ACCOUNT is feeder-yes / splice-no — the violating
		// fixture this repo's own discipline demands: mutating the chain
		// branch back to isSlateSupportedProvider turns THIS red.
		credFindUnique
			.mockResolvedValueOnce({ provider: "GCS_SERVICE_ACCOUNT" }) // slate
			.mockResolvedValueOnce({ provider: "AWS_S3" }); // program feed
		const res = await POST(
			postRequest({
				plan: withRtmpInput(withAccount()),
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(201);
	});

	it("rejects a file-fed slot on a non-RTMP-family plan — the worker's own derivation probed at creation (ledger #96)", async () => {
		const res = await POST(
			postRequest({
				plan: withAccount(), // the ZIXI fixture
				schedule: {
					...SLOT,
					programFeed: {
						source: { credentialId: CRED, bucket: "in", key: "ep1.mp4" },
					},
				},
			}),
		);
		expect(res.status).toBe(422);
		expect((await res.json()).error).toMatch(/RTMP-family/);
		expect(create).not.toHaveBeenCalled();
	});

	it("rejects a slot in the past with 422, creating nothing", async () => {
		const res = await POST(
			postRequest({
				plan: withAccount(),
				schedule: {
					streamUpAt: "2020-01-01T20:45:00.000Z",
					programStartAt: "2020-01-01T21:00:00.000Z",
					programEndAt: "2020-01-01T22:00:00.000Z",
				},
			}),
		);
		expect(res.status).toBe(422);
		expect(create).not.toHaveBeenCalled();
		expect(scheduleCreateMany).not.toHaveBeenCalled();
	});

	it("rejects bad ordering at the schema layer (programEnd before start)", async () => {
		const res = await POST(
			postRequest({
				plan: withAccount(),
				schedule: {
					...SLOT,
					programEndAt: SLOT.programStartAt,
				},
			}),
		);
		expect(res.status).toBe(400);
		expect(create).not.toHaveBeenCalled();
	});

	it("an UNSCHEDULED create still provisions immediately — the existing contract", async () => {
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(201);
		expect(queueAdd).toHaveBeenCalledWith(
			"live-channel",
			{ liveChannelId: CHANNEL_ID, action: "provision" },
			expect.objectContaining({ jobId: CHANNEL_ID }),
		);
		expect(scheduleCreateMany).not.toHaveBeenCalled();
	});
});

describe("GET /api/live-channels", () => {
	it.each([
		["ingest", "LIVE_MEDIA_INGEST"],
		["v1", "channel.m3u8"],
		["msl5", "MSL5"],
		["moq", "MOQ"],
		["manifests", "DASH"],
	])("filters %s in the database while keeping probes and plan contents out of the page", async (delivery, marker) => {
		findMany.mockResolvedValueOnce([]);
		const res = await GET(
			new Request(`http://test/api/live-channels?delivery=${delivery}&limit=2`),
		);
		expect(res.status).toBe(200);
		const query = findMany.mock.calls[0]?.[0];
		expect(query.where).toMatchObject({ purpose: null });
		expect(JSON.stringify(query.where)).toContain(marker);
		expect(query.take).toBe(3);
		expect(query.select).not.toHaveProperty("plan");
	});
	it("rejects unknown delivery filters before reading any rows", async () => {
		expect(
			(await GET(new Request("http://test/api/live-channels?delivery=other")))
				.status,
		).toBe(400);
		expect(findMany).not.toHaveBeenCalled();
	});
	it("returns a lean paginated projection (no plan/stepLog/lastHeartbeat)", async () => {
		// `schedules` is what real Prisma returns for the  relation
		// select; the route folds it to `nextSchedule`.
		findMany.mockResolvedValueOnce([
			{ id: CHANNEL_ID, name: "x", status: "RUNNING", schedules: [] },
		]);
		const res = await GET(new Request("http://test/api/live-channels"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			items: { nextSchedule: unknown; schedules?: unknown }[];
		};
		expect(body.items[0]?.nextSchedule).toBeNull();
		// Folded, not forwarded: the raw relation array never crosses.
		expect(body.items[0]).not.toHaveProperty("schedules");
		const args = findMany.mock.calls[0]?.[0] as {
			select: Record<string, boolean>;
			orderBy: unknown;
		};
		expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
		expect(args.select).not.toHaveProperty("plan");
		expect(args.select).not.toHaveProperty("stepLog");
		expect(args.select).not.toHaveProperty("lastHeartbeat");
		expect(args.select).not.toHaveProperty("streamKey");
	});

	it("folds the soonest ARMED row into nextSchedule (ledger #84)", async () => {
		findMany.mockResolvedValueOnce([
			{
				id: CHANNEL_ID,
				name: "x",
				status: "STOPPED",
				schedules: [{ fireAt: "2099-01-01T09:00:00.000Z", action: "START" }],
			},
		]);
		const res = await GET(new Request("http://test/api/live-channels"));
		const body = (await res.json()) as { items: { nextSchedule: unknown }[] };
		expect(body.items[0]?.nextSchedule).toEqual({
			fireAt: "2099-01-01T09:00:00.000Z",
			action: "START",
		});
	});
});

/**
 * the Live list became an operations cockpit,
 * which needs per-channel health the old projection did not carry. The rule
 * these tests hold is the one the audit's finding rests on — the fleet is read
 * in a BOUNDED number of queries, and what crosses is a digest, not the
 * heartbeat column the lean-list contract keeps off the wire.
 */
describe("GET /api/live-channels — health digest (row #250)", () => {
	const RUN_ID = "00000000-0000-4000-8000-00000000d001";
	const OTHER_RUN_ID = "00000000-0000-4000-8000-00000000d002";

	/**
	 * What the CHANNEL query returns. No `runs` relation on it  —
	 * the newest run arrives from `latestRunsFor` below, keyed by channel id.
	 */
	function channelRow(over: Record<string, unknown> = {}) {
		return {
			id: CHANNEL_ID,
			name: "x",
			status: "RUNNING",
			schedules: [],
			feederSessions: [
				{ status: "PUSHING", liveChannelRunId: RUN_ID },
				{ status: "ERROR", liveChannelRunId: RUN_ID },
				// The PREVIOUS airing's dead feeder — not this run's fault.
				{ status: "ERROR", liveChannelRunId: OTHER_RUN_ID },
			],
			maxRunMinutes: 120,
			runningSince: "2026-08-29T10:00:00.000Z",
			...over,
		};
	}

	/**
	 * One row as `latestRunsFor` returns it — the newest run of ONE channel,
	 * fetched with its own per-channel `LIMIT 1` . The heavy JSON
	 * lives here rather than on the channel row precisely because that is where
	 * it now comes from.
	 */
	function runRow(over: Record<string, unknown> = {}) {
		return {
			id: RUN_ID,
			liveChannelId: CHANNEL_ID,
			seq: 2,
			lastHeartbeat: {
				at: "2026-08-29T12:00:00.000Z",
				raw: {
					ingest: {
						status: "CONNECTED",
						healthy: true,
						// Present in the column, and must NOT cross.
						streams: [{ id: "s1", codec: "H264" }],
					},
					events: [{ time: "t", message: "m" }],
				},
				deltas: { droppedPacketsVideo: 3 },
			},
			runningSince: "2026-08-29T11:00:00.000Z",
			endedAt: null,
			originObservation: {
				lastFetchAtMs: Date.parse("2026-08-29T12:00:00.000Z"),
				verifiedPlaylistReads: true,
				playlists: {
					"a.m3u8": { segmentCount: 4, hasObservedProgress: true },
					"b.m3u8": { segmentCount: 2, hasObservedProgress: true },
				},
				lastVerdicts: {
					"a.m3u8": { stale: false, endlist: false, edgeDelaySeconds: 2 },
					"b.m3u8": { stale: true, endlist: false, edgeDelaySeconds: null },
				},
			},
			providerStatus: "RUNNING",
			providerStatusObservedAt: "2026-08-29T12:00:00.000Z",
			providerUnknownSince: null,
			providerTerminalAt: null,
			...over,
		};
	}

	/** Seeds the bounded run read for the next GET. */
	function withRuns(...rows: Record<string, unknown>[]) {
		queryRaw.mockResolvedValueOnce(rows);
	}

	async function getItems(): Promise<Record<string, unknown>[]> {
		const res = await GET(new Request("http://test/api/live-channels"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { items: Record<string, unknown>[] };
		return body.items;
	}

	it("carries every field the cockpit's columns read — the whole digest, not a subset", async () => {
		findMany.mockResolvedValueOnce([channelRow()]);
		withRuns(runRow());
		alertGroupBy.mockResolvedValueOnce([
			{ liveChannelId: CHANNEL_ID, _count: { _all: 4 } },
		]);
		const items = await getItems();
		/*
		 * Deep-equal, deliberately: a per-field `toHaveProperty` sweep passes
		 * for a route that dropped the field the reader actually needed, and
		 * every one of these is a column on screen. Dropping any one of them
		 * from the route fails HERE.
		 */
		expect(items[0]?.health).toEqual({
			heartbeat: {
				at: "2026-08-29T12:00:00.000Z",
				raw: { ingest: { status: "CONNECTED", healthy: true } },
			},
			openAlerts: 4,
			activeFeeders: 1,
			erroredFeeders: 1,
			origin: {
				state: "stale",
				observedAt: "2026-08-29T12:00:00.000Z",
				observed: 2,
				stale: 1,
				endlist: 0,
				unavailableReason: null,
			},
			runningSince: "2026-08-29T11:00:00.000Z",
			endedAt: null,
			maxRunMinutes: 120,
			provider: {
				providerStatus: "RUNNING",
				providerStatusObservedAt: "2026-08-29T12:00:00.000Z",
				providerUnknownSince: null,
				providerTerminalAt: null,
			},
		});
	});

	it.each([
		[false, "none"],
		[true, "advancing"],
	] as const)("only projects advancement after observed progress (%s)", async (hasObservedProgress, state) => {
		const observedAt = "2026-08-29T12:00:00.000Z";
		findMany.mockResolvedValueOnce([channelRow()]);
		withRuns(
			runRow({
				originObservation: {
					verifiedPlaylistReads: true,
					lastFetchAtMs: Date.parse(observedAt),
					playlists: { "a.m3u8": { segmentCount: 2, hasObservedProgress } },
					lastVerdicts: { "a.m3u8": { stale: false, endlist: false } },
				},
			}),
		);
		const items = await getItems();
		expect(items[0]?.health).toMatchObject({
			origin: { state, observedAt, observed: 1 },
		});
		expect(JSON.stringify(items[0])).not.toContain("a.m3u8");
	});

	it("the heartbeat DIGEST crosses, never the column — no streams, events or deltas", async () => {
		findMany.mockResolvedValueOnce([channelRow()]);
		withRuns(runRow());
		const items = await getItems();
		const serialized = JSON.stringify(items[0]);
		expect(serialized).not.toContain("streams");
		expect(serialized).not.toContain("events");
		expect(serialized).not.toContain("deltas");
	});

	/**
	 * . The channel query must carry NO `runs` relation: without
	 * `previewFeatures = ["relationJoins"]` a nested `runs: { take: 1 }`
	 * compiles to a runs read with `ORDER BY "seq" DESC OFFSET $n` and no
	 * LIMIT, so every airing of every channel on the page — heartbeat and
	 * origin JSON included — was read and thrown away in the engine.
	 */
	it("reads the newest run through the BOUNDED helper, not as a nested relation on the page", async () => {
		const second = "00000000-0000-4000-8000-0000000000cc";
		findMany.mockResolvedValueOnce([
			channelRow(),
			channelRow({ id: second, feederSessions: [] }),
		]);
		withRuns(runRow());
		const items = await getItems();
		// The channel query does not ask for runs at all…
		const args = findMany.mock.calls[0]?.[0] as {
			select: Record<string, unknown>;
		};
		expect(args.select).not.toHaveProperty("runs");
		// …a single bounded statement carries the page's ids instead…
		expect(queryRaw).toHaveBeenCalledTimes(1);
		expect(queryRaw.mock.calls[0]?.[1]).toEqual([CHANNEL_ID, second]);
		// …and the run fields on the response came from THAT statement.
		expect((items[0]?.health as { runningSince: unknown }).runningSince).toBe(
			"2026-08-29T11:00:00.000Z",
		);
		// A channel the statement returned no row for reads as "not started",
		// never as its neighbour's run.
		expect((items[1]?.health as { runningSince: unknown }).runningSince).toBe(
			"2026-08-29T10:00:00.000Z",
		);
		expect((items[1]?.health as { heartbeat: unknown }).heartbeat).toBeNull();
	});

	it("reads open alerts ONCE for the whole page, scoped to its ids — never a query per row", async () => {
		const second = "00000000-0000-4000-8000-0000000000cc";
		findMany.mockResolvedValueOnce([
			channelRow(),
			channelRow({ id: second, feederSessions: [] }),
		]);
		alertGroupBy.mockResolvedValueOnce([
			{ liveChannelId: second, _count: { _all: 1 } },
		]);
		const items = await getItems();
		expect(alertGroupBy).toHaveBeenCalledTimes(1);
		expect(alertGroupBy.mock.calls[0]?.[0]).toMatchObject({
			by: ["liveChannelId"],
			where: { resolvedAt: null, liveChannelId: { in: [CHANNEL_ID, second] } },
		});
		// A channel absent from the grouping has zero open alerts, not unknown.
		expect((items[0]?.health as { openAlerts: unknown }).openAlerts).toBe(0);
		expect((items[1]?.health as { openAlerts: unknown }).openAlerts).toBe(1);
	});

	it("an alert read that FAILS answers unknown and still returns the list — never a green zero", async () => {
		findMany.mockResolvedValueOnce([channelRow()]);
		alertGroupBy.mockRejectedValueOnce(new Error("relation does not exist"));
		const items = await getItems();
		expect((items[0]?.health as { openAlerts: unknown }).openAlerts).toBe(
			"unknown",
		);
	});

	it("a run with no heartbeat, no origin state and no feeders degrades to nulls and zeros, not to a throw", async () => {
		findMany.mockResolvedValueOnce([
			{ id: CHANNEL_ID, name: "x", status: "CREATED", schedules: [] },
		]);
		const items = await getItems();
		expect(items[0]?.health).toEqual({
			heartbeat: null,
			openAlerts: 0,
			activeFeeders: 0,
			erroredFeeders: 0,
			origin: null,
			runningSince: null,
			endedAt: null,
			maxRunMinutes: null,
			provider: null,
		});
	});

	it("an unobservable origin keeps its REASON — that is not the same as 'no output'", async () => {
		findMany.mockResolvedValueOnce([channelRow()]);
		withRuns(
			runRow({
				lastHeartbeat: null,
				runningSince: null,
				originObservation: { unavailableReason: "UNSUPPORTED_DRIVER" },
			}),
		);
		const items = await getItems();
		expect((items[0]?.health as { origin: unknown }).origin).toEqual({
			state: "unavailable",
			observedAt: null,
			observed: 0,
			stale: 0,
			endlist: 0,
			unavailableReason: "UNSUPPORTED_DRIVER",
		});
	});

	it("hands out the server's clock, so the browser anchors ages to it rather than to the viewer's", async () => {
		findMany.mockResolvedValueOnce([channelRow()]);
		const res = await GET(new Request("http://test/api/live-channels"));
		const body = (await res.json()) as { serverNow?: string };
		expect(
			Number.isFinite(Date.parse(body.serverNow ?? "")),
			body.serverNow,
		).toBe(true);
	});
});

/**
 *  PR4 — probes are infrastructure, not content: the default
 * list hides them; the settings probe list asks for them explicitly.
 */
describe("GET /api/live-channels — probe filter", () => {
	it("default excludes probes; probes=only inverts; probes=include drops the filter", async () => {
		findMany.mockResolvedValue([]);
		await GET(new Request("http://test/api/live-channels"));
		expect(findMany.mock.calls.at(-1)?.[0].where).toEqual({ purpose: null });
		await GET(new Request("http://test/api/live-channels?probes=only"));
		expect(findMany.mock.calls.at(-1)?.[0].where).toEqual({
			purpose: "PROBE",
		});
		await GET(new Request("http://test/api/live-channels?probes=include"));
		expect(findMany.mock.calls.at(-1)?.[0].where).toEqual({});
	});
});

describe("createdBy attribution (#32 §5)", () => {
	it("stamps the verified actor onto the created channel", async () => {
		await POST(
			postRequest(
				{ plan: withAccount() },
				"user:11111111-2222-4333-8444-555555555555",
			),
		);
		expect(create).toHaveBeenCalled();
		expect(create.mock.calls[0]?.[0].data.createdBy).toBe(
			"user:11111111-2222-4333-8444-555555555555",
		);
	});

	it("no verified actor ⇒ null", async () => {
		await POST(postRequest({ plan: withAccount() }, null));
		expect(create.mock.calls[0]?.[0].data.createdBy).toBeNull();
	});
});

/**
 *  — the provider's automatic shutdown against the slot submitted
 * with it. The 2026-08-29 live audit's paid runs #1/#2 configured
 * `streamTimeoutMinutes = 6` and had a full slot's rows accepted; Bitmovin
 * ended the encoding at 6 minutes and every later row fired into nothing.
 */
describe("POST /api/live-channels — auto-shutdown vs the schedule window", () => {
	const CRED = "00000000-0000-4000-8000-0000000000c1";
	/** A literal clock, so the boundary arms below mean what they say. */
	const NOW = "2026-09-01T10:00:00.000Z";
	const LITERAL_SLOT = {
		streamUpAt: "2026-09-01T20:45:00.000Z",
		programStartAt: "2026-09-01T21:00:00.000Z",
		// 720 minutes after NOW — provisioning is creation since #125.
		programEndAt: "2026-09-01T22:00:00.000Z",
	};

	function planWithAutoShutdown(autoShutdown: Record<string, number>) {
		// `withAccount`'s spread of a Record loses the index signature, so
		// read the fixture's own `start` block off the parsed JSON instead.
		const base = withAccount() as Record<string, unknown>;
		return {
			...base,
			start: { ...(base.start as Record<string, unknown>), autoShutdown },
		};
	}

	async function postAt(
		plan: unknown,
		schedule?: unknown,
	): Promise<{ status: number; body: Record<string, unknown> }> {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(NOW));
		try {
			const res = await POST(
				postRequest(schedule === undefined ? { plan } : { plan, schedule }),
			);
			return {
				status: res.status,
				body: (await res.json()) as Record<string, unknown>,
			};
		} finally {
			vi.useRealTimers();
		}
	}

	it("refuses a slot the provider's streamTimeoutMinutes ends first, naming the knob and both instants", async () => {
		const { status, body } = await postAt(
			planWithAutoShutdown({ streamTimeoutMinutes: 6 }),
			LITERAL_SLOT,
		);
		expect(status).toBe(422);
		expect(body.error).toBe(
			"streamTimeoutMinutes=6 ends the run by 2026-09-01T10:06:00.000Z; the program end at 2026-09-01T22:00:00.000Z is after that",
		);
		expect(create).not.toHaveBeenCalled();
		expect(scheduleCreateMany).not.toHaveBeenCalled();
	});

	it("refuses AT the boundary and accepts one minute past it — the run is over at exactly that instant", async () => {
		// 10:00 → 22:00 is 720 minutes; a 720-minute runtime ends exactly there.
		const at = await postAt(
			planWithAutoShutdown({ streamTimeoutMinutes: 720 }),
			LITERAL_SLOT,
		);
		expect(at.status).toBe(422);
		// The WHOLE sentence, not a substring: the route checks the program end
		// AND every derived row, and the STOP row sits exactly at the program
		// end — so `toContain("streamTimeoutMinutes=720")` passes on either
		// message and cannot tell an inclusive/exclusive flip in the program-end
		// comparison from a working one (measured: that flip survived the
		// substring form while the core table killed it).
		expect(at.body.error).toBe(
			"streamTimeoutMinutes=720 ends the run by 2026-09-01T22:00:00.000Z; the program end at 2026-09-01T22:00:00.000Z is after that",
		);

		const past = await postAt(
			planWithAutoShutdown({ streamTimeoutMinutes: 721 }),
			LITERAL_SLOT,
		);
		expect(past.status).toBe(201);
	});

	it("accepts the slot when nothing HARD bounds it — the conditional knobs ride the 201 as warnings", async () => {
		const { status, body } = await postAt(
			planWithAutoShutdown({
				bytesReadTimeoutSeconds: 3600,
				waitingForFirstConnectTimeoutMinutes: 10,
			}),
			{
				...LITERAL_SLOT,
				slate: {
					source: { credentialId: CRED, bucket: "in", key: "slate.mp4" },
				},
			},
		);
		expect(status).toBe(201);
		const issues = body.issues as { code: string; path: string }[];
		expect(
			issues
				.filter((i) => i.code === "LIVE_AUTO_SHUTDOWN_CONDITIONAL")
				.map((i) => i.path)
				.sort(),
		).toEqual([
			"start.autoShutdown.bytesReadTimeoutSeconds",
			"start.autoShutdown.waitingForFirstConnectTimeoutMinutes",
		]);
		expect(scheduleCreateMany).toHaveBeenCalledTimes(1);
	});

	it("a short streamTimeoutMinutes with NO schedule is still accepted — there is nothing to cross-check", async () => {
		const { status } = await postAt(
			planWithAutoShutdown({ streamTimeoutMinutes: 6 }),
		);
		expect(status).toBe(201);
	});
});

/**
 * EV-01: the verification harness's idempotency
 * key. A channel bills from creation, so a create response lost
 * after the server created it is a billing channel nobody's memory names —
 * the same key must answer with the channel already created, never a twin.
 */
describe("POST /api/live-channels — the verification key (EV-01)", () => {
	const KEY = "verify:2026-08-31T00-00-00-000-abc123:live-zixi:LIVE_CHANNEL";
	const DISPATCH = {
		verificationRunId: "00000000-0000-4000-8000-000000000011",
		runGeneration: 0,
		intentId: "00000000-0000-4000-8000-000000000012",
		intentGeneration: 1,
		token: "verify-dispatch:run:123:22222222-2222-4222-8222-222222222222",
	};
	const SHA = verificationRequestSha256({
		plan: withAccount(),
		verificationKey: KEY,
	});
	const existingRow = (sha: string | null) => ({
		id: "00000000-0000-4000-8000-00000000ee22",
		name: "UC-live-zixi [verify 2026-08-31T00-00-00-000-abc123]",
		status: "RUNNING",
		programStartAt: null,
		programEndAt: null,
		maxRunMinutes: null,
		createdBy: verifiedActor,
		verificationRequestSha256: sha,
	});
	const dispatchAuthority = (recovered = false, sha = SHA) => {
		queryRaw.mockImplementation(async (strings: unknown) => {
			const sql = Array.from(strings as readonly string[]).join("?");
			if (sql.includes('FROM "VerificationRun"')) {
				return [
					{
						id: DISPATCH.verificationRunId,
						status: recovered ? "INCOMPLETE" : "RUNNING",
						recoveryGeneration: recovered ? 1 : DISPATCH.runGeneration,
						recoveryOwner: null,
					},
				];
			}
			if (sql.includes('FROM "VerificationResourceIntent"')) {
				return [
					{
						id: DISPATCH.intentId,
						verificationRunId: DISPATCH.verificationRunId,
						kind: "LIVE_CHANNEL",
						verificationKey: KEY,
						requestSha256: sha,
						state: recovered ? "TERMINAL" : "SUBMITTED",
						cleanupState: recovered ? "NEVER_CREATED" : "PENDING",
						recoveryOwner: recovered ? null : DISPATCH.token,
						recoveryGeneration: recovered ? 2 : DISPATCH.intentGeneration,
					},
				];
			}
			return [];
		});
	};

	it("accepts only a bound v1 public mirror acknowledgement and preserves the inner replay identity", async () => {
		const { POST: verify } = await import("./verification/v1/route");
		const { confirmedLiveRequest, liveMirrorConfirmation } = await import(
			"@/lib/live-mirror-confirmation"
		);
		const plan = liveChannelPlanSchema.parse(withAccount(rtmpPlanFixture()));
		const origin = plan.outputs[0];
		if (origin?.kind !== "S3") throw new Error("fixture");
		plan.outputs.push({ ...origin, key: "copy", bucket: "other-bucket" });
		plan.deliveryMirrors = [{ outputKey: "copy" }];
		for (const site of [...plan.muxings, ...plan.liveManifests])
			if (site.destination) site.destination.acl = "PUBLIC_READ";
		const request = { plan, verificationKey: KEY };
		const requestSha256 = verificationRequestSha256(request);
		const body = { ...request, requestSha256, verificationDispatch: DISPATCH };
		const send = (body: unknown, verificationId = DISPATCH.intentId) =>
			verify(postRequest({ action: "create", verificationId, body }));
		const token = liveMirrorConfirmation(plan, ["org", verifiedActor], {
			action: "create",
		});
		const approved = confirmedLiveRequest(body, token);
		dispatchAuthority(false, requestSha256);
		expect((await send(body)).status).toBe(409);
		expect((await send(approved, DISPATCH.verificationRunId)).status).toBe(409);
		expect(
			(await send(confirmedLiveRequest(body, "0".repeat(64)))).status,
		).toBe(409);
		expect(create).not.toHaveBeenCalled();
		expect((await send(approved)).status).toBe(201);
		expect(create.mock.calls[0]?.[0]?.data).toMatchObject({
			verificationKey: KEY,
			verificationRequestSha256: requestSha256,
		});
		vi.stubEnv("BITOVP_LIVE_MIRROR_WRITES", "closed");
		findUnique.mockResolvedValueOnce(existingRow(requestSha256));
		expect((await send(approved)).status).toBe(200);
		expect(create).toHaveBeenCalledOnce();
		expect(queueAdd).toHaveBeenCalledOnce();
	});

	it("stamps the key and its request SHA in the SAME insert as the row", async () => {
		dispatchAuthority();
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
				verificationDispatch: DISPATCH,
			}),
		);
		expect(res.status).toBe(201);
		expect(findUnique).toHaveBeenCalledWith(
			expect.objectContaining({ where: { verificationKey: KEY } }),
		);
		const data = create.mock.calls[0]?.[0]?.data as Record<string, unknown>;
		expect(data.verificationKey).toBe(KEY);
		expect(data.verificationRequestSha256).toBe(SHA);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});

	it("preserves STOPPED when recovery wins after the fenced create and the delayed enqueue rejects", async () => {
		let status = "CREATED";
		update.mockImplementationOnce(async ({ data }) => {
			status = data.status;
			return { id: CHANNEL_ID, status };
		});
		updateMany.mockImplementationOnce(async ({ where, data }) => {
			if (status !== where.status) return { count: 0 };
			status = data.status;
			return { count: 1 };
		});
		queueAdd.mockImplementationOnce(async () => {
			status = "STOPPED";
			throw new Error("redis response lost after recovery stopped the row");
		});
		dispatchAuthority();

		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
				verificationDispatch: DISPATCH,
			}),
		);

		expect(res.status).toBe(500);
		expect(status).toBe("STOPPED");
		expect(updateMany).toHaveBeenCalledWith({
			where: { id: CHANNEL_ID, status: "CREATED", liveEffectFenceVersion: 0 },
			data: {
				status: "ERROR",
				error: "Enqueue failed — start the channel again",
			},
		});
	});

	it("refuses a stale channel producer after recovery changed authority — no channel and no provisioning enqueue", async () => {
		dispatchAuthority(true);
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
				verificationDispatch: DISPATCH,
			}),
		);
		expect(res.status).toBe(409);
		const response = await res.json();
		expect(response).toMatchObject({
			details: { code: "VERIFICATION_DISPATCH_FENCE_REJECTED" },
		});
		expect(JSON.stringify(response)).not.toContain(DISPATCH.token);
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("requires a dispatch fence only when a new verification-key channel would be created", async () => {
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
			}),
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "VERIFICATION_DISPATCH_FENCE_REQUIRED" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("rejects a stale client SHA before lookup/create — the server recomputes the canonical request", async () => {
		const res = await POST(
			postRequest({
				plan: { ...withAccount(), name: "changed-after-hash" },
				verificationKey: KEY,
				requestSha256: SHA,
			}),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			details: { code: "VERIFICATION_REQUEST_SHA_MISMATCH" },
		});
		expect(findUnique).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("an ordinary create carries neither column and never looks a key up", async () => {
		const res = await POST(postRequest({ plan: withAccount() }));
		expect(res.status).toBe(201);
		expect(findUnique).not.toHaveBeenCalled();
		const data = create.mock.calls[0]?.[0]?.data as Record<string, unknown>;
		expect(data).not.toHaveProperty("verificationKey");
	});

	it("a repeat with the same key and SHA answers the EXISTING channel with its schedule — 200, replayed, no create, no enqueue", async () => {
		findUnique.mockResolvedValueOnce(existingRow(SHA));
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.id).toBe("00000000-0000-4000-8000-00000000ee22");
		expect(body.replayed).toBe(true);
		expect(body.schedules).toEqual([]);
		expect(body).not.toHaveProperty("verificationRequestSha256");
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("a repeat with the same key and a DIFFERENT SHA is 409 and creates nothing", async () => {
		findUnique.mockResolvedValueOnce(existingRow("d".repeat(64)));
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
			}),
		);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: {
				code: "VERIFICATION_KEY_SHA_CONFLICT",
				verificationKey: KEY,
			},
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("refuses a key without its SHA — 400, nothing created, nothing looked up", async () => {
		const res = await POST(
			postRequest({ plan: withAccount(), verificationKey: KEY }),
		);
		expect(res.status).toBe(400);
		expect(create).not.toHaveBeenCalled();
		expect(findUnique).not.toHaveBeenCalled();
	});

	it("a send that LOSES the unique-insert race re-reads the winner and replays it", async () => {
		findUnique
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce(existingRow(SHA));
		create.mockRejectedValueOnce(
			Object.assign(new Error("Unique constraint failed"), {
				code: "P2002",
				meta: { target: ["verificationKey"] },
			}),
		);
		dispatchAuthority();
		const res = await POST(
			postRequest({
				plan: withAccount(),
				verificationKey: KEY,
				requestSha256: SHA,
				verificationDispatch: DISPATCH,
			}),
		);
		expect(res.status).toBe(200);
		expect((await res.json()).replayed).toBe(true);
		expect(queueAdd).not.toHaveBeenCalled();
	});
});

describe("ordinary GUI create retries", () => {
	function keyedRequest(body: unknown, key = "gui-request-1") {
		return new Request("http://test/api/live-channels", {
			method: "POST",
			headers: { "Idempotency-Key": key, [ACTOR_HEADER]: verifiedActor },
			body: JSON.stringify(body),
		});
	}
	it("blocks old, changed and foreign public mirror submissions and recovers just the accepted id while writes are closed", async () => {
		const { confirmedLiveRequest, liveMirrorConfirmation } = await import(
			"@/lib/live-mirror-confirmation"
		);
		const candidate = liveChannelPlanSchema.parse(
			withAccount(rtmpPlanFixture()),
		);
		const origin = candidate.outputs[0];
		if (origin?.kind !== "S3") throw new Error("fixture");
		const mirror = { ...origin, key: "copy", bucket: "other-bucket" };
		candidate.outputs.push(mirror);
		candidate.deliveryMirrors = [{ outputKey: "copy" }];
		for (const site of [...candidate.muxings, ...candidate.liveManifests])
			if (site.destination) site.destination.acl = "PUBLIC_READ";
		const actor = "user:" + aisaOwnerId;
		const body = { plan: candidate };
		const send = (raw: unknown, id = "public-key", who = actor) => {
			const request = keyedRequest(raw, id);
			request.headers.set(ACTOR_HEADER, who);
			return POST(request);
		};
		const token = liveMirrorConfirmation(candidate, ["org", actor], {
			action: "create",
		});
		const approved = confirmedLiveRequest(body, token);
		expect((await send(body)).status).toBe(409);
		mirror.bucket = "swapped";
		expect((await send(approved)).status).toBe(409);
		mirror.bucket = "other-bucket";
		for (const bad of [
			liveMirrorConfirmation(candidate, ["other", actor], { action: "create" }),
			liveMirrorConfirmation(candidate, ["org", "user:different"], {
				action: "create",
			}),
			liveMirrorConfirmation(candidate, ["org", actor], { action: "save" }),
		])
			expect((await send(confirmedLiveRequest(body, bad))).status).toBe(409);
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
		expect((await send(approved)).status).toBe(201);
		expect(create.mock.calls[0]?.[0].data.plan).not.toHaveProperty(
			"confirmation",
		);
		vi.stubEnv("BITOVP_LIVE_MIRROR_WRITES", "private-only");
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			createdBy: actor,
			plan: candidate,
		});
		expect((await send(approved, "other-key")).status).toBe(503);
		expect((await send(body)).status).toBe(200);
		expect((await send(body, "public-key", "user:different")).status).toBe(409);
		const { canonicalCreateRequestJson } = await import(
			"@/lib/creation-submission-contract"
		);
		const { createHash } = await import("node:crypto");
		const inspect = {
			mode: "inspectLiveCreation",
			requestDigest: createHash("sha256")
				.update(canonicalCreateRequestJson(body))
				.digest("hex"),
		};
		expect(await (await send(inspect)).json()).toEqual({ id: CHANNEL_ID });
		findUnique.mockResolvedValueOnce({
			id: CHANNEL_ID,
			createdBy: null,
			plan: candidate,
		});
		const missingActor = keyedRequest(inspect, "public-key");
		missingActor.headers.delete(ACTOR_HEADER);
		expect((await POST(missingActor)).status).toBe(409);
		expect((await send(inspect, "public-key", "user:different")).status).toBe(
			409,
		);
		expect(
			(await send({ ...inspect, requestDigest: "0".repeat(64) })).status,
		).toBe(409);
		vi.stubEnv("BITOVP_LIVE_MIRROR_WRITES", "closed");
		expect((await send({ plan: withAccount() }, "new-key")).status).toBe(503);
		expect(create).toHaveBeenCalledTimes(1);
		expect(queueAdd).toHaveBeenCalledTimes(1);
		expect(createRequestCreate).toHaveBeenCalledTimes(1);
	});
	it("inspects the accepted digest without checking or creating a second input", async () => {
		const body = { plan: assignedPlan(PRESET_ID) };
		const { canonicalCreateRequestJson } = await import(
			"@/lib/creation-submission-contract"
		);
		const { createHash } = await import("node:crypto");
		const probe = {
			mode: "inspectLiveCreation",
			requestDigest: createHash("sha256")
				.update(canonicalCreateRequestJson(body))
				.digest("hex"),
		};
		const missing = await POST(keyedRequest(probe));
		expect(missing.status).toBe(404);
		expect(missing.headers.get("cache-control")).toBe("no-store");
		expect((await POST(keyedRequest({ ...body, ...probe }))).status).toBe(400);
		expect(create).not.toHaveBeenCalled();
		expect(reservationGet).not.toHaveBeenCalled();
		reservationGet.mockResolvedValue({
			id: PRESET_ID,
			type: "RESERVED",
			status: "UNASSIGNED",
		});
		queryRaw.mockResolvedValueOnce([{ id: ACCOUNT_ID }]);
		expect((await POST(keyedRequest(body))).status).toBe(201);
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			plan: body.plan,
			createdBy: verifiedActor,
		});
		const confirmed = await POST(keyedRequest(probe));
		expect(confirmed.status).toBe(200);
		expect(await confirmed.json()).toEqual({ id: CHANNEL_ID });
		expect(
			(await POST(keyedRequest({ ...probe, requestDigest: "0".repeat(64) })))
				.status,
		).toBe(409);
		expect(create).toHaveBeenCalledTimes(1);
		expect(reservationGet).toHaveBeenCalledTimes(1);
	});
	it("replays before any lookup and re-reads a concurrent receipt after a reservation collision", async () => {
		const body = { plan: assignedPlan(PRESET_ID.toUpperCase()) };
		reservationGet.mockResolvedValue({
			id: PRESET_ID,
			type: "RESERVED",
			status: "UNASSIGNED",
			streamKey: "synthetic-secret",
		});
		queryRaw.mockResolvedValueOnce([{ id: ACCOUNT_ID }]);
		expect((await POST(keyedRequest(body))).status).toBe(201);
		const inserted = create.mock.calls[0]?.[0]?.data;
		expect(
			inserted.plan.liveInput.staticIngestPoints[0].streamKeyConfiguration
				.streamKeyId,
		).toBe(PRESET_ID.toUpperCase());
		expect(
			inserted.stepLog.find(
				(e: { kind: string }) => e.kind === "CREATE_INPUT_REDUNDANT_RTMP",
			).resourceAccount,
		).toEqual({ id: ACCOUNT_ID, version: keyScope.resourceScopeVersion });
		expect(JSON.stringify(inserted)).not.toContain("synthetic-secret");
		findUnique.mockResolvedValue({
			id: CHANNEL_ID,
			createdBy: verifiedActor,
			status: "CREATED",
			name: "existing",
		});
		expect((await POST(keyedRequest(body))).status).toBe(200);
		expect(reservationGet.mock.calls).toEqual([[PRESET_ID]]);
		createRequestFindFirst.mockResolvedValueOnce(null);
		queryRaw
			.mockResolvedValueOnce([{ id: ACCOUNT_ID }])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ id: CHANNEL_ID }]);
		findMany.mockResolvedValueOnce([
			{ id: CHANNEL_ID, status: "CREATED", effectClaims: [], runs: [] },
		]);
		const response = await POST(keyedRequest(body));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			id: CHANNEL_ID,
			replayed: true,
		});
		expect(reservationGet).toHaveBeenCalledTimes(2);
		expect(create).toHaveBeenCalledOnce();
		expect(queueAdd).toHaveBeenCalledOnce();
		expect(createRequestCreate).toHaveBeenCalledOnce();
	});
	it("rejects an unbound request from a browser tab left open across the upgrade", async () => {
		verifiedUserSession = true;
		const response = await POST(keyedRequest({ plan: withAccount() }));
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "CREATE_SESSION_CHANGED" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("rejects a paused creation bound to a different operator in the same organization", async () => {
		verifiedUserSession = true;
		const request = keyedRequest({ plan: withAccount() });
		request.headers.set("x-bitovp-create-session", '["org","clicked"]');
		const response = await POST(request);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "CREATE_SESSION_CHANGED" },
		});
		expect(create).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("recovers a lost create response without creating or enqueuing a second resource", async () => {
		const body = { plan: withAccount() };
		expect((await POST(keyedRequest(body))).status).toBe(201);
		findUnique.mockResolvedValue({
			createdBy: verifiedActor,
			id: CHANNEL_ID,
			name: "created",
			status: "CREATED",
		});
		getAccount.mockResolvedValue(null);
		const retry = await POST(keyedRequest(body));
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({
			id: CHANNEL_ID,
			replayed: true,
		});
		expect(create).toHaveBeenCalledTimes(1);
		expect(queueAdd).toHaveBeenCalledTimes(1);
		expect(updateMany).toHaveBeenCalledTimes(1);
	});
	it("rejects changed content under an already accepted key", async () => {
		await POST(keyedRequest({ plan: withAccount() }));
		const retry = await POST(
			keyedRequest({ plan: { ...withAccount(), name: "different" } }),
		);
		expect(retry.status).toBe(409);
		expect(await retry.json()).toMatchObject({
			details: { code: "CREATE_REQUEST_CONFLICT" },
		});
		expect(create).toHaveBeenCalledTimes(1);
	});
	it("keeps the receipt after deletion and refuses to recreate the paid resource", async () => {
		const body = { plan: withAccount() };
		await POST(keyedRequest(body));
		findUnique.mockResolvedValue(null);
		const retry = await POST(keyedRequest(body));
		expect(retry.status).toBe(410);
		expect(await retry.json()).toMatchObject({
			details: { code: "CREATE_REQUEST_GONE" },
		});
		expect(create).toHaveBeenCalledTimes(1);
	});
	it("leaves existing unkeyed API callers unchanged", async () => {
		const response = await POST(postRequest({ plan: withAccount() }));
		expect(response.status).toBe(201);
		expect(createRequestCreate).not.toHaveBeenCalled();
	});
	it.each([
		false,
		true,
	])("resolves a racing receipt insert; changed content: %s", async (changed) => {
		createRequestCreate.mockImplementationOnce(async ({ data }) => {
			createRequests.set(`LIVE_CHANNEL:${data.requestKey}`, {
				requestSha256: changed ? "a".repeat(64) : data.requestSha256,
				resourceId: "00000000-0000-4000-8000-0000000000cc",
			});
			throw {
				code: "P2002",
				meta: { target: null },
			};
		});
		findUnique.mockResolvedValue({
			id: "00000000-0000-4000-8000-0000000000cc",
			createdBy: verifiedActor,
			name: "winner",
			status: "CREATED",
		});
		const response = await POST(keyedRequest({ plan: withAccount() }));
		expect(response.status).toBe(changed ? 409 : 200);
		expect(await response.json()).toMatchObject(
			changed
				? { details: { code: "CREATE_REQUEST_CONFLICT" } }
				: { id: "00000000-0000-4000-8000-0000000000cc", replayed: true },
		);
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it("returns the accepted ERROR resource after an enqueue failure without enqueueing again", async () => {
		queueAdd.mockRejectedValueOnce(new Error("queue unavailable"));
		const body = { plan: withAccount() };
		const first = await POST(keyedRequest(body));
		expect(first.status).toBe(500);
		findUnique.mockResolvedValue({
			createdBy: verifiedActor,
			id: CHANNEL_ID,
			name: "created",
			status: "ERROR",
		});
		const retry = await POST(keyedRequest(body));
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({
			id: CHANNEL_ID,
			status: "ERROR",
			replayed: true,
		});
		expect(create).toHaveBeenCalledTimes(1);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it.each([
		["bitmovinEncodingId"],
		null,
	])("does not treat a resource unique constraint as a successful replay: %s", async (target) => {
		create.mockRejectedValueOnce({
			code: "P2002",
			meta: { target },
		});
		const response = await POST(keyedRequest({ plan: withAccount() }));
		expect(response.status).toBe(500);
		expect(createRequestCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});
	it.each([
		"",
		"has spaces",
		"a".repeat(201),
	])("refuses an invalid key before creating: %s", async (key) => {
		const response = await POST(keyedRequest({ plan: withAccount() }, key));
		expect(response.status).toBe(400);
		expect(create).not.toHaveBeenCalled();
	});
	it.each([
		"verificationKey",
		"requestSha256",
		"verificationDispatch",
	])("does not combine an ordinary key with %s", async (field) => {
		const response = await POST(
			keyedRequest({ plan: withAccount(), [field]: null }),
		);
		expect(response.status).toBe(400);
		expect(create).not.toHaveBeenCalled();
	});
});
