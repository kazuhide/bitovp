import { describe, expect, it, vi } from "vitest";
import { createWakeBus } from "./wake-bus";

/**
 *  PR3 / #16: a signal for an id the sleeper cares about cuts the
 * sleep short; foreign signals do not; with no signal the timer fires — the
 * fixed-interval poll is the floor, never regressed.
 */

const sleepMs = () => new Promise((r) => setTimeout(r, 5));

describe("createWakeBus", () => {
	it("coalesces signals while an encoding status read is in flight", async () => {
		vi.useFakeTimers();
		try {
			const bus = createWakeBus();
			const watcher = bus.watch("org-1:enc-1");
			bus.signal("org-2:enc-1");
			bus.signal("org-1:enc-1");
			bus.signal("org-1:enc-1");
			await expect(watcher.wait(5000)).resolves.toBe(true);

			const pending = watcher.wait(5000);
			expect(vi.getTimerCount()).toBe(1);
			watcher.close();
			await expect(pending).resolves.toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels just the current timer and leaves the watcher subscribed", async () => {
		vi.useFakeTimers();
		try {
			const bus = createWakeBus();
			const watch = bus.watch("org:encoding");
			const controller = new AbortController();
			const pending = watch.wait(10_000, controller.signal);
			expect(vi.getTimerCount()).toBe(1);
			controller.abort();
			expect(vi.getTimerCount()).toBe(0);
			await expect(pending).resolves.toBe(false);
			bus.signal("org:encoding");
			await expect(watch.wait(10_000, controller.signal)).resolves.toBe(false);
			await expect(watch.wait(10_000)).resolves.toBe(true);
			const late = new AbortController();
			const first = watch.wait(10_000, late.signal);
			bus.signal("org:encoding");
			await expect(first).resolves.toBe(true);
			const next = watch.wait(10_000);
			late.abort();
			expect(vi.getTimerCount()).toBe(1);
			bus.signal("org:encoding");
			await expect(next).resolves.toBe(true);
			expect(vi.getTimerCount()).toBe(0);
			watch.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a matching signal wakes the sleeper early", async () => {
		const bus = createWakeBus();
		const started = Date.now();
		const parked = bus.sleep(5_000, (id) => id === "enc-1");
		await sleepMs();
		bus.signal("enc-1");
		await parked;
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(bus.size()).toBe(0);
	});

	it("a FOREIGN signal does not wake it; the timer still fires", async () => {
		const bus = createWakeBus();
		const started = Date.now();
		const parked = bus.sleep(50, (id) => id === "enc-1");
		bus.signal("enc-OTHER");
		await parked;
		// Woken by the 50ms timer, not the foreign signal.
		expect(Date.now() - started).toBeGreaterThanOrEqual(45);
		expect(bus.size()).toBe(0);
	});

	it("one signal wakes EVERY interested sleeper (two jobs, one encoding)", async () => {
		const bus = createWakeBus();
		const a = bus.sleep(5_000, () => true);
		const b = bus.sleep(5_000, () => true);
		await sleepMs();
		expect(bus.size()).toBe(2);
		bus.signal("enc-1");
		await Promise.all([a, b]);
		expect(bus.size()).toBe(0);
	});

	it("the interest getter is evaluated at SIGNAL time, not sleep time", async () => {
		// The encoding id does not exist until CREATE_ENCODING runs — the
		// executor's getter must be read late (the processor seam's contract).
		const bus = createWakeBus();
		const ids: string[] = [];
		const parked = bus.sleep(5_000, (id) => ids.includes(id));
		await sleepMs();
		bus.signal("enc-1"); // not yet interesting
		// STILL parked — without this line the test pinned nothing beyond the
		// foreign-signal case (review-186 N5/M10: a bus that wakes everyone
		// satisfied await+size(0) here while test 2 alone went red).
		expect(bus.size()).toBe(1);
		ids.push("enc-1");
		bus.signal("enc-1"); // now it is
		await parked;
		expect(bus.size()).toBe(0);
	});
});
