import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	connectReviewVideos,
	type VideoPosition,
} from "./review-video-transport";

class Video extends EventTarget {
	src = "";
	currentTime = 0;
	paused = true;
	ended = false;
	readyState = 4;
	seeking = false;
	load = vi.fn();
	play = vi.fn(async () => {
		this.paused = false;
	});
	pause = vi.fn(() => {
		this.paused = true;
	});
	removeAttribute(name: string) {
		if (name === "src") this.src = "";
	}
	private id = 0;
	frames = new Map<number, VideoFrameRequestCallback>();
	requestVideoFrameCallback(fn: VideoFrameRequestCallback) {
		this.frames.set(++this.id, fn);
		return this.id;
	}
	cancelVideoFrameCallback(id: number) {
		this.frames.delete(id);
	}
	show(mediaTime: number, presentedFrames = 1) {
		for (const [id, fn] of [...this.frames]) {
			this.frames.delete(id);
			fn(0, { mediaTime, presentedFrames } as VideoFrameCallbackMetadata);
		}
	}
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
function setup(ready = true) {
	const a = new Video(),
		b = new Video();
	const states: VideoPosition[] = [];
	const controller = connectReviewVideos(
		a as unknown as HTMLVideoElement,
		b as unknown as HTMLVideoElement,
		{ input: "/input", output: "/output" },
		{ startSeconds: 1, endSeconds: 6 },
		2,
		(s) => states.push(s),
	);
	if (ready) {
		a.show(0.25);
		b.show(0.125);
	}
	return { a, b, controller, states, current: () => states.at(-1) };
}

it("waits for both first presentations and keeps unavailable frame timestamps distinct from zero", () => {
	const { a, b, controller, current } = setup(false);
	a.show(0.25);
	expect(controller.seek(3)).toBe(false);
	expect(a.currentTime).toBe(0);
	b.show(0.125);
	expect([a.currentTime, b.currentTime]).toEqual([2.25, 2.125]);
	expect(current()).toEqual({ status: "paused", seconds: 2, deltaMs: null });
	a.show(2.25, 2);
	expect(current()?.deltaMs).toBeNull();
	b.show(2.15, 2);
	expect(current()?.deltaMs).toBe(-25);
	for (const outside of [0, 0.99999, 6, 7, NaN, Infinity])
		expect(controller.seek(outside)).toBe(false);
	expect(controller.seek(1)).toBe(true);
	expect([a.currentTime, b.currentTime]).toEqual([1.25, 1.125]);
	expect(current()?.deltaMs).toBeNull();
	a.show(1.25, 3);
	b.show(1.125, 3);
	expect(current()?.deltaMs).toBe(0);
	controller.dispose();
});

it("corrects input drift from output time and waits for a buffering peer", async () => {
	const { a, b, controller, current } = setup();
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.status).toBe("playing");
	a.currentTime = 2.3;
	b.currentTime = 2.625;
	await vi.advanceTimersByTimeAsync(18);
	expect(a.currentTime).toBe(2.75);
	expect(current()?.seconds).toBe(2.5);
	a.readyState = 1;
	await vi.advanceTimersByTimeAsync(18);
	expect(a.paused && b.paused).toBe(true);
	expect(current()?.status).toBe("seeking");
	a.readyState = 4;
	a.dispatchEvent(new Event("canplay"));
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.status).toBe("playing");
	controller.toggle();
	expect(current()?.status).toBe("paused");
	controller.dispose();
});

it("pauses inside the exclusive end, and loops the full context only on request", async () => {
	const { a, b, controller, current } = setup();
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	b.currentTime = 6.15;
	b.dispatchEvent(new Event("timeupdate"));
	expect(current()?.status).toBe("ended");
	expect(a.paused && b.paused).toBe(true);
	expect(current()?.seconds).toBeLessThan(6);
	expect(current()?.seconds).toBeGreaterThan(5.99);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.seconds).toBe(1);
	controller.setLoop(true);
	b.currentTime = 6.2;
	await vi.advanceTimersByTimeAsync(18);
	expect(current()?.status).toBe("playing");
	expect([a.currentTime, b.currentTime]).toEqual([1.25, 1.125]);
	controller.dispose();
});

it.each([
	"error",
	"ended",
	"invalid origin",
	"timeout",
	"play rejected",
])("stops both sides on %s and fences late callbacks", async (cause) => {
	const { a, b, controller, current } = setup(cause !== "invalid origin");
	if (cause === "invalid origin") a.show(0, 2);
	else {
		if (cause === "timeout") a.readyState = 1;
		if (cause === "play rejected")
			a.play.mockRejectedValueOnce(new Error("failed"));
		controller.toggle();
		await vi.advanceTimersByTimeAsync(2);
		if (cause === "ended") a.ended = true;
		a.dispatchEvent(new Event(cause));
	}
	await vi.advanceTimersByTimeAsync(10_001);
	expect(current()?.status).toBe("error");
	expect(a.paused && b.paused).toBe(true);
	expect(a.frames.size + b.frames.size).toBe(0);
	expect(controller.seek(2)).toBe(false);
	controller.toggle();
	b.dispatchEvent(new Event("seeked"));
	expect(current()?.status).toBe("error");
	controller.dispose();
});

it("cancels an old start on seek and releases both sources before late play resolves", async () => {
	const { a, b, controller, current, states } = setup();
	const pending = Promise.withResolvers<void>();
	b.play.mockImplementationOnce(async () => {
		await pending.promise;
		b.paused = false;
	});
	controller.toggle();
	expect(controller.seek(3)).toBe(true);
	expect(current()?.status).toBe("paused");
	controller.dispose();
	const length = states.length;
	pending.resolve();
	await vi.advanceTimersByTimeAsync(11_000);
	expect(states).toHaveLength(length);
	expect(a.paused && b.paused).toBe(true);
	expect([a.src, b.src]).toEqual(["", ""]);
	expect(a.frames.size + b.frames.size).toBe(0);
});
