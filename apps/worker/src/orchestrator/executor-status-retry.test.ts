import type { CompiledOperation } from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWakeBus, VOD_TERMINAL_WAKE_PREFIX } from "../notify/wake-bus";
import { runInOrganization } from "../tenant/scope";
import { tenantVodEncodingWake } from "../tenant/wake";
import { type ExecutorContext, executeStep } from "./executor";
import { fakeSdk } from "./fake-sdk";
import { BitmovinCallError, type SdkOps } from "./sdk-ops";
import { createVodStatusWait } from "./vod-status-wait";

const op: CompiledOperation = {
	step: "await:encoding",
	kind: "AWAIT_ENCODING",
	payload: {},
	refs: { encodingId: "encoding" },
};
function context(
	getEncodingStatus: SdkOps["getEncodingStatus"],
): ExecutorContext {
	return {
		sdk: fakeSdk({ getEncodingStatus }),
		ids: new Map([["encoding", "enc"]]),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 10000, sleep: vi.fn(async () => {}) },
	};
}
const transient = () =>
	new BitmovinCallError("GET", "/encoding/encodings/enc/status", {
		httpStatusCode: 502,
		shortMessage: "Bad Gateway",
	});
afterEach(() => vi.restoreAllMocks());
describe("VOD status read recovery", () => {
	it.each([429, 502, 503, 504])("recovers HTTP%s", async (code) => {
		const get = vi
			.fn()
			.mockRejectedValueOnce(
				new BitmovinCallError("GET", "/status", { httpStatusCode: code }),
			)
			.mockResolvedValue({ status: "FINISHED" });
		await expect(executeStep(op, context(get))).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
		expect(get).toHaveBeenCalledTimes(2);
	});
	it.each([400, 401, 403, 404, 500])("does not retry HTTP%s", async (code) => {
		const error = Object.assign(new Error("HTTPfailure"), {
			httpStatusCode: code,
			cause: { code: "ECONNRESET" },
		});
		const get = vi.fn().mockRejectedValue(error);
		await expect(executeStep(op, context(get))).rejects.toBe(error);
		expect(get).toHaveBeenCalledTimes(1);
	});
	it("recovers a wrapped network error", async () => {
		const get = vi
			.fn()
			.mockRejectedValueOnce(
				new BitmovinCallError(
					"GET",
					"/status",
					Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
				),
			)
			.mockResolvedValue({ status: "FINISHED" });
		await expect(executeStep(op, context(get))).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
	});
	it("does not retry arbitrary errors", async () => {
		const error = new TypeError("unexpected response");
		const get = vi.fn().mockRejectedValue(error);
		await expect(executeStep(op, context(get))).rejects.toBe(error);
		expect(get).toHaveBeenCalledTimes(1);
	});
	it("limits consecutive failures to five retries and keeps the last error", async () => {
		const error = transient();
		const get = vi.fn().mockRejectedValue(error);
		const c = context(get);
		await expect(executeStep(op, c)).rejects.toBe(error);
		expect(get).toHaveBeenCalledTimes(6);
		expect(c.poll.sleep).toHaveBeenCalledTimes(5);
	});
	it("resets the failure budget after a successful RUNNING read", async () => {
		const get = vi.fn();
		for (let i = 0; i < 5; i++) get.mockRejectedValueOnce(transient());
		get.mockResolvedValueOnce({ status: "RUNNING" });
		for (let i = 0; i < 5; i++) get.mockRejectedValueOnce(transient());
		get.mockResolvedValue({ status: "FINISHED" });
		await expect(executeStep(op, context(get))).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
		expect(get).toHaveBeenCalledTimes(12);
	});
	it("keeps cooperative cancellation active during a read outage", async () => {
		const get = vi.fn().mockRejectedValue(transient());
		const c = context(get);
		c.shouldCancel = vi.fn().mockResolvedValue(true);
		await expect(executeStep(op, c)).rejects.toMatchObject({
			name: "CancelRequested",
		});
		expect(get).toHaveBeenCalledTimes(1);
		expect(c.poll.sleep).not.toHaveBeenCalled();
	});
	it("does not extend the existing deadline", async () => {
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const get = vi.fn().mockRejectedValue(transient());
		const c = context(get);
		c.poll = {
			intervalMs: 100,
			timeoutMs: 25,
			sleep: vi.fn(async (ms) => {
				now += ms;
			}),
		};
		await expect(executeStep(op, c)).rejects.toBeInstanceOf(BitmovinCallError);
		expect(get).toHaveBeenCalledTimes(1);
		expect(c.poll.sleep).toHaveBeenCalledWith(25);
	});
	it("does not retry a START mutation", async () => {
		const c = context(vi.fn());
		const error = transient();
		vi.mocked(c.sdk.startEncoding).mockRejectedValue(error);
		await expect(
			executeStep({ ...op, kind: "START_ENCODING" }, c),
		).rejects.toBe(error);
		expect(c.sdk.startEncoding).toHaveBeenCalledTimes(1);
	});
	it("does not broaden manifest polling", async () => {
		const c = context(vi.fn());
		const error = transient();
		vi.mocked(c.sdk.getHlsManifestStatus).mockRejectedValue(error);
		c.ids.set("manifest", "manifest-id");
		await expect(
			executeStep(
				{ ...op, kind: "AWAIT_MANIFEST_HLS", refs: { manifestId: "manifest" } },
				c,
			),
		).rejects.toBe(error);
		expect(c.sdk.getHlsManifestStatus).toHaveBeenCalledTimes(1);
	});
	it("continues polling after a transient502 without restarting the encode", async () => {
		const get = vi
			.fn()
			.mockRejectedValueOnce(transient())
			.mockResolvedValueOnce({ status: "RUNNING" })
			.mockResolvedValue({ status: "FINISHED" });
		const ctx = context(get);
		await expect(executeStep(op, ctx)).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
		expect(get).toHaveBeenCalledTimes(3);
		expect(ctx.sdk.startEncoding).not.toHaveBeenCalled();
	});
});

it("delivers a VOD terminal wake through the tenant bus and verifies completion with Bitmovin", async () => {
	vi.useFakeTimers();
	try {
		const org = "00000000-0000-4000-8000-00000000000a";
		const otherOrg = "00000000-0000-4000-8000-00000000000b";
		const bus = createWakeBus();
		const watchEncoding = tenantVodEncodingWake(bus);
		let resolveInitial = (_value: { status: string }) => {};
		const initialRead = new Promise<{ status: string }>((resolve) => {
			resolveInitial = resolve;
		});
		const get = vi
			.fn()
			.mockReturnValueOnce(initialRead)
			.mockResolvedValueOnce({ status: "RUNNING" })
			.mockResolvedValue({ status: "FINISHED" });
		const ctx = context(get);
		ctx.poll.timeoutMs = 120_000;
		ctx.poll.intervalMs = 10_000;
		ctx.poll.sleep = vi.fn(async (ms) => {
			await new Promise<void>((resolve) => setTimeout(resolve, ms));
		});
		ctx.watchVodEncoding = (id) =>
			createVodStatusWait({
				watch: watchEncoding(id),
				intervalMs: ctx.poll.intervalMs,
				hasTerminalRegistrations: async () => true,
				pollSleep: ctx.poll.sleep,
				renewLease: async () => {},
				shouldCancel: async () => false,
			});

		const pending = runInOrganization(org, () => executeStep(op, ctx));
		await vi.advanceTimersByTimeAsync(0);
		expect(get).toHaveBeenCalledExactlyOnceWith("enc");
		bus.signal(`${VOD_TERMINAL_WAKE_PREFIX}${otherOrg}:enc`);
		resolveInitial({ status: "RUNNING" });
		await vi.advanceTimersByTimeAsync(0);
		expect(get).toHaveBeenCalledTimes(1);

		bus.signal(`${VOD_TERMINAL_WAKE_PREFIX}${org}:enc`);
		await vi.advanceTimersByTimeAsync(0);
		expect(get).toHaveBeenCalledTimes(2);
		// The signed event only caused an immediate read. A stale RUNNING
		// readback leaves the step pending until a canonical FINISHED read.
		await vi.advanceTimersByTimeAsync(10_000);
		await expect(pending).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
		expect(get).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});
