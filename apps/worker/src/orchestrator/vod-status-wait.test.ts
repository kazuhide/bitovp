import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWakeBus } from "../notify/wake-bus";
import { createVodStatusWait } from "./vod-status-wait";

function waiter() {
	const bus = createWakeBus();
	const requirePolling = vi.fn(async (ms: number) => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
	const renew = vi.fn().mockResolvedValue(undefined);
	const shouldCancel = vi.fn().mockResolvedValue(false);
	const confirmed = vi.fn().mockResolvedValue(30_000);
	const watch = bus.watch("org:encoding");
	const wait = createVodStatusWait({
		watch,
		intervalMs: 10_000,
		readIntervalMs: confirmed,
		pollSleep: requirePolling,
		renewLease: renew,
		shouldCancel,
	});
	return { bus, requirePolling, renew, shouldCancel, confirmed, wait };
}

function deferredInterval() {
	let resolve!: (value: number | null) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<number | null>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	return { promise, resolve, reject };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createVodStatusWait", () => {
	it("registered RUNNING uses local lease checks and one readback at most 30 seconds later", async () => {
		const deps = waiter();
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(deps.renew).toHaveBeenCalledTimes(2);
		expect(deps.shouldCancel).toHaveBeenCalledTimes(2);
		expect(deps.requirePolling).not.toHaveBeenCalled();
		expect(deps.confirmed).toHaveBeenCalledTimes(3);
		expect(readback).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(readback).toHaveBeenCalledTimes(1);
		deps.wait.close();
	});

	it("never shifts a scheduled read later when more progress arrives", async () => {
		const deps = waiter();
		deps.confirmed.mockResolvedValueOnce(18_000);
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		await vi.advanceTimersByTimeAsync(17_999);
		expect(readback).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(readback).toHaveBeenCalledOnce();
		deps.wait.close();
	});

	it.each([
		null,
		10_000,
	])("reads on the next lease tick when coverage resets to %s", async (reset) => {
		const deps = waiter();
		deps.confirmed.mockResolvedValueOnce(30_000).mockResolvedValueOnce(reset);
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(readback).toHaveBeenCalledOnce();
		expect(deps.renew).toHaveBeenCalledTimes(2);
		expect(deps.requirePolling).not.toHaveBeenCalled();
		deps.wait.close();
	});

	it("retains terminal wakeups during the ordinary interval after a burst", async () => {
		const deps = waiter();
		deps.confirmed.mockResolvedValue(10_000);
		deps.bus.signal("org:encoding");
		await deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		expect(deps.renew).toHaveBeenCalledOnce();
		deps.wait.close();
	});

	it("counts coverage lookup time towards the deadline and fences before reading", async () => {
		const deps = waiter();
		const clock = Date.now();
		deps.confirmed.mockImplementationOnce(async () => {
			vi.setSystemTime(clock + 10_001);
			return 10_000;
		});
		await deps.wait.waitAfter("RUNNING", clock + 120_000);
		expect(deps.renew).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
		deps.wait.close();
	});

	it("reads immediately if the registration lookup fails at the next lease check", async () => {
		const deps = waiter();
		deps.confirmed
			.mockResolvedValueOnce(30_000)
			.mockRejectedValueOnce(new Error("connection lost"));
		const pending = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(deps.renew).toHaveBeenCalledTimes(2);
		expect(deps.requirePolling).not.toHaveBeenCalled();
		deps.wait.close();
	});

	it.each([
		[0, 500, 30_000],
		[10_000, 10_500, 30_000],
		[10_000, 120_000, 10_500],
	])("bounds a slow lookup starting at %i by deadline %i and read interval %i", async (offset, deadline, interval) => {
		const deps = waiter();
		if (offset) deps.confirmed.mockResolvedValueOnce(interval);
		deps.confirmed.mockImplementationOnce(
			() => new Promise((resolve) => setTimeout(() => resolve(30_000), 3_000)),
		);
		const readback = vi.fn();
		const start = Date.now();
		const pending = deps.wait
			.waitAfter("RUNNING", start + deadline)
			.then(readback);
		await vi.advanceTimersByTimeAsync(offset + 499);
		expect(deps.confirmed).toHaveBeenCalledTimes(offset ? 2 : 1);
		expect(readback).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(readback).toHaveBeenCalledOnce();
		await pending;
		expect(deps.renew).toHaveBeenCalledTimes(offset ? 2 : 1);
		deps.wait.close();
		await vi.advanceTimersByTimeAsync(2_500);
		expect(readback).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		0, 10_000,
	])("interrupts a pending registration check at %i on a terminal signal", async (offset) => {
		const deps = waiter();
		if (offset) deps.confirmed.mockResolvedValueOnce(30_000);
		const lookup = deferredInterval();
		deps.confirmed.mockReturnValueOnce(lookup.promise);
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		await vi.advanceTimersByTimeAsync(offset + 200);
		expect(vi.getTimerCount()).toBe(1);
		deps.bus.signal("org:encoding");
		await vi.advanceTimersByTimeAsync(0);
		expect(readback).toHaveBeenCalledOnce();
		await pending;
		expect(vi.getTimerCount()).toBe(0);
		expect(deps.renew).toHaveBeenCalledTimes(offset ? 2 : 1);
		lookup.reject(new Error("late registration failure"));
		const settle = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await settle;
		expect(deps.requirePolling).toHaveBeenCalledExactlyOnceWith(10_000);
		deps.wait.close();
	});

	it("does not pile up metadata reads during a stall, and discards the late result", async () => {
		const deps = waiter();
		const lookup = deferredInterval();
		deps.confirmed.mockReturnValueOnce(lookup.promise).mockResolvedValue(null);
		const readback = vi.fn();
		for (let i = 1; i <= 3; i++) {
			const pending = deps.wait
				.waitAfter("RUNNING", Date.now() + 120_000)
				.then(readback);
			await vi.advanceTimersByTimeAsync(9_999);
			expect(vi.getTimerCount()).toBe(1);
			expect(readback).toHaveBeenCalledTimes(i - 1);
			await vi.advanceTimersByTimeAsync(1);
			expect(readback).toHaveBeenCalledTimes(i);
			await pending;
			expect(vi.getTimerCount()).toBe(0);
		}
		expect(deps.confirmed).toHaveBeenCalledOnce();
		expect(deps.renew).toHaveBeenCalledTimes(3);
		lookup.resolve(30_000);
		await vi.advanceTimersByTimeAsync(0);
		const fallback = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await fallback;
		expect(deps.requirePolling).toHaveBeenCalledExactlyOnceWith(10_000);
		expect(deps.confirmed).toHaveBeenCalledTimes(2);
		deps.wait.close();
	});

	it("does not lose a signal racing a failed initial registration check", async () => {
		const deps = waiter();
		const lookup = deferredInterval();
		deps.confirmed.mockReturnValueOnce(lookup.promise);
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		lookup.resolve(null);
		deps.bus.signal("org:encoding");
		await vi.advanceTimersByTimeAsync(0);
		expect(readback).toHaveBeenCalledOnce();
		await pending;
		expect(deps.requirePolling).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		deps.wait.close();
	});

	it("includes time spent checking coverage when scheduling each lease tick", async () => {
		const deps = waiter();
		deps.confirmed.mockImplementation(
			() => new Promise((resolve) => setTimeout(() => resolve(30_000), 3_000)),
		);
		const pending = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		for (let i = 1; i <= 3; i++) {
			await vi.advanceTimersByTimeAsync(10_000);
			expect(deps.renew).toHaveBeenCalledTimes(i);
		}
		await pending;
		expect(vi.getTimerCount()).toBe(0);
		deps.wait.close();
	});

	it("wakes immediately even if a terminal signal arrived during the status GET", async () => {
		const deps = waiter();
		deps.bus.signal("org:encoding");
		const clock = Date.now();
		await deps.wait.waitAfter("RUNNING", clock + 120_000);
		expect(Date.now()).toBe(clock);
		expect(deps.renew).toHaveBeenCalledTimes(1);

		// An eventually consistent provider status may still be RUNNING on
		// the first read. Its next read gets a short opportunity to settle.
		const settle = deps.wait.waitAfter("RUNNING", clock + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await settle;
		expect(deps.requirePolling).toHaveBeenCalledExactlyOnceWith(10_000);
		deps.wait.close();
	});

	it.each([
		"RUNNING",
		"QUEUED",
	])("keeps the ordinary interval for %s when waiting without terminal webhook coverage", async (status) => {
		const deps = waiter();
		deps.confirmed.mockResolvedValue(null);
		const pending = deps.wait.waitAfter(status, Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(deps.requirePolling).toHaveBeenCalledExactlyOnceWith(10_000);
		expect(deps.renew).not.toHaveBeenCalled();
		deps.wait.close();
	});

	it("returns for a final provider check when a cancellation is requested mid-wait", async () => {
		const deps = waiter();
		deps.shouldCancel.mockResolvedValue(true);
		const pending = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(deps.renew).toHaveBeenCalledTimes(2);
		deps.wait.close();
	});

	it("honors the original deadline inside a local timer interval", async () => {
		const deps = waiter();
		const pending = deps.wait.waitAfter("RUNNING", Date.now() + 417);
		await vi.advanceTimersByTimeAsync(417);
		await pending;
		expect(deps.renew).toHaveBeenCalledTimes(1);
		deps.wait.close();
	});

	it("surfaces lease loss without performing another provider status read", async () => {
		const deps = waiter();
		deps.renew.mockRejectedValueOnce(new Error("lease lost"));
		const expectation = expect(
			deps.wait.waitAfter("RUNNING", Date.now() + 120_000),
		).rejects.toThrow("lease lost");
		await vi.advanceTimersByTimeAsync(10_000);
		await expectation;
		expect(deps.shouldCancel).not.toHaveBeenCalled();
		deps.wait.close();
	});

	it("keeps ordinary readback if checking registration fails", async () => {
		const deps = waiter();
		deps.confirmed.mockRejectedValueOnce(new Error("DB unavailable"));
		const pending = deps.wait.waitAfter("RUNNING", Date.now() + 120_000);
		await vi.advanceTimersByTimeAsync(10_000);
		await pending;
		expect(deps.requirePolling).toHaveBeenCalledExactlyOnceWith(10_000);
		deps.wait.close();
	});
});
