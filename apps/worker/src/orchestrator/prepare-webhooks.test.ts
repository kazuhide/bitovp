import { afterEach, expect, it, vi } from "vitest";
import { prepareWebhooks } from "./prepare-webhooks";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
it("registers the exact target before yielding to START without retaining a timer", async () => {
	vi.useFakeTimers();
	const register = vi.fn().mockResolvedValue(undefined);
	await prepareWebhooks(register, { encodingJobId: "job" });
	expect(register).toHaveBeenCalledExactlyOnceWith({ encodingJobId: "job" });
	expect(vi.getTimerCount()).toBe(0);
});
it("bounds slow registration and defers a late failure to sweep recovery", async () => {
	vi.useFakeTimers();
	let reject!: (error: Error) => void;
	const delayed = new Promise<void>((_, fail) => {
		reject = fail;
	});
	const start = vi.fn();
	const pending = prepareWebhooks(() => delayed, {
		liveChannelRunId: "run",
	}).then(start);
	await vi.advanceTimersByTimeAsync(4999);
	expect(start).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	await pending;
	reject(new Error("provider"));
	expect(start).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});
it("does not expose the callback URL on a registration failure", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	await prepareWebhooks(
		async () => {
			throw Error("secret-callback");
		},
		{ encodingJobId: "job" },
	);
	expect(warn).toHaveBeenCalledOnce();
	expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-callback");
});
