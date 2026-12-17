import { RUN_HEALTH_SPAN_GAP_MS } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import { RunTimelineChart } from "./run-timeline-chart";
import { jumpToLiveSection } from "./section-focus";

vi.mock("./section-focus", () => ({ jumpToLiveSection: vi.fn() }));
// Preserve Recharts' actual step paths. jsdom cannot measure the container.
vi.mock("recharts", async (importOriginal) => {
	const charts = await importOriginal<typeof import("recharts")>();
	return {
		...charts,
		ResponsiveContainer: ({ children }: { children: ReactNode }) => (
			<charts.ResponsiveContainer width={600} height={206}>
				{children}
			</charts.ResponsiveContainer>
		),
	};
});

const chart = (truncated: boolean) => (
	<RunTimelineChart
		window={{ startMs: 0, endMs: 1_000 }}
		events={[]}
		points={[]}
		nowMs={1_000}
		pushTimeline={{ events: [], coverage: "recent-receipts", truncated }}
	/>
);

describe("Push timeline history window notice", () => {
	it.each([
		"ja",
		"en",
	] as const)("links to the existing Push receipt log in %s without an alarm", (locale) => {
		renderLocalized(chart(true), locale);
		const label = locale === "ja" ? "Push受信ログへ" : "Go to Push receipt log";
		const link = screen.getByRole("link", { name: label });
		expect(link).toHaveAttribute("href", "#sec-heartbeat-log");
		expect(link.parentElement).not.toHaveClass("text-amber-400");
		fireEvent.click(link);
		expect(jumpToLiveSection).toHaveBeenCalledWith(
			expect.anything(),
			"sec-heartbeat-log",
		);
	});
	it("keeps the input and encoder history when there is no HLS telemetry", () => {
		renderLocalized(
			<RunTimelineChart
				window={{ startMs: 0, endMs: 2000 }}
				events={[]}
				points={[{ atMs: 0, ingest: true, encoder: true, output: false }]}
				nowMs={2000}
				outputObservable={false}
			/>,
			"en",
		);
		const history = screen.getByRole("list", { name: "Observed states" });
		expect(history).toHaveTextContent("Input: Healthy; Encoder: Healthy");
		expect(history).not.toHaveTextContent("Output:");
	});
	it("does not show the overflow notice when the bounded window is complete", () => {
		renderLocalized(chart(false));
		expect(
			screen.queryByRole("link", { name: "Go to Push receipt log" }),
		).not.toBeInTheDocument();
	});
});

describe("state-line source legend (row #328)", () => {
	const legend = (push: boolean) => (
		<RunTimelineChart
			window={{ startMs: 0, endMs: 1_000 }}
			events={[]}
			points={[]}
			nowMs={1_000}
			laneSources={{ push, pushTruncated: false }}
		/>
	);
	it("says the state lines follow Push where it was received", () => {
		renderLocalized(legend(true), "en");
		expect(
			screen.getByText(/state lines: Push where received, Poll elsewhere/),
		).toBeInTheDocument();
	});
	it("says when only the most recent Push receipts drew the lines", () => {
		renderLocalized(
			<RunTimelineChart
				window={{ startMs: 0, endMs: 1_000 }}
				events={[]}
				points={[]}
				nowMs={1_000}
				laneSources={{ push: true, pushTruncated: true }}
			/>,
			"en",
		);
		expect(
			screen.getByText(
				/Only the most recent Push receipts drew the state lines/,
			),
		).toBeInTheDocument();
	});
	it("keeps the Poll legend for a run with no Push receipt", () => {
		renderLocalized(legend(false), "en");
		expect(screen.getByText(/state lines: Poll$/)).toBeInTheDocument();
	});
});

describe("state history outside the flattened chart (ledger #161)", () => {
	it.each([
		"ja",
		"en",
	] as const)("exposes timed three-lane observations and events in %s", (locale) => {
		renderLocalized(
			<RunTimelineChart
				window={{ startMs: 0, endMs: 2_000 }}
				events={[
					{ kind: "INPUT_DISCONNECTED", atMs: 1_000, source: "heartbeat" },
				]}
				points={[
					{ atMs: 0, ingest: true, encoder: true, output: false },
					{ atMs: 1_000, ingest: false, encoder: true, output: true },
				]}
				nowMs={2_000}
			/>,
			locale,
		);
		const history = screen.getByRole("list", {
			name: locale === "ja" ? "観測された状態" : "Observed states",
		});
		const rows = within(history).getAllByRole("listitem");
		expect(rows).toHaveLength(2);
		expect(rows[0]).toHaveTextContent(
			locale === "ja"
				? "入力: 正常; エンコーダー: 正常; 出力: 未検出"
				: "Input: Healthy; Encoder: Healthy; Output: Not detected",
		);
		expect(rows[1]).toHaveTextContent(
			locale === "ja"
				? "入力: 未検出; エンコーダー: 正常; 出力: 正常"
				: "Input: Not detected; Encoder: Healthy; Output: Healthy",
		);
		expect(rows[1]?.querySelector("time")).toHaveAttribute(
			"dateTime",
			"1970-01-01T00:00:01.000Z",
		);
		expect(history.closest('[role="img"]')).toBeNull();
		expect(screen.getByRole("img")).toHaveAccessibleDescription(
			locale === "ja"
				? /記録がない時刻の状態は補いません/
				: /Unobserved times are not inferred/,
		);
		const event = screen.getByText(
			locale === "ja" ? "入力切断" : "Input disconnected",
		);
		expect(event.closest("li")?.querySelector("time")).toHaveAttribute(
			"dateTime",
			"1970-01-01T00:00:01.000Z",
		);
	});

	it.each([
		"ja",
		"en",
	] as const)("says unobserved, not healthy, with no samples in %s", (locale) => {
		renderLocalized(chart(false), locale);
		expect(screen.getByRole("img")).toHaveAccessibleDescription(
			locale === "ja"
				? "状態の観測データはありません。"
				: "No state observations are available.",
		);
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
	});

	it("keeps every change plus the first/last sample without repeating a dense stable run", () => {
		const points = Array.from({ length: 100 }, (_, i) => ({
			atMs: i * 1_000,
			ingest: i !== 50,
			encoder: true,
			output: true,
		}));
		renderLocalized(
			<RunTimelineChart
				window={{ startMs: 0, endMs: 100_000 }}
				events={[]}
				points={points.toReversed()}
				nowMs={100_000}
			/>,
		);
		const history = screen.getByRole("list", { name: "Observed states" });
		expect(
			[...history.querySelectorAll("time")].map((node) => node.dateTime),
		).toEqual(
			[0, 50, 51, 99].map((seconds) => new Date(seconds * 1_000).toISOString()),
		);
		expect(history.closest("[aria-live]")).toBeNull();
	});
});

describe("selecting times on the broadcast timeline", () => {
	const gap = RUN_HEALTH_SPAN_GAP_MS;
	const point = (atMs: number) => ({
		atMs,
		ingest: true,
		encoder: true,
		output: false,
	});
	const cursor = (atMs: number) => ({
		fromMs: 0,
		toMs: 4 * gap,
		atMs,
		following: false,
		previewing: true,
		onPick: vi.fn(),
		onHover: vi.fn(),
		onStep: vi.fn(),
		onReset: vi.fn(),
	});
	const base = {
		window: { startMs: 0, endMs: 4 * gap },
		events: [],
		nowMs: 4 * gap,
	};
	const paths = (el: HTMLElement) =>
		Array.from(el.querySelectorAll("path.recharts-line-curve"))
			.filter((path) => path.getAttribute("stroke") !== "none")
			.map((path) => path.getAttribute("d") ?? "");
	it("draws no health across a window containing only axis anchors", () => {
		const { container } = renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={{ ...cursor(2 * gap), fromMs: gap, toMs: 3 * gap }}
				points={[point(0), point(4 * gap)]}
			/>,
		);
		expect(paths(container).some((path) => path.includes("L"))).toBe(false);
		expect(screen.getByRole("img")).toHaveAccessibleDescription(
			"No state observations are available.",
		);
		fireEvent.focus(screen.getByRole("slider"));
		expect(screen.getByRole("tooltip")).toHaveTextContent("Missing");
	});
	it("draws markers for isolated observations without joining their lanes across the outage", () => {
		const { container } = renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={cursor(30000)}
				points={[point(1000), point(121000)]}
			/>,
		);
		expect(paths(container).some((path) => path.includes("L"))).toBe(false);
		expect(container.querySelectorAll(".isolated-observation")).toHaveLength(6);
	});
	it("marks coincident Poll and Push samples once per isolated instant", () => {
		const { container } = renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={cursor(30000)}
				points={[point(1000), point(1000), point(121000), point(121000)]}
			/>,
		);
		expect(container.querySelectorAll(".isolated-observation")).toHaveLength(6);
	});
	it("recognizes a gap even if its next sample falls beyond the visible right boundary", () => {
		renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={{ ...cursor(30_000), toMs: 60000 }}
				points={[point(120000), point(0)]}
			/>,
		);
		fireEvent.focus(screen.getByRole("slider"));
		expect(screen.getByRole("tooltip")).toHaveTextContent("Missing");
	});
	it("breaks all three lanes past the silence bound, retaining exact-bound pairs at the edges", () => {
		const { container } = renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={cursor(2 * gap)}
				points={[point(3 * gap), point(0), point(gap), point(4 * gap)]}
			/>,
		);
		const curves = paths(container);
		expect(curves).toHaveLength(3);
		for (const d of curves) expect(d.match(/M/g)).toHaveLength(2);
		const slider = screen.getByRole("slider");
		fireEvent.focus(slider);
		expect(screen.getByRole("tooltip")).toHaveTextContent("Missing");
		expect(screen.getByRole("tooltip")).not.toHaveTextContent("Healthy");
	});
	it("reports the measured time on a step without borrowing a future state or an unobservable output", () => {
		const c = cursor(gap / 2);
		renderLocalized(
			<RunTimelineChart
				{...base}
				expanded
				cursor={c}
				outputObservable={false}
				points={[point(0), { ...point(gap), ingest: false }]}
			/>,
		);
		fireEvent.focus(screen.getByRole("slider"));
		const tip = screen.getByRole("tooltip");
		expect(tip).toHaveTextContent(
			new Date(0).toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			}),
		);
		expect(tip).toHaveTextContent("Input: Healthy");
		expect(tip).not.toHaveTextContent("Output:");
	});
	it.each([
		true,
		false,
	])("preserves lane observations and slider controls when expanded=%s", (expanded) => {
		const c = cursor(gap);
		renderLocalized(
			<RunTimelineChart
				{...base}
				expanded={expanded}
				cursor={c}
				points={[point(0), point(gap), point(2 * gap)]}
			/>,
		);
		const slider = screen.getByRole("slider", { name: "Select a time" });
		vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(
			new DOMRect(10, 0, 400, 100),
		);
		fireEvent.pointerMove(slider, { pointerType: "mouse", clientX: 110 });
		expect(c.onHover).toHaveBeenCalledWith(gap);
		const tip = screen.getByRole("tooltip");
		expect(tip).toHaveTextContent("Input: Healthy");
		expect(tip).toHaveTextContent("Encoder: Healthy");
		expect(tip).toHaveTextContent("Output: Not detected");
		fireEvent.click(slider, { clientX: 110 });
		expect(c.onPick).toHaveBeenCalledWith(gap);
		fireEvent.pointerLeave(slider);
		expect(c.onHover).toHaveBeenLastCalledWith(null);
		expect(screen.queryByRole("tooltip")).toBeNull();
		fireEvent.keyDown(slider, { key: "ArrowRight" });
		expect(c.onStep).toHaveBeenCalledWith(1);
		expect(screen.getByRole("tooltip")).toHaveTextContent("Input: Healthy");
		fireEvent.keyDown(slider, { key: "Escape" });
		expect(c.onReset).toHaveBeenCalled();
		expect(screen.queryByRole("tooltip")).toBeNull();
	});
});
