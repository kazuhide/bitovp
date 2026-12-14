import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const queryRaw = vi.fn();
const org = "00000000-0000-4000-8000-000000000001";
vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: { organizationId: org },
		prisma: { liveChannelRun: { findMany }, $queryRaw: queryRaw },
	}),
}));

import { GET } from "./route";

const ID = "00000000-0000-4000-8000-0000000000e1";

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("GRAFANA_BITOVP_ORG_ID", "other");
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/live-channels/[id]/runs (ledger #108 PR4)", () => {
	it("lists the run history newest-first, C6-capped, lean select", async () => {
		findMany.mockResolvedValueOnce([
			{ id: "r2", seq: 2, status: "RUNNING" },
			{ id: "r1", seq: 1, status: "STOPPED" },
		]);
		const res = await GET(new Request("http://test"), {
			params: Promise.resolve({ id: ID }),
		});
		expect(res.status).toBe(200);
		const args = findMany.mock.calls[0]?.[0] as {
			orderBy: unknown;
			take: number;
			select: Record<string, boolean>;
		};
		expect(args.orderBy).toEqual({ seq: "desc" });
		expect(args.take).toBe(100);
		// Lean: assert the ALLOWED set, not a deny-list of two names —
		// review-245 measured the deny-list's blind spot (a planted
		// liveToVod: true stayed GREEN while the list got heavy). The
		// enumerate-vs-name lesson, applied to a select.
		expect(Object.keys(args.select).sort()).toEqual(
			[
				"id",
				"seq",
				"status",
				"bitmovinEncodingId",
				"aisaAnalysisId",
				"aisaStatus",
				"aisaObservedAt",
				"outputPrefix",
				"runningSince",
				"endedAt",
				// #160 PR1: the sampler's per-run queue time rides the history.
				"queueSeconds",
				"programStartAt",
				"programEndAt",
				"error",
				"lastHeartbeatAt",
				"createdAt",
			].sort(),
		);
		const json = (await res.json()) as { runs: { seq: number }[] };
		expect(json.runs.map((r) => r.seq)).toEqual([2, 1]);
		expect(queryRaw).not.toHaveBeenCalled();
	});

	it("limits receipt clocks to the selected channel and ended runs of the monitored organization", async () => {
		vi.stubEnv("GRAFANA_BITOVP_ORG_ID", org);
		const failed = "00000000-0000-4000-8000-000000025003";
		const stopped = "00000000-0000-4000-8000-000000025004";
		const endedAt = new Date("2025-01-01T00:01:00Z");
		const received = new Date("2025-01-01T00:15:01Z");
		findMany.mockResolvedValueOnce([
			{ id: failed, seq: 3, status: "ERROR", endedAt, lastHeartbeatAt: null },
			{ id: stopped, seq: 4, status: "STOPPED", endedAt },
			{ id: "running", seq: 2, status: "RUNNING", endedAt },
		]);
		queryRaw.mockResolvedValueOnce([{ id: failed, lastReceiptAt: received }]);
		const response = await GET(new Request("http://test"), {
			params: Promise.resolve({ id: ID }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			runs: [
				{
					id: failed,
					lastReceiptAt: received.toISOString(),
					lastHeartbeatAt: null,
				},
				{ id: stopped, lastReceiptAt: null },
				{ id: "running", lastReceiptAt: null },
			],
		});
		expect(queryRaw).toHaveBeenCalledTimes(1);
		const [parts, ...args] = queryRaw.mock.calls[0] ?? [];
		expect(args).toContain(ID);
		expect(args).toContainEqual([failed, stopped]);
		const sql = parts.join(" ");
		for (const constraint of [
			'h."createdAt"',
			'e."receivedAt"',
			'e."signatureValid"',
			'e."receiverTokenHash" IS NOT NULL',
			"e.raw->>'webhookId' ~*",
			"e.raw #>> '{encoding,id}'",
			'e."organizationId" = r."organizationId"',
			'h."liveChannelId" = r."liveChannelId"',
		])
			expect(sql).toContain(constraint);
	});

	it("400s a non-UUID id before touching the DB", async () => {
		const res = await GET(new Request("http://test"), {
			params: Promise.resolve({ id: "nope" }),
		});
		expect(res.status).toBe(400);
		expect(findMany).not.toHaveBeenCalled();
	});
});
