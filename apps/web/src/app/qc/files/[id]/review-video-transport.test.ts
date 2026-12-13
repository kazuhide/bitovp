import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	connectReviewVideos,
	type VideoPosition,
} from "./review-video-transport";

class Video extends EventTarget {
	src = "";
	duration = 12;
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
function setup(ready = true, endSeconds = 6) {
	const a = new Video(),
		b = new Video();
	const states: VideoPosition[] = [];
	const controller = connectReviewVideos(
		a as unknown as HTMLVideoElement,
		b as unknown as HTMLVideoElement,
		{ input: "/input", output: "/output" },
		{ startSeconds: 1, endSeconds },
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
	expect(current()).toEqual({
		status: "paused",
		seconds: 2,
		deltaMs: null,
		origins: { input: 0.25, output: 0.125 },
	});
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
it.each([
	"input",
	"output",
])("holds both clocks at the requested position if %s startup lags", async (side) => {
	const { a, b, controller, current } = setup();
	const slow = side === "input" ? a : b;
	const fast = side === "input" ? b : a;
	const pending = Promise.withResolvers<void>();
	slow.play.mockImplementationOnce(async () => {
		await pending.promise;
		slow.paused = false;
	});
	controller.toggle();
	slow.readyState = 1;
	fast.currentTime += 0.1;
	await vi.advanceTimersByTimeAsync(18);
	expect(a.paused && b.paused).toBe(true);
	expect([a.currentTime, b.currentTime]).toEqual([2.25, 2.125]);
	expect(current()?.status).toBe("seeking");
	pending.resolve();
	await vi.advanceTimersByTimeAsync(1);
	expect(slow.paused).toBe(true);
	slow.readyState = 4;
	slow.dispatchEvent(new Event("canplay"));
	await vi.advanceTimersByTimeAsync(1);
	expect(current()).toMatchObject({ status: "playing", seconds: 2 });
	controller.dispose();
});

it("checks the end on timeupdate before the second play promise or animation tick", async () => {
	const { a, b, controller, current } = setup();
	const pending = Promise.withResolvers<void>();
	a.play.mockImplementationOnce(() => pending.promise);
	expect(controller.seek(5.99)).toBe(true);
	controller.toggle();
	a.readyState = 1;
	b.currentTime = 6.125;
	b.dispatchEvent(new Event("timeupdate"));
	expect(b.paused).toBe(true);
	expect(current()?.seconds).toBe(5.99);
	expect(b.currentTime).toBeCloseTo(6.115, 6);
	controller.dispose();
	pending.resolve();
});

it("seeks both videos back inside the exclusive end even within the one-microsecond tolerance", async () => {
	const { a, b, controller, current } = setup(false, 10);
	a.show(0);
	b.show(0);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = b.currentTime = 10;
	b.dispatchEvent(new Event("timeupdate"));
	expect(current()?.status).toBe("ended");
	expect(a.currentTime).toBeLessThan(10);
	expect(b.currentTime).toEqual(current()?.seconds);
	controller.dispose();
});

it.each([
	true,
	false,
])("keeps the output as master when the input alone reaches EOF (loop %s)", async (looping) => {
	const { a, b, controller, current } = setup();
	controller.setLoop(looping);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = 6.25;
	a.ended = true;
	a.paused = true;
	b.currentTime = 6.075;
	a.dispatchEvent(new Event("ended"));
	expect(b.currentTime).toBe(6.075);
	expect(current()?.seconds).toBeCloseTo(5.95);
	a.ended = false;
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.status).toBe("playing");
	b.currentTime = 6.125;
	b.dispatchEvent(new Event("timeupdate"));
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.status).toBe(looping ? "playing" : "ended");
	controller.dispose();
});

it("resets the retry budget after sustained paired playback, even with short animation ticks", async () => {
	const { a, b, controller, current } = setup();
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	for (let i = 0; i < 5; i++) {
		a.currentTime += 0.2;
		await vi.advanceTimersByTimeAsync(17);
		for (let f = 0; f < 8; f++) {
			b.currentTime += 0.02;
			a.currentTime += 0.02;
			await vi.advanceTimersByTimeAsync(17);
		}
		expect(current()?.status).toBe("playing");
	}
	controller.dispose();
});

it.each([
	true,
	false,
])("honors a fractional input EOF inside a rounded-up comparison window (loop %s)", async (looping) => {
	const { a, b, controller, current } = setup(false, 3.337);
	a.show(0);
	b.show(0);
	controller.setLoop(looping);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = 3.336667;
	a.ended = true;
	a.paused = true;
	b.currentTime = 3.3368;
	a.dispatchEvent(new Event("ended"));
	// A real seek inside the playable timeline releases the ended flag.
	if (a.currentTime < 3.336667) a.ended = false;
	await vi.advanceTimersByTimeAsync(30);
	expect(current()?.status).toBe(looping ? "playing" : "ended");
	expect(a.currentTime).toBeLessThan(3.336667);
	expect(a.currentTime).toBe(b.currentTime);
	if (looping) expect(b.currentTime).toBe(1);
	else expect(b.currentTime).toBeGreaterThan(3.336);
	controller.dispose();
});

it("holds the target during provisional MP4 duration, then seeks only after the clamped peer can reach it", () => {
	const { a, b, controller, current } = setup(false);
	a.duration = 1.6;
	let time = 0;
	Object.defineProperty(a, "currentTime", {
		get: () => time,
		set: (value) => {
			time = Math.min(value, a.duration);
		},
	});
	a.show(0.25);
	b.show(0.125);
	expect(current()?.status).toBe("seeking");
	expect(b.paused).toBe(true);
	a.duration = 10;
	a.dispatchEvent(new Event("durationchange"));
	expect([a.currentTime, b.currentTime]).toEqual([2.25, 2.125]);
	expect(current()?.status).toBe("paused");
	controller.dispose();
});

it("holds at the last available input picture when waiting fires before the output reaches the loop point", async () => {
	const { a, b, controller, current } = setup(false);
	a.show(0);
	b.show(0);
	controller.setLoop(true);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = 5.95;
	a.readyState = 2;
	b.currentTime = 6;
	a.dispatchEvent(new Event("waiting"));
	b.dispatchEvent(new Event("timeupdate"));
	expect(a.paused && b.paused).toBe(true);
	expect(current()).toMatchObject({ status: "seeking", seconds: 5.95 });
	expect(b.currentTime).toBe(5.95);
	a.readyState = 3;
	a.dispatchEvent(new Event("canplay"));
	await vi.advanceTimersByTimeAsync(1);
	expect(current()?.status).toBe("playing");
	controller.dispose();
});

it("honors exact seek requests even when the browser reports a coarser media clock", async () => {
	const a = new Video(),
		b = new Video();
	const seeks = new Map<Video, number>();
	for (const v of [a, b])
		Object.defineProperty(v, "currentTime", {
			get() {
				const t = seeks.get(v) ?? 0;
				return t === 0.003 ? 0.002 : Math.round(t * 500) / 500;
			},
			set(value: number) {
				seeks.set(v, value);
			},
		});
	const states: VideoPosition[] = [];
	const c = connectReviewVideos(
		a as unknown as HTMLVideoElement,
		b as unknown as HTMLVideoElement,
		{ input: "/input", output: "/output" },
		{ startSeconds: 0.003, endSeconds: 4.56 },
		2,
		(p) => states.push(p),
	);
	a.show(0);
	b.show(0);
	c.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = b.currentTime = 4.56;
	b.dispatchEvent(new Event("timeupdate"));
	expect(states.at(-1)?.status).toBe("ended");
	for (const v of [a, b]) expect(seeks.get(v)).toBeLessThan(4.56);
	c.toggle();
	await vi.advanceTimersByTimeAsync(20);
	expect(states.at(-1)).toMatchObject({ status: "playing", seconds: 0.003 });
	for (const v of [a, b]) expect(seeks.get(v)).toBe(0.003);
	c.dispose();
});

it("does not wait for duration growth when a rounded seek has already landed on the requested picture", async () => {
	const { a, b, controller, current } = setup(false, 2.236);
	a.duration = 2.234;
	let time = 0;
	Object.defineProperty(a, "currentTime", {
		get: () => time,
		set: (value) => {
			time = Math.min(value, a.duration);
		},
	});
	a.show(0);
	b.show(0);
	expect(controller.seek(2.235)).toBe(true);
	expect([a.currentTime, b.currentTime]).toEqual([2.234, 2.235]);
	await vi.advanceTimersByTimeAsync(10_001);
	expect(current()).toMatchObject({ status: "paused", seconds: 2.235 });
	controller.dispose();
});

it("pauses inside the shorter source when the output clock has reached a rounded window tail", async () => {
	const { a, b, controller, current } = setup(false, 3.337);
	a.duration = 3.336667;
	let time = 0;
	Object.defineProperty(a, "currentTime", {
		get: () => time,
		set: (value) => {
			time = Math.min(value, a.duration);
		},
	});
	a.show(0);
	b.show(0);
	controller.toggle();
	await vi.advanceTimersByTimeAsync(1);
	a.currentTime = 3.32;
	b.currentTime = 3.3368;
	controller.toggle();
	await vi.advanceTimersByTimeAsync(10_001);
	expect(current()?.status).toBe("paused");
	expect(a.currentTime).toBe(b.currentTime);
	expect(a.currentTime).toBeLessThan(a.duration);
	expect(a.currentTime).toBeGreaterThan(3.336);
	controller.dispose();
});
