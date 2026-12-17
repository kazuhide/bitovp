import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AuthContextError,
	type AuthenticatedContext,
} from "@/lib/auth/tenancy";
import { metricScope } from "@/lib/server/run-metrics-access";
import { MetricWindow } from "../../../metric-standalone";
import RunMetricsPage from "./page";

const { context, find, latest } = vi.hoisted(() => ({
	latest: vi.fn(),
	context: vi.fn(),
	find: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: context }));
vi.mock("../../../metric-standalone", () => ({ MetricWindow: () => null }));
vi.mock("next/navigation", () => ({
	notFound: () => {
		throw new Error("not found");
	},
}));

const id = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const organizationId = "33333333-3333-4333-8333-333333333333";
const user = "44444444-4444-4444-8444-444444444444";
const other = "55555555-5555-4555-8555-555555555555";
const tenant: AuthenticatedContext = {
	actorUserId: user,
	effectiveUserId: user,
	actor: `user:${user}`,
	role: "OPERATOR",
	actorRole: "OPERATOR",
	isImpersonating: false,
	platformOwner: false,
	organizationId,
	organizationName: "internal",
	targetDisplayName: null,
};
const admin: AuthenticatedContext = {
	...tenant,
	role: "ADMIN",
	actorRole: "ADMIN",
};
const start = Date.parse("2026-12-17T10:00:00Z");
const minute = 60_000;
const end = start + 30 * minute;
const now = end + 10 * minute;
const channel = {
	name: "Studio",
	plan: { liveManifests: [{ kind: "HLS" }], private: "hidden plan" },
	stepLog: [{ response: "hidden" }],
};
const run = {
	id: runId,
	liveChannelId: id,
	seq: 42,
	liveChannel: channel,
	createdAt: new Date(start - minute),
	runningSince: new Date(start),
	endedAt: new Date(end),
	status: "STOPPED",
	bitmovinEncodingId: "internal-encoding",
	stepLog: [{ response: "sensitive" }],
};
const asUser = (principal: AuthenticatedContext | undefined) =>
	context.mockResolvedValue({
		tenant: principal,
		prisma: { liveChannelRun: { findFirst: find }, $queryRaw: latest },
	});
const open = (
	query: Record<string, string | string[] | undefined> = {},
	params = { id, runId },
) =>
	RunMetricsPage({
		params: Promise.resolve(params),
		searchParams: Promise.resolve(query),
	});

describe("standalone run monitoring page", () => {
	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(now);
		vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
		vi.stubEnv("BITOVP_AISA_LIVE_ORGANIZATION_IDS", organizationId);
		vi.stubEnv("GRAFANA_BITOVP_ORG_ID", organizationId);
		vi.stubEnv("BITOVP_ANALYTICS_GATEWAY_URL", "http://analytics:8080");
		vi.stubEnv("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS", "120");
		vi.stubGlobal("fetch", vi.fn());
		asUser(tenant);
		find.mockResolvedValue(run);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it("pins the URL's channel and run and serializes only display props", async () => {
		const at = start + 19 * minute;
		const result = await open({
			metrics: "bit,rebuf",
			minutes: "15",
			streamId: "2",
			at: String(at),
			end: String(end),
		});
		expect(find).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: { id: runId, liveChannelId: id },
				select: expect.objectContaining({
					lastHeartbeat: true,
					lastHeartbeatPushAt: true,
					aisaAnalysisId: true,
					aisaStatus: true,
					aisaSnapshot: true,
					stepLog: true,
					liveChannel: {
						select: expect.objectContaining({
							origin: true,
							plan: true,
							stepLog: true,
						}),
					},
				}),
			}),
		);
		expect(result.type).toBe(MetricWindow);
		expect(result.props).toStrictEqual({
			channelId: id,
			runId,
			name: "Studio",
			seq: 42,
			status: "STOPPED",
			start,
			end,
			now,
			hls: true,
			initial: {
				keys: ["bit", "rebuf"],
				minutes: 15,
				stream: "2",
				pin: { at, end },
			},
			access: {
				actor: user,
				user,
				organizationId,
				role: "OPERATOR",
				scope: metricScope(tenant),
				available: true,
				intervalSeconds: 120,
			},
		});
		expect(fetch).not.toHaveBeenCalled();
	});
	it("allows a legacy active run without claiming HLS or playback availability", async () => {
		find.mockResolvedValue({
			...run,
			runningSince: null,
			status: "RUNNING",
			endedAt: null,
			bitmovinEncodingId: null,
			liveChannel: { ...channel, plan: { liveManifests: [{ kind: "DASH" }] } },
		});
		expect((await open()).props).toMatchObject({
			start: run.createdAt.getTime(),
			end: undefined,
			hls: false,
			initial: { minutes: 30, keys: [] },
			access: { available: false },
		});
	});
	it("uses the fixed legacy boundary for popup pins and clears it on resume", async () => {
		const legacy = {
			...run,
			status: "ERROR",
			endedAt: null,
			lastHeartbeat: { at: new Date(end - 2000).toISOString() },
			lastHeartbeatAt: new Date(end - 2000),
			lastHeartbeatPushAt: new Date(end - 1000),
		};
		find.mockResolvedValue(legacy);
		latest
			.mockResolvedValueOnce([{ atMs: end }])
			.mockResolvedValueOnce([{ atMs: end }]);
		expect((await open()).props).toMatchObject({ start, end, status: "ERROR" });
		await expect(
			open({ at: String(end + 1), end: String(end + 1) }),
		).rejects.toThrow("not found");
		expect(latest).toHaveBeenCalledTimes(2);
		latest.mockClear();
		find.mockResolvedValue({ ...legacy, status: "RUNNING" });
		expect((await open()).props.end).toBeUndefined();
		expect(latest).not.toHaveBeenCalled();
	});
	it("uses a retained sample when the legacy heartbeat clock is missing, or the start without evidence", async () => {
		find.mockResolvedValue({
			...run,
			status: "STOPPED",
			endedAt: null,
			lastHeartbeat: {},
			lastHeartbeatAt: new Date(now),
		});
		latest
			.mockResolvedValueOnce([{ atMs: end }])
			.mockResolvedValueOnce([{ atMs: null }]);
		expect((await open()).props).toMatchObject({
			start,
			end,
			status: "STOPPED",
		});
		expect((await open()).props).toMatchObject({
			start,
			end: start,
			status: "STOPPED",
		});
		expect(latest).toHaveBeenCalledTimes(2);
	});
	it.each([
		null,
		{ ...run, id: other },
		{ ...run, liveChannelId: other },
	])("never falls back to another run or channel %#", async (record) => {
		find.mockResolvedValue(record);
		await expect(open()).rejects.toThrow("not found");
		expect(find).toHaveBeenCalledTimes(1);
	});
	it("rejects absent tenants, viewers and an expired session before reading a run", async () => {
		asUser(undefined);
		await expect(open()).rejects.toThrow("not found");
		asUser({ ...tenant, role: "VIEWER" });
		await expect(open()).rejects.toThrow("not found");
		const expired = new AuthContextError(401, "session expired");
		context.mockRejectedValueOnce(expired);
		await expect(open()).rejects.toBe(expired);
		expect(find).not.toHaveBeenCalled();
	});
	it("rebuilds the display scope when authorization changes", async () => {
		const initial = await open();
		for (const principal of [
			admin,
			{ ...tenant, organizationId: other },
			{
				...tenant,
				actor: `user:${other}`,
				actorUserId: other,
				effectiveUserId: other,
			},
			{ ...tenant, effectiveUserId: other, isImpersonating: true },
		]) {
			asUser(principal);
			const next = await open();
			expect(next.props.access.scope).not.toBe(initial.props.access.scope);
			expect(next.key).not.toBe(initial.key);
		}
		vi.stubEnv("GRAFANA_BITOVP_ORG_ID", other);
		asUser(tenant);
		expect((await open()).props.access.available).toBe(false);
	});
	it.each([
		{ liveChannel: { ...channel, origin: "AISA_IMPORTED" } },
		{
			liveChannel: { ...channel, plan: { start: { aiSceneAnalysisLive: {} } } },
		},
		{
			liveChannel: {
				...channel,
				stepLog: [{ kind: "CREATE_AISA_LIVE_ANALYSIS" }],
			},
		},
		{ stepLog: [{ kind: "CREATE_AISA_LIVE_ANALYSIS" }] },
		{ aisaAnalysisId: other },
		{ aisaStatus: "RUNNING" },
		{ aisaSnapshot: { private: "analysis" } },
	])("applies the AISA policy to persisted evidence %#", async (binding) => {
		find.mockResolvedValue({ ...run, ...binding });
		await expect(open()).rejects.toThrow("not found");
		asUser(admin);
		const result = await open();
		expect(result.props.runId).toBe(runId);
		expect(JSON.stringify(result.props)).not.toContain("analysis");
		vi.stubEnv("BITOVP_AISA_LIVE_ORGANIZATION_IDS", other);
		await expect(open()).rejects.toThrow("not found");
	});

	it("rejects malformed path IDs before resolving access", async () => {
		await expect(open({}, { id: "bad", runId })).rejects.toThrow("not found");
		await expect(open({}, { id, runId: "42" })).rejects.toThrow("not found");
		expect(context).not.toHaveBeenCalled();
	});
	it.each([
		{ metrics: "bit,unknown" },
		{ metrics: "bit,bit" },
		{ metrics: ["bit", "seg"] },
		{ minutes: "90" },
		{ streamId: "12345678901" },
		{ organizationId: other },
		{ scope: "forged" },
		{ runId: other },
		{ at: String(start) },
		{ at: String(end), end: String(start) },
		{ minutes: "15", at: String(start), end: String(end) },
	])("rejects invalid selectors before resolving access %#", async (query) => {
		await expect(open(query)).rejects.toThrow("not found");
		expect(context).not.toHaveBeenCalled();
	});
	it("checks pinned times against this run and the server clock", async () => {
		for (const at of [start - 1, end + minute]) {
			await expect(open({ at: String(at), end: String(at) })).rejects.toThrow(
				"not found",
			);
		}
		find.mockResolvedValue({ ...run, status: "RUNNING", endedAt: null });
		await expect(
			open({ at: String(end), end: String(now + minute) }),
		).rejects.toThrow("not found");
	});
});
