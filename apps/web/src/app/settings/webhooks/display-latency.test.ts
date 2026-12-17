import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDisplayLatency } from "./display-latency";

let clock: number;
const origin = Date.parse("2026-12-17T12:00:00Z");
let frameId = 0;
const frames = new Map<number, FrameRequestCallback>();
function flushFrame() {
	act(() => {
		const batch = [...frames.values()];
		frames.clear();
		for (const cb of batch) cb(clock - origin);
	});
}
function delivery(id: string, offset: number, signatureValid = true) {
	return {
		id,
		receivedAt: new Date(origin + offset).toISOString(),
		signatureValid,
	};
}
let visibility: DocumentVisibilityState;
function show(next: DocumentVisibilityState) {
	visibility = next;
	act(() => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
}
beforeEach(() => {
	clock = origin;
	visibility = "visible";
	vi.spyOn(Date, "now").mockImplementation(() => clock);
	vi.spyOn(document, "visibilityState", "get").mockImplementation(
		() => visibility,
	);
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		frames.set(++frameId, cb);
		return frameId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => {
		frames.delete(id);
	});
});
afterEach(() => {
	frames.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("times the first rendered receipt once, after two frames, excluding history, invalid clocks and unverified events", () => {
	const { result, rerender } = renderHook(useDisplayLatency, {
		initialProps: [delivery("old", -1)],
	});
	clock = origin + 20;
	const next = [
		delivery("new", 10),
		delivery("future", 25),
		delivery("rejected", 5, false),
		delivery("old", -1),
	];
	rerender(next);
	flushFrame();
	expect(result.current.size).toBe(0);
	clock += 10;
	flushFrame();
	expect([...result.current]).toEqual([["new", 20]]);
	clock += 1000;
	rerender([...next]);
	flushFrame();
	flushFrame();
	expect([...result.current]).toEqual([["new", 20]]);
});
it("drops samples when hidden across paint, when received in the background, or when the local clock moved backwards", () => {
	const { result, rerender } = renderHook(useDisplayLatency, {
		initialProps: [] as ReturnType<typeof delivery>[],
	});
	clock += 100;
	rerender([delivery("hidden", 10)]);
	flushFrame();
	show("hidden");
	clock += 50;
	show("visible");
	flushFrame();
	clock += 100;
	rerender([delivery("while-hidden", 110), delivery("clock", 160)]);
	flushFrame();
	clock -= 30;
	flushFrame();
	expect(result.current.size).toEqual(0);
	clock += 300;
	rerender([
		delivery("seen", 400),
		delivery("clock", 160),
		delivery("while-hidden", 110),
	]);
	flushFrame();
	flushFrame();
	expect([...result.current]).toEqual([["seen", 120]]);
});
it("does not leave a paint callback after unmount", () => {
	const { rerender, unmount } = renderHook(useDisplayLatency, {
		initialProps: [] as ReturnType<typeof delivery>[],
	});
	clock += 100;
	rerender([delivery("fast", 50)]);
	flushFrame();
	expect(frames.size).toBe(1);
	unmount();
	expect(frames.size).toBe(0);
});

it("does not lose an arriving row when its processing stamp updates before the next paint", () => {
	const { result, rerender } = renderHook(useDisplayLatency, {
		initialProps: [] as ReturnType<typeof delivery>[],
	});
	clock += 100;
	rerender([delivery("new", 20)]);
	flushFrame();
	clock += 5;
	rerender([delivery("new", 20)]);
	flushFrame();
	clock += 8;
	flushFrame();
	expect([...result.current]).toEqual([["new", 93]]);
});
