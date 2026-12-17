import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import { MetricSplit, splitWidth } from "./metric-split";

const divider = () => screen.getByRole("separator");
function mount() {
	let report: (width: number) => void;
	const disconnect = vi.fn();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(notify: ResizeObserverCallback) {
				report = (width: number) =>
					notify(
						[
							{
								contentRect: new DOMRect(0, 0, width, 500),
							} as ResizeObserverEntry,
						],
						this,
					);
			}
			disconnect = disconnect;
			observe() {}
			unobserve() {}
		},
	);
	const content = (expanded: boolean) => (
		<MetricSplit
			toolbar={<span>Range</span>}
			timeline={<div>Timeline</div>}
			detail={expanded ? <div>Metrics</div> : null}
		/>
	);
	const view = renderLocalized(content(true));
	const resize = (width: number) => act(() => report(width));
	resize(1136);
	const expanded = (state: boolean) => view.rerender(content(state));
	return { resize, expanded, disconnect, unmount: view.unmount };
}
afterEach(() => vi.unstubAllGlobals());

function hold(pointerType = "mouse") {
	const grip = divider();
	const capture = new Set<number>();
	Object.assign(grip, {
		setPointerCapture: (id: number) => capture.add(id),
		hasPointerCapture: (id: number) => capture.has(id),
		releasePointerCapture: (id: number) => capture.delete(id),
	});
	const options = { pointerType, pointerId: 9, isPrimary: true, button: 0 };
	fireEvent.pointerDown(grip, { ...options, clientX: 900 });
	expect(capture.has(9)).toBe(true);
	return {
		move: (dx: number) =>
			fireEvent.pointerMove(grip, { ...options, clientX: 900 + dx }),
		release: (dx: number) =>
			fireEvent.pointerUp(grip, { ...options, clientX: 900 + dx }),
		capture,
		options,
		grip,
	};
}

function expectSize(left: number, right: number) {
	expect(divider()).toHaveAttribute("aria-valuenow", String(left));
	expect(divider()).toHaveAttribute(
		"aria-valuetext",
		`Left ${left} px, right ${right} px`,
	);
	expect(divider().parentElement).toHaveStyle({
		gridTemplateColumns: `${left}px 24px minmax(0,1fr)`,
	});
}
describe("live run metric splitter", () => {
	it("keeps 24 px available for dragging and never consumes either chart's minimum width", () => {
		for (const width of [768, 769, 976, 1055, 1056, 1136, 1296, 2256]) {
			for (const ratio of [null, 0, 0.02, 0.4, 0.5, 0.68, 0.98, 1]) {
				const { left, right } = splitWidth(width, ratio);
				expect(left + 24 + right).toBe(width);
				expect(left).toBeGreaterThanOrEqual(360);
				expect(right).toBeGreaterThanOrEqual(320);
				if (ratio === null) expect(left).toBe(Math.min(672, width - 384));
			}
		}
	});

	it.each([
		"mouse",
		"touch",
	])("commits primary %s drags without remounting either chart; double-click restores initial width", (pointerType) => {
		mount();
		const a = screen.getByText("Timeline");
		const b = screen.getByText("Metrics");
		expectSize(672, 440);
		const { grip, capture, move, release, options } = hold(pointerType);
		expect(grip).toHaveFocus();
		move(-200);
		expectSize(472, 640);
		expect(grip.parentElement).toHaveAttribute("data-resizing");
		fireEvent.pointerMove(grip, { ...options, pointerId: 10, clientX: 850 });
		fireEvent.pointerUp(grip, { ...options, pointerId: 10, clientX: 850 });
		expectSize(472, 640);
		release(-198);
		expect(capture.size).toBe(0);
		expectSize(474, 638);
		expect(grip.parentElement).not.toHaveAttribute("data-resizing");
		expect(screen.getByText("Timeline")).toBe(a);
		expect(screen.getByText("Metrics")).toBe(b);
		fireEvent.doubleClick(grip);
		expectSize(672, 440);
	});

	it.each([
		"Escape",
		"pointercancel",
		"lostpointercapture",
		"blur",
	])("rolls back an in-flight drag on %s and ignores late pointer-up", (reason) => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Equal widths" }));
		const { grip, move, release, options, capture } = hold();
		move(999);
		expectSize(792, 320);
		move(-999);
		expectSize(360, 752);
		if (reason === "Escape") fireEvent.keyDown(grip, { key: reason });
		else if (reason === "blur") fireEvent(window, new Event("blur"));
		else if (reason === "pointercancel") fireEvent.pointerCancel(grip, options);
		else fireEvent.lostPointerCapture(grip, options);
		expectSize(556, 556);
		release(-90);
		expectSize(556, 556);
		expect(capture.size).toBe(0);
	});

	it("supports keyboard limits, small and large steps, reset and equal widths", () => {
		mount();
		const grip = divider();
		expect(grip).toHaveAccessibleName("Timeline and chart widths");
		expect(grip).toHaveAttribute("aria-orientation", "vertical");
		expect(grip).toHaveAttribute("aria-valuemin", "360");
		expect(grip).toHaveAttribute("aria-valuemax", "792");
		expect(grip.tabIndex).toBe(0);
		const key = (key: string, shiftKey = false) =>
			fireEvent.keyDown(grip, { key, shiftKey });
		key("ArrowLeft");
		expectSize(662, 450);
		key("ArrowRight", true);
		expectSize(712, 400);
		key("Home");
		expectSize(360, 752);
		key("End");
		expectSize(792, 320);
		key("Enter");
		expectSize(672, 440);
		fireEvent.click(screen.getByRole("button", { name: "Equal widths" }));
		expectSize(556, 556);
		fireEvent.click(screen.getByRole("button", { name: "Reset widths" }));
		expectSize(672, 440);
	});

	it("preserves the committed ratio across collapse, narrow stacking and interrupted resize", () => {
		const { resize, expanded, disconnect, unmount } = mount();
		const first = hold();
		first.move(-200);
		first.release(-200);
		expanded(false);
		expect(screen.queryByRole("separator")).toBeNull();
		expect(screen.queryByText("Metrics")).toBeNull();
		expect(screen.getByText("Timeline")).toBeInTheDocument();
		expanded(true);
		expectSize(472, 640);
		const next = hold();
		next.move(100);
		resize(767);
		expect(screen.queryByRole("separator")).toBeNull();
		expect(screen.queryByRole("button", { name: "Equal widths" })).toBeNull();
		expect(screen.getByText("Metrics")).toBeVisible();
		resize(768);
		expectSize(360, 384);
		resize(1000);
		expectSize(414, 562);
		resize(1136);
		expectSize(472, 640);
		unmount();
		expect(disconnect).toHaveBeenCalledOnce();
	});
});
