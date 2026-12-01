import { act, fireEvent, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import { WizardPlanLayout } from "./wizard-plan-columns";

const pointer = { pointerId: 1, isPrimary: true, button: 0 };
let layoutWidth = 1100;
let measure: () => void;

beforeEach(() => {
	layoutWidth = 1100;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: () => void) {
				measure = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
		() => layoutWidth,
	);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
		new DOMRect(0, 0, 420, 200),
	);
});

afterEach(() => {
	localStorage.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function renderPlan(form: string) {
	const layout = createRef<HTMLElement>();
	const aside = createRef<HTMLElement>();
	const view = renderLocalized(
		<WizardPlanLayout ref={layout} previewRef={aside} preview={<pre>plan</pre>}>
			<div>{form}</div>
		</WizardPlanLayout>,
	);
	const handle = screen.getByRole("separator");
	const capturable = new Set<number>();
	Object.assign(handle, {
		setPointerCapture: (id: number) => capturable.add(id),
		hasPointerCapture: (id: number) => capturable.has(id),
		releasePointerCapture: (id: number) => capturable.delete(id),
	});
	return { ...view, aside, layout, handle, capturable };
}

describe("WizardPlanLayout", () => {
	it("uses the default VOD tracks and retains the direct preview column", () => {
		const { aside, layout, handle } = renderPlan("VOD form");
		expect(layout.current).toHaveClass(
			"xl:grid-cols-[minmax(0,1fr)_clamp(18rem,32%,26.25rem)]",
			"min-[90rem]:grid-cols-[minmax(0,1fr)_26.25rem]",
			"gap-6",
		);
		expect(aside.current?.parentElement).toBe(layout.current);
		expect(handle).toHaveAttribute("aria-controls", aside.current?.id);
		expect(handle).toHaveAttribute("aria-valuenow", "420");
	});

	it("shares the committed width between forms and restores it after the layout widens", () => {
		const vod = renderPlan("VOD form");
		fireEvent.pointerDown(vod.handle, { ...pointer, clientX: 760 });
		fireEvent.pointerMove(vod.handle, { ...pointer, clientX: 600 });
		expect(vod.handle).toHaveAttribute("aria-valuenow", "580");
		fireEvent.pointerUp(vod.handle, { ...pointer, clientX: 600 });
		expect(vod.capturable.size).toBe(0);
		vod.unmount();

		layoutWidth = 800;
		const live = renderPlan("Live form");
		expect(live.handle).toHaveAttribute("aria-valuenow", "392");
		fireEvent.keyDown(live.handle, { key: "End" });
		act(() => {
			layoutWidth = 1100;
			measure();
		});
		expect(live.handle).toHaveAttribute("aria-valuenow", "580");
		expect(
			live.layout.current?.style.getPropertyValue("--wizard-plan-width"),
		).toBe("580px");
	});

	it.each([
		"pointerCancel",
		"lostPointerCapture",
		"Escape",
	] as const)("discards an in-progress drag on %s", (cancel) => {
		const { handle, capturable } = renderPlan("VOD form");
		fireEvent.keyDown(handle, { key: "ArrowLeft" });
		fireEvent.pointerDown(handle, { ...pointer, clientX: 760 });
		fireEvent.pointerMove(handle, { ...pointer, clientX: 600 });
		fireEvent.pointerUp(handle, { ...pointer, pointerId: 2, clientX: 600 });
		expect(handle).toHaveAttribute("aria-valuenow", "612");
		if (cancel === "Escape") fireEvent.keyDown(handle, { key: cancel });
		else fireEvent[cancel](handle, pointer);
		expect(capturable.size).toBe(0);
		expect(handle).toHaveAttribute("aria-valuenow", "452");
	});

	it("allows keyboard resizing to either bound and double-click restores default sizing", () => {
		const { handle, layout } = renderPlan("Live form");
		fireEvent.keyDown(handle, { key: "Home" });
		expect(handle).toHaveAttribute("aria-valuenow", "288");
		fireEvent.keyDown(handle, { key: "End" });
		expect(handle).toHaveAttribute("aria-valuenow", "692");
		fireEvent.keyDown(handle, { key: "ArrowRight" });
		expect(handle).toHaveAttribute("aria-valuenow", "660");
		fireEvent.doubleClick(handle);
		expect(handle).toHaveAttribute("aria-valuenow", "420");
		expect(layout.current?.style.getPropertyValue("--wizard-plan-width")).toBe(
			"",
		);
	});
});
