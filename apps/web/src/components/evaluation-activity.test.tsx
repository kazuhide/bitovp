import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EvaluationActivity } from "./evaluation-activity";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("leaves an open monitor idle, reports trusted gestures sparingly and unsubscribes", () => {
	vi.useFakeTimers();
	const fetch = vi.fn().mockResolvedValue({});
	vi.stubGlobal("fetch", fetch);
	const listen = vi.spyOn(window, "addEventListener");
	const remove = vi.spyOn(window, "removeEventListener");
	const mounted = render(<EvaluationActivity />);
	expect(fetch).toHaveBeenCalledWith(
		"/api/activity",
		expect.objectContaining({
			method: "HEAD",
			headers: { "x-bitovp-interaction": "1" },
		}),
	);
	vi.advanceTimersByTime(3_600_001);
	mounted.rerender(<EvaluationActivity />);
	window.dispatchEvent(new Event("pointerdown"));
	window.dispatchEvent(new Event("focus"));
	expect(fetch).toHaveBeenCalledTimes(1);
	for (const type of ["pointerdown", "keydown", "wheel"]) {
		const handler = listen.mock.calls.find(
			([event]) => event === type,
		)?.[1] as EventListener;
		handler({ isTrusted: true } as Event);
	}
	expect(fetch).toHaveBeenCalledTimes(2);
	vi.advanceTimersByTime(61_000);
	vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
	const handler = listen.mock.calls.find(
		([event]) => event === "keydown",
	)?.[1] as EventListener;
	handler({ isTrusted: true } as Event);
	expect(fetch).toHaveBeenCalledTimes(2);
	mounted.unmount();
	expect(
		remove.mock.calls.some(
			([key, callback]) => key === "keydown" && callback === handler,
		),
	).toBe(true);
});
