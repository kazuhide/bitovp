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
	const confirmed = vi.fn().mockResolvedValue(true);
	const watch = bus.watch("org:encoding");
	const wait = createVodStatusWait({
		watch,
		intervalMs: 10_000,
		hasTerminalRegistrations: confirmed,
		pollSleep: requirePolling,
		renewLease: renew,
		shouldCancel,
	});
	return { bus, requirePolling, renew, shouldCancel, confirmed, wait };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createVodStatusWait", () => {
	it("registered RUNNING uses local lease checks and one readback at 60 seconds", async () => {
		const deps = waiter();
		const readback = vi.fn();
		const pending = deps.wait
			.waitAfter("RUNNING", Date.now() + 120_000)
			.then(readback);
		await vi.advanceTimersByTimeAsync(59_999);
		expect(deps.renew).toHaveBeenCalledTimes(5);
		expect(deps.shouldCancel).toHaveBeenCalledTimes(5);
		expect(deps.requirePolling).not.toHaveBeenCalled();
		expect(deps.confirmed).toHaveBeenCalledTimes(1);
		expect(readback).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(readback).toHaveBeenCalledTimes(1);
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
		deps.confirmed.mockResolvedValue(false);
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
		expect(deps.renew).toHaveBeenCalledTimes(1);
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
