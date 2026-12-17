import { describe, expect, it } from "vitest";
import {
	adjacentTime,
	defaultMetrics,
	type MetricView,
	metricUrl,
	parseMetricView,
	pinTime,
	supportedKeys,
	timeWindow,
} from "./metric-window";

describe("shared run window", () => {
	const view: MetricView = { minutes: 30, keys: ["bit", "seg"], stream: "02" };
	it("centers earlier history, clamps short runs and keeps a pinned instant when changing range", () => {
		expect(timeWindow(500, 15_000, view)).toEqual({
			fromMs: 500,
			toMs: 15_000,
		});
		const pin = pinTime(view, 2_000_000, 0, 10_000_000);
		expect(timeWindow(0, 15_000_000, pin)).toEqual({
			fromMs: 1_100_000,
			toMs: 2_900_000,
		});
		const smaller = pinTime(
			{ ...pin, minutes: 15 },
			2_000_000,
			0,
			10_000_000,
			true,
		);
		expect(smaller.pin).toEqual({ at: 2_000_000, end: 2_450_000 });
		expect(pinTime(view, 0, 500, 15_000).pin).toEqual({ at: 500, end: 15_000 });
	});
	it("steps to events inside the domain including the bounds", () => {
		const bounds = { fromMs: 20, toMs: 55 };
		const times = [1, 10, 30, 50, 80];
		expect(adjacentTime(times, 23, -1, bounds)).toBe(20);
		expect(adjacentTime(times, 23, 1, bounds)).toBe(30);
		expect(adjacentTime(times, 50, 1, bounds)).toBe(55);
		expect(adjacentTime(times, 50, -1, bounds)).toBe(30);
	});
	it("preserves the exact run, stream, metrics, duration and selection in a detached window", () => {
		const pinned = pinTime(view, 3_450_000, 0, 10_000_000);
		const url = new URL(metricUrl("abc", "def", pinned), "https://local.test");
		expect(url.pathname).toBe("/live/abc/runs/def/metrics");
		expect(parseMetricView(Object.fromEntries(url.searchParams))).toEqual(
			pinned,
		);
	});
	it("keeps sub-millisecond cursor steps and URL selection, with whole-millisecond request bounds", () => {
		const start = Date.parse("2026-12-17T10:00:00Z");
		const a = start + 1000.123,
			b = start + 1000.678;
		const pin = pinTime(view, b, start, start + 3600000, true);
		const earlier = pinTime(
			pin,
			adjacentTime(
				[a, b],
				pin.pin?.at ?? 0,
				-1,
				timeWindow(start, start + 3600000, pin),
			),
			start,
			start + 3600000,
		);
		const url = new URL(metricUrl("a", "b", earlier), "https://local.test");
		expect(parseMetricView(Object.fromEntries(url.searchParams))?.pin).toEqual({
			at: a,
			end: start + 1800000,
		});
	});
	it("initially omits unsupported metrics", () => {
		expect(defaultMetrics(supportedKeys(false, false))).toEqual(["bit", "seg"]);
		expect(defaultMetrics(supportedKeys(true, true))).toEqual([
			"bit",
			"seg",
			"hls",
			"rebuf",
		]);
	});
});
