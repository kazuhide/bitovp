import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MetricPoint, MetricSeries } from "@/lib/run-metrics";
import { renderLocalized } from "@/test/render";
import { MetricPlots } from "./metric-plots";
import {
	formatMetricValue,
	observationMs,
	plotTime,
	readMetric,
	samples,
} from "./metric-plots-model";
import { plotPaths } from "./metric-plots-paths";

const stamp = (ms: number) => new Date(ms).toISOString();
const sample = (ms: number, value: number | null): MetricPoint => ({
	at: stamp(ms),
	value,
	source: "poll",
});
const bucket = (ms: number, value: number | null): MetricPoint => ({
	...sample(ms, value),
	until: stamp(ms + 60_000),
	source: "analytics",
});
function row(
	points: MetricPoint[],
	values: Partial<MetricSeries> = {},
): MetricSeries {
	return {
		key: "bit",
		state: "ok",
		streamId: "1",
		unit: "Mbps",
		truncated: false,
		fetchedAt: stamp(200_000),
		lastObservedAt: points.at(-1)?.at ?? null,
		points,
		...values,
	};
}
const playback = row(
	[bucket(0, 0.0382), bucket(60_000, null), bucket(120_000, 0)],
	{ key: "rebuf", unit: "ratio" },
);
const props = {
	series: [row([sample(0, 0), sample(20_000, 2.46)]), playback],
	fromMs: 0,
	toMs: 180_000,
	atMs: 30_000,
	following: false,
	onHover: vi.fn(),
	onPick: vi.fn(),
	onStep: vi.fn(),
	onReset: vi.fn(),
};

describe("run metric plots", () => {
	it("keeps two observations within one millisecond individually selectable and labeled", () => {
		const start = Date.parse("2026-12-17T10:18:00.000Z");
		const pair = row([
			{ ...sample(start, 1), at: "2026-12-17T10:18:00.000123Z" },
			{ ...sample(start, 9), at: "2026-12-17T10:18:00.000678Z" },
		]);
		const earlier = observationMs("2026-12-17T10:18:00.000123Z");
		const later = observationMs("2026-12-17T10:18:00.000678Z");
		expect(observationMs(stamp(start + 456))).toBe(start + 456);
		expect(earlier).toBe(start + 0.123);
		expect(later).toBe(start + 0.678);
		expect(plotTime(observationMs("2026-12-17T10:18:00.789012Z"))).toMatch(
			/\.789012$/,
		);
		const settings = {
			...props,
			series: [pair],
			fromMs: start,
			toMs: start + 1,
		};
		const { rerender } = renderLocalized(
			<MetricPlots {...settings} atMs={earlier} />,
		);
		const slider = screen.getByRole("slider");
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringMatching(/\.000123 .*1\.00 Mbps/),
		);
		rerender(<MetricPlots {...settings} atMs={later} />);
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringMatching(/\.000678 .*9\.00 Mbps/),
		);
		rerender(<MetricPlots {...settings} atMs={start + 1} />);
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(`Observed ${plotTime(start)}.000678`),
		);
	});
	it("preserves actual zero and observation time without interpolating or joining across explicit missing data", () => {
		const model = samples(
			row([
				sample(0, 0),
				sample(30_000, 2),
				sample(60_000, null),
				sample(70_000, 4),
			]),
			0,
			90_000,
		);
		expect(readMetric(model, 15_000, false).sample).toMatchObject({
			value: 0,
			ms: 0,
		});
		expect(readMetric(model, 65_000, false).issue).toBe(
			"live.metrics.plotMissing",
		);
		expect(readMetric(model, 90_001, false).sample).toBeUndefined();
		const paths = plotPaths(model);
		expect(paths.line).toMatch(/^M[^M]+L[^L]+$/);
		expect(paths.gaps).not.toBe("");
		expect(paths.dots).not.toBe("");
	});
	it("breaks lines across gaps over 90 seconds and refuses stale or future values", () => {
		const model = samples(
			row([sample(1000, 3), sample(91_000, 2), sample(181_001, 1)]),
			0,
			300_000,
		);
		expect(readMetric(model, 999, false).sample).toBeUndefined();
		expect(readMetric(model, 90_000, false).sample?.value).toBe(3);
		expect(readMetric(model, 91_000, false).sample?.value).toBe(2);
		expect(readMetric(model, 95_000, false).sample).toBeUndefined();
		expect(readMetric(model, 300_000, true).issue).toBe(
			"live.metrics.plotMissing",
		);
		const paths = plotPaths(model);
		expect(paths.line.match(/L/g)).toHaveLength(1);
		expect(paths.gaps.match(/M/g)).toHaveLength(2);
	});
	it("uses only complete UTC minutes and never substitutes a previous non-null value", () => {
		const model = samples(playback, 0, 159_000);
		expect(readMetric(model, 59_999, false).sample?.value).toBe(0.0382);
		expect(readMetric(model, 60_000, false).issue).toBe(
			"live.metrics.plotMissing",
		);
		expect(readMetric(model, 159_000, true)).toMatchObject({
			issue: "live.metrics.plotMissing",
			bucket: { start: 60_000, end: 120_000 },
		});
		expect(readMetric(model, 159_000, false).issue).toBe(
			"live.metrics.plotPending",
		);
		expect(
			readMetric(samples(playback, 15_000, 120_000), 30_000, false).sample,
		).toBeUndefined();
		const complete = samples(playback, 0, 180_000);
		expect(readMetric(complete, 180_000, true).sample?.value).toBe(0);
		expect(readMetric(complete, 180_000, false).issue).toBe(
			"live.metrics.plotPending",
		);
		expect(formatMetricValue("rebuf", 0.0382, "ja")).toBe("3.82");
		expect(plotPaths(complete)).toMatchObject({
			top: 4,
			line: "",
			zeros: expect.stringContaining("M"),
		});
	});
	it("follows the last queried minute while the run clock advances between analytics polls", () => {
		const start = Date.parse("2026-12-17T10:18:00Z");
		const lastQuery = start + 105_000;
		const current = start + 120_000;
		const series = [
			row([bucket(start, 0.0382)], { key: "rebuf", unit: "ratio" }),
		];
		const window = {
			...props,
			series,
			fromMs: start,
			toMs: current,
			atMs: current,
			playbackToMs: lastQuery,
		};
		const { rerender } = renderLocalized(<MetricPlots {...window} following />);
		const slider = screen.getByRole("slider");
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(
				`${plotTime(start, false)}–${plotTime(start + 60_000, false)} Avg 3.82 %`,
			),
		);
		rerender(<MetricPlots {...window} atMs={current - 1} />);
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("Pending"),
		);
		rerender(
			<MetricPlots
				{...window}
				atMs={current - 1}
				playbackToMs={current}
				series={[
					row([bucket(start, 0.0382), bucket(start + 60_000, null)], {
						key: "rebuf",
					}),
				]}
			/>,
		);
		expect(slider).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("Missing"),
		);
	});
	it("excludes the exact baseline when packet timestamps differ by fractional milliseconds", () => {
		const start = Date.parse("2026-12-17T10:18:00.000Z");
		const a = "2026-12-17T10:18:00.000006Z";
		const b = "2026-12-17T10:18:10.000012Z";
		const model = samples(
			row(
				[
					{ ...sample(0, null), at: a, reason: "baseline" },
					{ ...sample(0, 9), at: b, intervalMs: 10000.006 },
				],
				{ key: "corrupt", unit: "packets" },
			),
			start,
			start + 11000,
		);
		expect(readMetric(model, observationMs(a), false).sample?.value).toBeNull();
		expect(readMetric(model, start + 0.007, false).sample?.value).toBe(9);
	});
	it("matches packet deltas to (previous observation, observation] instead of carrying them into later bars", () => {
		const deltas = row(
			[
				{ ...sample(10_000, 1), intervalMs: 10_000 },
				{ ...sample(12_000, null), reason: "overlap" },
				{ ...sample(20_000, 9), intervalMs: 10_000 },
				{ ...sample(30_000, 0), intervalMs: 4_000 },
			],
			{ key: "corrupt", unit: "packets" },
		);
		const model = samples(deltas, 0, 40_000);
		const value = (at: number) => readMetric(model, at, false).sample?.value;
		expect(value(0)).toBeUndefined();
		expect(value(1)).toBe(1);
		expect(value(10_000)).toBe(1);
		expect(value(10_001)).toBe(9);
		expect(value(12_000)).toBe(9);
		expect(value(15_000)).toBe(9);
		expect(value(20_000)).toBe(9);
		expect(value(20_001)).toBeUndefined();
		expect(value(26_000)).toBeUndefined();
		expect(value(26_001)).toBe(0);
		renderLocalized(
			<MetricPlots {...props} series={[deltas]} atMs={15_000} toMs={40_000} />,
		);
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(`${plotTime(10_000)}–${plotTime(20_000)}`),
		);
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("9 packets"),
		);
	});
	it("distinguishes zero packet deltas and counter resets within the same interval", () => {
		const model = samples(
			row(
				[
					{ ...sample(2500, 0), intervalMs: 2500 },
					{ ...sample(5000, null), reason: "reset" },
				],
				{ key: "corrupt" },
			),
			0,
			5000,
		);
		expect(readMetric(model, 2500, false).sample?.value).toBe(0);
		expect(readMetric(model, 5000, false).issue).toBe("live.metrics.plotReset");
		expect(plotPaths(model).zeros).not.toBe("");
	});
	it.each([
		"ja",
		"en",
	] as const)("shows localized values and the common cursor in %s", (locale) => {
		const { rerender } = renderLocalized(<MetricPlots {...props} />, locale);
		const [bit, rebuf] = screen.getAllByRole("slider");
		expect(bit).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("2.46 Mbps"),
		);
		expect(bit).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(plotTime(20_000)),
		);
		expect(rebuf).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("3.82 %"),
		);
		expect(rebuf).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(plotTime(60_000, false)),
		);
		rerender(<MetricPlots {...props} atMs={0} />);
		expect(bit).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("0.00 Mbps"),
		);
		rerender(<MetricPlots {...props} atMs={90_000} />);
		for (const slider of screen.getAllByRole("slider")) {
			expect(slider).toHaveAttribute("aria-valuenow", "90000");
			expect(slider.querySelector("[data-guide]")).toHaveStyle({ left: "50%" });
		}
		expect(rebuf).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining(locale === "ja" ? "欠測" : "Missing"),
		);
		expect(rebuf?.querySelector("[data-gaps]")).not.toBeNull();
	});
	it("reports the actual start and preserves earlier measurements on a stale response", () => {
		const series = [
			row([sample(20_000, 0), sample(60_000, 2.46)], {
				truncated: true,
				state: "stale",
			}),
		];
		const { rerender } = renderLocalized(
			<MetricPlots {...props} series={series} atMs={180_000} following />,
		);
		expect(screen.getByText(/Earlier data omitted/)).toHaveTextContent(
			plotTime(20_000),
		);
		expect(screen.getByText(/Stale/)).toBeVisible();
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("Missing"),
		);
		rerender(<MetricPlots {...props} series={series} atMs={20_000} />);
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuetext",
			expect.stringContaining("0.00 Mbps"),
		);
	});
	it.each([
		"unsupported",
		"unlinked",
		"error",
	] as const)("clears data when a series becomes %s", (state) => {
		const { rerender } = renderLocalized(<MetricPlots {...props} />);
		rerender(<MetricPlots {...props} series={[{ ...playback, state }]} />);
		expect(screen.queryByRole("slider")).not.toBeInTheDocument();
		expect(screen.queryByText("3.82")).not.toBeInTheDocument();
		expect(
			screen.getByText(/— (N\/A|Not linked|Failed to load)/),
		).toBeVisible();
	});
	it("projects pointer and click using CSS plot bounds; keyboard navigation delegates to actual observations", () => {
		renderLocalized(<MetricPlots {...props} />);
		const slider = screen.getByRole("slider", {
			name: "Time on Input bitrate",
		});
		vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(
			new DOMRect(100, 0, 400, 48),
		);
		fireEvent.pointerMove(slider, {
			pointerType: "mouse",
			clientX: 200,
			buttons: 0,
		});
		expect(props.onHover).toHaveBeenLastCalledWith(45_000);
		fireEvent.pointerLeave(slider);
		expect(props.onHover).toHaveBeenLastCalledWith(null);
		fireEvent.pointerMove(slider, { pointerType: "touch", clientX: 200 });
		expect(props.onHover).toHaveBeenLastCalledWith(null);
		fireEvent.click(slider, { clientX: 300 });
		expect(props.onPick).toHaveBeenLastCalledWith(90_000);
		expect(slider).toHaveFocus();
		for (const key of ["ArrowLeft", "ArrowRight", "Home", "End", "Escape"])
			fireEvent.keyDown(slider, { key });
		expect(props.onPick.mock.calls).toEqual([[90_000], [0], [180_000]]);
		expect(props.onStep.mock.calls).toEqual([[-1], [1]]);
		expect(props.onReset).toHaveBeenCalledOnce();
	});
});
