import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AuthContextError,
	type AuthenticatedContext,
} from "@/lib/auth/tenancy";
import { metricScope } from "@/lib/server/run-metrics-access";
import { GET } from "./route";

const { context, find, read, playback, aisa } = vi.hoisted(() => ({
	context: vi.fn(),
	find: vi.fn(),
	read: vi.fn(),
	playback: vi.fn(),
	aisa: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: context }));
vi.mock("@/lib/server/run-playback-metrics", () => ({
	readRunPlaybackMetrics: playback,
}));
vi.mock("@/lib/server/aisa-live-access", () => ({
	aisaLiveAccessAllowed: aisa,
}));

const id = "150b6249-c46e-424f-9bd6-7950609b87ec";
const runId = "813f8583-25c8-4571-9db8-418ea140fd23";
const organizationId = "6a70922a-e895-4d44-95be-8c8662284359";
const actorUserId = "dfd9957b-f18d-4e10-8ef6-409e7fad076a";
const tenant: AuthenticatedContext = {
	organizationId,
	actorUserId,
	effectiveUserId: actorUserId,
	role: "OPERATOR",
	actorRole: "OPERATOR",
	actor: `user:${actorUserId}`,
	isImpersonating: false,
	organizationName: "test",
	targetDisplayName: null,
	platformOwner: false,
};
const prisma = { liveChannelRun: { findFirst: find }, $queryRaw: read };
const base = Date.parse("2026-11-17T10:00:00Z");
const iso = (sec: number) => new Date(base + sec * 1000).toISOString();
const liveChannel = {
	name: "test channel",
	plan: { liveManifests: [{ kind: "HLS" }] },
};
const run = {
	liveChannelId: id,
	id: runId,
	bitmovinEncodingId: "encoding-private",
	status: "RUNNING",
	createdAt: new Date(base),
	endedAt: null,
	liveChannel,
	stepLog: [{ private: "sensitive" }],
};
const defaults = { from: iso(0), to: iso(1800), metrics: "bit,hls" };
const header = "x-bitovp-metrics-scope";
function get(
	overrides: Record<string, string> = {},
	scope?: string,
	tail = "",
) {
	const params = new URLSearchParams({ ...defaults, ...overrides });
	return GET(
		new Request(
			`http://localhost/api/live-channels/${id}/runs/${runId}/metrics?${params}${tail}`,
			{
				headers: scope === undefined ? {} : { [header]: scope },
			},
		),
		{ params: Promise.resolve({ id, runId }) },
	);
}
function point(seconds: number, value: number | null, key = "bit") {
	return {
		key,
		at: base + seconds * 1000,
		value,
		reason: value === null ? "missing" : null,
		intervalMs: null,
		source: "poll",
	};
}
const response = {
	streamIds: ["7"],
	points: [point(1, 0), point(2, null), point(3, 2.5)],
};

describe("GET run metrics", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(base + 3600_000);
		context.mockResolvedValue({ tenant, prisma });
		find.mockResolvedValue(run);
		read.mockResolvedValue([response]);
		aisa.mockReturnValue(false);
		playback.mockResolvedValue([
			{ key: "views", state: "ok", points: [], unit: "viewers" },
		]);
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	it.each<Record<string, string>>([
		{ from: iso(1800) },
		{ to: iso(-1) },
		{ to: iso(3600.001) },
		{ from: "invalid" },
		{ from: iso(0).slice(0, -1) },
		{ metrics: "" },
		{ metrics: "bit,bit" },
		{ metrics: "fps,views,foo" },
		{ streamId: "../x" },
		{ streamId: "12345678901" },
		{ organizationId },
		{ licenseKey: "attacker" },
		{ unknown: "x" },
	])("rejects invalid bounds, inputs and uncontrolled selectors %o", async (change) => {
		const result = await get(change);
		expect(result.status).toBe(400);
		expect(result.headers.get("cache-control")).toBe("private, no-store");
		expect(context).not.toHaveBeenCalled();
	});
	it("rejects repeated query parameters and malformed resource identifiers before reading data", async () => {
		expect((await get({}, undefined, "&metrics=views")).status).toBe(400);
		expect(
			(
				await GET(new Request("http://localhost"), {
					params: Promise.resolve({ id: "invalid", runId }),
				})
			).status,
		).toBe(400);
		expect(context).not.toHaveBeenCalled();
	});
	it("scopes operator reads, keeps zero distinct from null, and only emits the selected DTO", async () => {
		const scope = metricScope(tenant);
		const result = await get({ metrics: "bit,views,hls" }, scope);
		expect(result.status).toBe(200);
		expect(result.headers.get("cache-control")).toBe("private, no-store");
		expect(result.headers.get(header)).toBe(scope);
		expect(find).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: runId, liveChannelId: id } }),
		);
		expect(read.mock.calls[0]?.[0].values).toEqual(
			expect.arrayContaining([organizationId, id, runId, "encoding-private"]),
		);
		const body = await result.json();
		expect(body).toMatchObject({
			channelId: id,
			runId,
			from: iso(0),
			to: iso(1800),
			status: "RUNNING",
			serverNow: iso(3600),
			streamIds: ["7"],
		});
		expect(body.series).toMatchObject([
			{
				key: "bit",
				unit: "Mbps",
				streamId: "7",
				state: "partial",
				lastObservedAt: iso(3),
				points: [
					{ at: iso(1), value: 0 },
					{ at: iso(2), value: null, reason: "missing" },
					{ at: iso(3), value: 2.5 },
				],
			},
			{ key: "views", unit: "viewers" },
			{ key: "hls", state: "empty" },
		]);
		expect(JSON.stringify(body)).not.toMatch(
			/encoding-private|sensitive|organizationId|stepLog/,
		);
	});
	it("denies a changed principal, viewer, wrong tenant and mismatched run before loading rows", async () => {
		for (const update of [
			{ actorUserId: runId },
			{ effectiveUserId: runId },
			{ organizationId: id },
			{ role: "VIEWER" as const },
			{ isImpersonating: true },
		]) {
			context.mockResolvedValueOnce({
				tenant: { ...tenant, ...update },
				prisma,
			});
			expect((await get({}, metricScope(tenant))).status).toBe(403);
		}
		context.mockResolvedValueOnce({
			tenant: { ...tenant, role: "VIEWER" },
			prisma,
		});
		expect((await get()).status).toBe(403);
		expect(find).not.toHaveBeenCalled();
		find.mockResolvedValueOnce(null);
		expect((await get()).status).toBe(404);
		context.mockRejectedValueOnce(new AuthContextError(401, "expired"));
		expect((await get()).status).toBe(401);
		expect(read).not.toHaveBeenCalled();
		expect(playback).not.toHaveBeenCalled();
	});
	it("checks every AISA binding and revalidates an authorized account", async () => {
		for (const binding of [
			{ liveChannel: { ...liveChannel, origin: "AISA_IMPORTED" } },
			{ liveChannel: { plan: { start: { aiSceneAnalysisLive: {} } } } },
			{ aisaAnalysisId: "bound" },
			{ aisaSnapshot: {} },
		]) {
			find.mockResolvedValueOnce({ ...run, ...binding });
			expect((await get({ metrics: "bit,views" })).status).toBe(403);
		}
		expect(read).not.toHaveBeenCalled();
		expect(playback).not.toHaveBeenCalled();
		aisa.mockReturnValueOnce(true);
		find.mockResolvedValueOnce({ ...run, aisaAnalysisId: "bound" });
		expect((await get()).status).toBe(200);
		expect(aisa).toHaveBeenCalledWith(tenant);
	});
	it("clips requests to the run, passes the exact server-selected playback identity, and excludes disjoint intervals", async () => {
		find.mockResolvedValue({
			...run,
			status: "STOPPED",
			endedAt: new Date(base + 60_000),
		});
		const result = await get({ metrics: "views", from: iso(-60) });
		expect(await result.json()).toMatchObject({
			from: iso(0),
			to: iso(60),
			endedAt: iso(60),
			status: "STOPPED",
		});
		expect(playback).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId,
				encodingId: run.bitmovinEncodingId,
				keys: ["views"],
				fromMs: base,
				toMs: base + 60_000,
			}),
		);
		const disjoint = await get({ from: iso(100), metrics: "views,bit" });
		expect(await disjoint.json()).toMatchObject({
			from: iso(60),
			to: iso(60),
			series: [{ state: "empty" }, { state: "empty" }],
		});
		expect(playback).toHaveBeenCalledTimes(1);
		expect(read).not.toHaveBeenCalled();
	});
	it("clips ongoing requests to server now and separates DASH-only output from actual gaps", async () => {
		find.mockResolvedValueOnce({
			...run,
			liveChannel: { plan: { liveManifests: [{ kind: "DASH" }] } },
		});
		const result = await get({ to: iso(3700), from: iso(300) });
		expect(await result.json()).toMatchObject({
			to: iso(3600),
			series: [
				{ key: "bit", state: "stale" },
				{ key: "hls", state: "unsupported" },
			],
		});
	});
	it("preserves input choice across gaps but rejects foreign streams before any playback query", async () => {
		read.mockResolvedValueOnce([{ streamIds: ["3", "7"], points: [] }]);
		const ambiguous = await get();
		expect(await ambiguous.json()).toMatchObject({
			streamIds: ["3", "7"],
			series: [{ streamId: null, state: "empty" }, { state: "empty" }],
		});
		read
			.mockResolvedValueOnce([{ streamIds: [], points: [] }])
			.mockResolvedValueOnce([{ found: true }]);
		expect(await (await get({ streamId: "7" })).json()).toMatchObject({
			streamIds: ["7"],
			series: [{ streamId: "7", state: "empty" }, { state: "empty" }],
		});
		read
			.mockResolvedValueOnce([response])
			.mockResolvedValueOnce([{ found: false }]);
		expect((await get({ streamId: "3", metrics: "bit,views" })).status).toBe(
			400,
		);
		expect(playback).not.toHaveBeenCalled();
	});
	it("reports failed sources independently and hides database details", async () => {
		read.mockRejectedValue(new Error("sensitive"));
		const result = await get({ metrics: "bit,views" });
		expect(result.status).toBe(200);
		expect(await result.json()).toMatchObject({
			series: [{ state: "error" }, { state: "ok" }],
		});
		playback.mockRejectedValue(new Error("sensitive"));
		const failed = await get({ metrics: "bit,views" });
		expect(failed.status).toBe(503);
		expect(await failed.text()).not.toMatch(/sensitive/);
	});
	it("shares only identical in-flight reads, never a different principal or completed result", async () => {
		const gate = Promise.withResolvers<unknown[]>();
		read.mockImplementation(() => gate.promise);
		context
			.mockResolvedValueOnce({ tenant, prisma })
			.mockResolvedValueOnce({ tenant, prisma })
			.mockResolvedValueOnce({
				tenant: { ...tenant, actorUserId: id },
				prisma,
			});
		const requests = [
			get(),
			get(),
			get(),
			get({ to: iso(60) }),
			get({ metrics: "fps" }),
		];
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
		gate.resolve([response]);
		await Promise.all(requests);
		await get();
		expect(read).toHaveBeenCalledTimes(5);
		expect(find).toHaveBeenCalledTimes(6);
	});
	it("preserves distinct provider timestamps within one millisecond", async () => {
		read.mockResolvedValueOnce([
			{ streamIds: ["7"], points: [point(0.000123, 1), point(0.000678, 2)] },
		]);
		const body = await (await get({ metrics: "bit" })).json();
		expect(body.series[0].points).toMatchObject([
			{ at: "2026-11-17T10:00:00.000123Z", value: 1 },
			{ at: "2026-11-17T10:00:00.000678Z", value: 2 },
		]);
	});
	it("returns only the newest 3,600 points in ascending order and exposes the retained boundary", async () => {
		read.mockResolvedValueOnce([
			{
				streamIds: ["7"],
				points: Array.from({ length: 3601 }, (_, i) => point(i, 0)),
			},
		]);
		const body = await (await get({ metrics: "bit", to: iso(3600) })).json();
		expect(body.series[0].points).toHaveLength(3600);
		expect(body.series[0].points[0].at).toBe(iso(1));
		expect(body.series[0]).toMatchObject({
			lastObservedAt: iso(3600),
			truncated: true,
			state: "partial",
		});
	});
});
