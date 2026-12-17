import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	readRunPlaybackMetrics,
	runPlaybackConfig,
} from "./run-playback-metrics";

const tenant = "a062919b-c6c4-4d3e-8a5d-b50643b2e39d";
const endpoint = "http://analytics:8080";
const minute = 60_000;
const start = Date.parse("2026-12-17T10:18:00.000Z");
const request = {
	organizationId: tenant,
	encodingId: "b77cb397-e627-4dc4-b072-5d2d3a69d070",
	keys: ["rebuf", "views"] as const,
	fromMs: start - 2_000,
	toMs: start + 4 * minute + 2_000,
	nowMs: start + 3 * minute + 1_000,
};
const call = vi.fn<typeof fetch>();
const license = (name = "Production", licenseKey = "bitovp") =>
	Response.json({ data: { result: { items: [{ licenseKey, name }] } } });
const frame = (metric: string, rows: unknown[][], rowCount = rows.length) =>
	Response.json({
		data: {
			result: {
				rows,
				rowCount,
				columnLabels: ["TIMESTAMP", metric].map((key) => ({ key, label: key })),
			},
		},
	});
const ratio = "REBUFFER_PERCENTAGE";
const count = "MAX_CONCURRENTVIEWERS";

describe("Live playback via the selected organization's Analytics gateway", () => {
	beforeEach(() => {
		vi.stubEnv("GRAFANA_BITOVP_ORG_ID", tenant);
		vi.stubEnv("BITOVP_ANALYTICS_GATEWAY_URL", endpoint);
		vi.stubEnv("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS", undefined);
		vi.stubGlobal("fetch", call.mockReset());
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});
	it("describes an available integration without issuing a query or disclosing the URL", () => {
		expect(runPlaybackConfig(tenant)).toEqual({
			available: true,
			intervalSeconds: 60,
		});
		for (const seconds of [10, 120, 3600]) {
			vi.stubEnv("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS", String(seconds));
			expect(runPlaybackConfig(tenant).intervalSeconds).toBe(seconds);
		}
		for (const invalid of ["-1", "9", "3601", "1e3"]) {
			vi.stubEnv("BITMOVIN_ANALYTICS_QUERY_INTERVAL_SECONDS", invalid);
			expect(runPlaybackConfig(tenant).available).toBe(false);
		}
		expect(call).not.toHaveBeenCalled();
	});
	it.each([
		"",
		"ftp://analytics",
		"http://user@analytics",
		"http://analytics/path",
		"http://analytics?q=x",
		"http://analytics#frag",
	])("rejects non-origin configuration %s", async (value) => {
		vi.stubEnv("BITOVP_ANALYTICS_GATEWAY_URL", value);
		expect(runPlaybackConfig(tenant).available).toBe(false);
		const result = await readRunPlaybackMetrics(request);
		expect(result.map((s) => s.state)).toEqual(["unlinked", "unlinked"]);
		expect(call).not.toHaveBeenCalled();
	});
	it("never broadens an unbound request or reads playback for heartbeat-only selections", async () => {
		for (const change of [
			{ organizationId: "other" },
			{ organizationId: undefined },
			{ encodingId: null },
			{ encodingId: "" },
			{ encodingId: " " },
		]) {
			const rows = await readRunPlaybackMetrics({ ...request, ...change });
			expect(rows.map((s) => s.state)).toEqual(["unlinked", "unlinked"]);
		}
		expect(await readRunPlaybackMetrics({ ...request, keys: ["hls"] })).toEqual(
			[],
		);
		expect(call).not.toHaveBeenCalled();
	});
	it.each([
		["Preview", "bitovp"],
		["Configured audience", "bitovp"],
		["Production", "unexpected"],
	])("rejects audience %s / %s before sending an encoding ID", async (name, alias) => {
		call.mockResolvedValueOnce(license(name, alias));
		const result = await readRunPlaybackMetrics(request);
		expect(result.map((s) => s.state)).toEqual(["unlinked", "unlinked"]);
		expect(call).toHaveBeenCalledTimes(1);
		expect(call.mock.calls[0]?.[0]).toBe(`${endpoint}/analytics/licenses`);
	});
	it("queries panels 14A and 8 for the exact run, converting neither ratios nor observed zeroes", async () => {
		call
			.mockResolvedValueOnce(license())
			.mockResolvedValueOnce(
				frame(
					ratio,
					[
						[start, 0],
						[start + minute, null],
						[start + 2 * minute, 0.0382],
						[start + 3 * minute, null],
					],
					2,
				),
			)
			.mockResolvedValueOnce(
				frame(
					count,
					[
						[start, 2],
						[start + minute, 0],
						[start + 2 * minute, 4],
						[start + 3 * minute, null],
					],
					3,
				),
			);
		const [rebuf, views] = await readRunPlaybackMetrics(request);
		expect(call.mock.calls.map((c) => c[0])).toEqual([
			`${endpoint}/analytics/licenses`,
			`${endpoint}/analytics/queries/avg`,
			`${endpoint}/analytics/metrics/MAX_CONCURRENTVIEWERS`,
		]);
		for (const [, init] of call.mock.calls)
			expect(init).toMatchObject({ redirect: "error", cache: "no-store" });
		const query = (index: number) =>
			JSON.parse(String(call.mock.calls[index]?.[1]?.body));
		const base = {
			licenseKey: "bitovp",
			interval: "MINUTE",
			groupBy: [],
			orderBy: [],
			start: "2026-12-17T10:18:00.000Z",
			end: "2026-12-17T10:21:00.000Z",
			filters: [
				{ name: "VIDEO_ID", operator: "EQ", value: request.encodingId },
			],
		};
		expect(query(1)).toEqual({ ...base, dimension: ratio });
		expect(query(2)).toEqual({ ...base, metric: count });
		expect(rebuf).toMatchObject({
			key: "rebuf",
			state: "partial",
			unit: "ratio",
			lastObservedAt: "2026-12-17T10:20:00.000Z",
			truncated: false,
		});
		expect(rebuf?.points).toEqual([
			{
				at: "2026-12-17T10:18:00.000Z",
				until: "2026-12-17T10:19:00.000Z",
				source: "analytics",
				value: 0,
			},
			{
				at: "2026-12-17T10:19:00.000Z",
				until: "2026-12-17T10:20:00.000Z",
				source: "analytics",
				value: null,
				reason: "missing",
			},
			{
				at: "2026-12-17T10:20:00.000Z",
				until: "2026-12-17T10:21:00.000Z",
				source: "analytics",
				value: 0.0382,
			},
		]);
		expect(views).toMatchObject({ key: "views", state: "ok", unit: "viewers" });
		expect(views?.points.map((p) => p.value)).toEqual([2, 0, 4]);
	});
	it("does not query an unfinished minute, and keeps confirmed empty minutes unknown", async () => {
		const empty = await readRunPlaybackMetrics({
			...request,
			toMs: start + minute - 1,
		});
		expect(empty.map((s) => s.state)).toEqual(["empty", "empty"]);
		expect(call).not.toHaveBeenCalled();
		call
			.mockResolvedValueOnce(license())
			.mockResolvedValueOnce(frame(count, []));
		const [series] = await readRunPlaybackMetrics({
			...request,
			keys: ["views"],
			toMs: start + 2 * minute + 999,
		});
		expect(series).toMatchObject({
			key: "views",
			state: "empty",
			lastObservedAt: null,
		});
		expect(series?.points.map((p) => p.value)).toEqual([null, null]);
	});
	it("isolates a series failure and strips private diagnostics", async () => {
		call
			.mockResolvedValueOnce(license())
			.mockRejectedValueOnce(new Error("private"))
			.mockResolvedValueOnce(frame(count, [[start, 0]]));
		const result = await readRunPlaybackMetrics(request);
		expect(result.map((s) => s.state)).toEqual(["error", "partial"]);
		expect(JSON.stringify(result)).not.toContain("private");
		expect(result[1]?.points.map((p) => p.value)).toEqual([0, null, null]);
	});
	it.each([
		{
			issue: "duplicate",
			rows: [
				[start, 0],
				[start, 1],
			],
		},
		{ issue: "partial minute", rows: [[start + 1, 0]] },
		{ issue: "outside", rows: [[start - minute, 1]] },
		{ issue: "open minute", rows: [[start + 3 * minute, 1]] },
		{ issue: "invalid value", rows: [[start, false]] },
		{ issue: "wrong metric", rows: [[start, 0]], metric: "ERROR_PERCENTAGE" },
	])("fails closed on $issue", async ({ rows, metric }) => {
		call
			.mockResolvedValueOnce(license())
			.mockResolvedValueOnce(frame(metric ?? ratio, rows));
		const [result] = await readRunPlaybackMetrics({
			...request,
			keys: ["rebuf"],
		});
		expect(result).toMatchObject({ state: "error", points: [] });
	});
	it("keeps the upper bound exclusive for a full hour and never reports an extra minute", async () => {
		const rows = Array.from({ length: 61 }, (_, i) => [
			start + i * minute,
			i === 60 ? null : i,
		]);
		call
			.mockResolvedValueOnce(license())
			.mockResolvedValueOnce(frame(count, rows, 60));
		const toMs = start + 60 * minute;
		const [series] = await readRunPlaybackMetrics({
			...request,
			fromMs: start,
			toMs,
			nowMs: toMs,
			keys: ["views"],
		});
		expect(series?.state).toBe("ok");
		expect(series?.points).toHaveLength(60);
		expect(series?.points.at(-1)).toMatchObject({
			until: new Date(toMs).toISOString(),
			value: 59,
		});
	});
	it("rejects non-observations even when the gateway reports a number", async () => {
		call
			.mockResolvedValueOnce(license())
			.mockResolvedValueOnce(frame(ratio, [[start, 0]], 0))
			.mockResolvedValueOnce(frame(count, [[start, 1.3]]));
		const result = await readRunPlaybackMetrics(request);
		expect(result.map((s) => s.state)).toEqual(["error", "error"]);
	});
	it("does not expose a gateway error, oversized result or invalid JSON", async () => {
		for (const response of [
			new Response("provider key", { status: 503 }),
			new Response("x".repeat(90_000)),
			new Response("{"),
		]) {
			call.mockResolvedValueOnce(response);
			const result = await readRunPlaybackMetrics(request);
			expect(result.map((s) => s.state)).toEqual(["error", "error"]);
			expect(JSON.stringify(result)).not.toContain("provider key");
		}
	});
});
