import type { CompiledOperation } from "@bitovp/core";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWakeBus, VOD_TERMINAL_WAKE_PREFIX } from "../notify/wake-bus";
import { runInOrganization } from "../tenant/scope";
import { tenantVodEncodingWake, tenantWakeSleep } from "../tenant/wake";
import { type ExecutorContext, executeStep } from "./executor";
import { fakeSdk } from "./fake-sdk";
import {
	BitmovinCallError,
	createBitmovinSdkOps,
	type SdkOps,
} from "./sdk-ops";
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
describe("VOD terminal status diagnostics", () => {
	afterEach(() => vi.unstubAllGlobals());

	function sdkStatus(result: object, withholdProviderDetails?: true) {
		vi.stubGlobal("fetch", async () => Response.json({ data: { result } }));
		return context(
			createBitmovinSdkOps(
				{ apiKey: "fixture-only", withholdProviderDetails },
				async () => {},
			).getEncodingStatus,
		);
	}

	it("retains the provider code and specific failure before the job error is truncated", async () => {
		const cause = "Error transferring output.mp4 to your storage";
		const messages = [
			{ type: "INFO", text: "Encoding in progress. ".repeat(30) },
			{ type: "ERROR", text: "Encoding has failed." },
			{ type: "INFO", text: "Progressive MP4 muxing finished" },
			{ type: "ERROR", text: `Progressive MP4 muxing failed. ${cause}` },
			{ type: "ERROR", text: cause },
			{ type: "ERROR", text: "Audio output unavailable" },
			{ type: "ERROR", text: "Audio output unavailable" },
		];
		const ctx = sdkStatus({ status: "ERROR", error: { code: -1 }, messages });
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: `await:encoding ended ERROR: Bitmovin error code -1; Progressive MP4 muxing failed. ${cause}; Audio output unavailable`,
		});
		// Other consumers, including Live, still receive their full message list.
		expect((await ctx.sdk.getEncodingStatus("enc")).messages).toEqual(
			messages.map(({ text }) => text),
		);
	});

	it("omits progress when the provider gives no failure message or code", async () => {
		const ctx = sdkStatus({
			status: "ERROR",
			messages: [{ type: "INFO", text: "Download finished" }],
		});
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: "await:encoding ended ERROR",
		});
	});

	it("preserves a task-level reason when messages only report progress or generic failure", async () => {
		const ctx = sdkStatus({
			status: "ERROR",
			error: { code: 10000, text: "Unable to decode input video stream." },
			messages: [
				{ type: "INFO", text: "Downloading…" },
				{ type: "ERROR", text: "Encoding has failed." },
			],
		});
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message:
				"await:encoding ended ERROR: Bitmovin error code 10000; Unable to decode input video stream.",
		});
	});

	it.each([
		true,
		undefined,
	] as const)("protects task-level error text with the same policy as messages (%s)", async (withhold) => {
		const ctx = sdkStatus(
			{
				status: "ERROR",
				error: {
					code: 2104,
					text: withhold
						? "Internal media name"
						: "Read https://fixture.invalid/video?token=private",
				},
			},
			withhold,
		);
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: `await:encoding ended ERROR: Bitmovin error code 2104${withhold ? "" : "; [withheld]"}`,
		});
	});

	it("keeps an untyped cause when the only typed error is generic", async () => {
		const ctx = sdkStatus({
			status: "TRANSFER_ERROR",
			error: { code: 1.5 },
			messages: [
				{ type: "INFO", text: "Uploading…" },
				{ type: "ERROR", text: "Encoding has failed." },
				{ text: "Destination unavailable" },
			],
		});
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: "await:encoding ended TRANSFER_ERROR: Destination unavailable",
		});
	});

	it.each([
		"task",
		"message",
	])("prefers an available reason to a withheld %s diagnostic", async (source) => {
		const sensitive = "Read https://fixture.invalid/video?token=private";
		const cause = "Error transferring folder/output.mp4 to your storage";
		const ctx = sdkStatus({
			status: "ERROR",
			error: {
				code: -1,
				text:
					source === "task"
						? sensitive
						: "Unable to determine if the error is retryable.",
			},
			messages: [
				{
					type: "ERROR",
					text: source === "message" ? sensitive : "Encoding has failed.",
				},
				{ text: cause },
			],
		});
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: `await:encoding ended ERROR: Bitmovin error code -1; ${cause}`,
		});
	});

	it.each([
		true,
		undefined,
	] as const)("respects provider withholding (%s) and storage redaction", async (protectedJob) => {
		const ctx = sdkStatus(
			{
				status: "ERROR",
				error: { code: 2104 },
				messages: [
					{ type: "INFO", text: "Input downloaded" },
					{
						type: "ERROR",
						text: "Read https://fixture.invalid/asset?sig=private",
					},
				],
			},
			protectedJob,
		);
		await expect(executeStep(op, ctx)).rejects.toMatchObject({
			message: `await:encoding ended ERROR: Bitmovin error code 2104${protectedJob ? "" : "; [withheld]"}`,
		});
	});
});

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

// The Redis subscriber wakes both the ordinary sleeper and the terminal watch.
function terminalSignal(bus: ReturnType<typeof createWakeBus>, org: string) {
	bus.signal(`${org}:enc`);
	bus.signal(`${VOD_TERMINAL_WAKE_PREFIX}${org}:enc`);
}

it.each([
	"fallback",
	"queued",
	"grace",
	"retry",
	"in-flight",
])("consumes a terminal wake during %s polling exactly once", async (mode) => {
	vi.useFakeTimers();
	try {
		const org = "00000000-0000-4000-8000-00000000000a";
		const bus = createWakeBus();
		const sleep = tenantWakeSleep(bus);
		const watch = tenantVodEncodingWake(bus);
		const renew = vi.fn(async () => {});
		const initialReads = mode === "grace" ? 4 : 2;
		let count = 0;
		const get = vi.fn(async () => {
			count++;
			if (count === 1 && mode === "in-flight")
				await new Promise((resolve) => setTimeout(resolve, 1_500));
			if (count === 1 && mode === "retry") throw transient();
			if (count === 1 && mode === "queued") return { status: "QUEUED" };
			return { status: count >= initialReads + 3 ? "FINISHED" : "RUNNING" };
		});
		const ctx = context(get);
		ctx.poll.timeoutMs = 120_000;
		ctx.poll.intervalMs = 10_000;
		ctx.poll.sleep = async (ms) => {
			await sleep(ms, () => ["enc"]);
			await renew();
		};
		ctx.watchVodEncoding = (id) =>
			createVodStatusWait({
				watch: watch(id),
				intervalMs: ctx.poll.intervalMs,
				readIntervalMs: async () =>
					mode === "fallback" && count === 1 ? null : 30_000,
				pollSleep: ctx.poll.sleep,
				renewLease: renew,
				shouldCancel: async () => false,
			});
		const pending = runInOrganization(org, () => executeStep(op, ctx));
		await vi.advanceTimersByTimeAsync(1_000);
		if (mode === "grace") {
			terminalSignal(bus, org);
			await vi.advanceTimersByTimeAsync(15_000);
		}
		expect(bus.size()).toBe(mode === "in-flight" ? 0 : 1);
		terminalSignal(bus, org);
		await vi.advanceTimersByTimeAsync(mode === "in-flight" ? 500 : 0);
		expect(get).toHaveBeenCalledTimes(initialReads);
		expect(renew).toHaveBeenCalledTimes(initialReads - 1);
		// Two ordinary readbacks to settle the stale RUNNING result, then
		// the original adaptive cadence with no lingering terminal wake.
		for (let i = 1; i <= 2; i++) {
			await vi.advanceTimersByTimeAsync(10_000);
			expect(get).toHaveBeenCalledTimes(initialReads + i);
		}
		await vi.advanceTimersByTimeAsync(29_999);
		expect(get).toHaveBeenCalledTimes(initialReads + 2);
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toMatchObject({
			response: { status: "FINISHED" },
		});
		expect(get).toHaveBeenCalledTimes(initialReads + 3);
		expect(bus.size()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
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
				readIntervalMs: async () => 30_000,
				pollSleep: ctx.poll.sleep,
				renewLease: async () => {},
				shouldCancel: async () => false,
			});

		const pending = runInOrganization(org, () => executeStep(op, ctx));
		await vi.advanceTimersByTimeAsync(0);
		expect(get).toHaveBeenCalledExactlyOnceWith("enc");
		terminalSignal(bus, otherOrg);
		resolveInitial({ status: "RUNNING" });
		await vi.advanceTimersByTimeAsync(0);
		expect(get).toHaveBeenCalledTimes(1);

		terminalSignal(bus, org);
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

it.each([
	["missing", true, "FINISHED"],
	["short", true, "FINISHED"],
	["failed", true, "FINISHED"],
	["cancel", true, "FINISHED"],
	["cancel", false, "FINISHED"],
	["cancel", false, "RUNNING"],
] as const)("fences the next GET after a delayed %s check (reset %s, provider %s)", async (check, reset, status) => {
	vi.useFakeTimers();
	try {
		const get = vi
			.fn()
			.mockResolvedValueOnce({ status: "RUNNING" })
			.mockResolvedValue({ status });
		const ctx = context(get);
		ctx.poll.timeoutMs = 120_000;
		ctx.poll.intervalMs = 10_000;
		const start = Date.now();
		const delayed = () => new Promise((resolve) => setTimeout(resolve, 3_000));
		const lost = new Error("job ownership lost");
		let owned = true;
		let cancelRequested = false;
		const renewLease = vi.fn(async () => {
			if (!owned) throw lost;
		});
		const shouldCancel = async () => {
			if (check === "cancel" && Date.now() === start + 10_000) await delayed();
			// A deleted job also reads as canceled.
			return !owned || cancelRequested;
		};
		ctx.shouldCancel = shouldCancel;
		ctx.watchVodEncoding = (id) =>
			createVodStatusWait({
				watch: createWakeBus().watch(id),
				intervalMs: ctx.poll.intervalMs,
				readIntervalMs: async () => {
					if (Date.now() === start) return 30_000;
					await delayed();
					if (check === "failed") throw new Error("lookup failed");
					return check === "short" ? 10_000 : null;
				},
				pollSleep: ctx.poll.sleep,
				renewLease,
				shouldCancel,
			});
		const result = executeStep(op, ctx).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(11_000);
		expect(get).toHaveBeenCalledOnce();
		expect(renewLease).toHaveBeenCalledOnce();
		owned = !reset;
		cancelRequested = !reset;
		await vi.advanceTimersByTimeAsync(2_000);
		const outcome = await result;
		if (reset) {
			expect(get).toHaveBeenCalledOnce();
			expect(outcome).toBe(lost);
		} else {
			expect(get).toHaveBeenCalledTimes(2);
			if (status === "FINISHED")
				expect(outcome).toMatchObject({ response: { status } });
			else
				expect(outcome).toMatchObject({
					message: "await:encoding interrupted: cancel requested",
				});
		}
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it("treats repeated terminal wakes as read requests until the API confirms an outcome", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.constantFrom("RUNNING", "QUEUED", "CREATED"), {
				maxLength: 10,
			}),
			fc.constantFrom("FINISHED", "ERROR", "TRANSFER_ERROR", "CANCELED"),
			async (intermediate, outcome) => {
				const bus = createWakeBus();
				const reads = ["RUNNING", ...intermediate, outcome];
				const ctx = context(async (id) => {
					const status = reads.shift();
					if (!status) throw new Error("unexpected extra status request");
					// Redeliveries while the API still reports a nonterminal job at 100%.
					bus.signal(id);
					bus.signal(id);
					return { status, progress: 100 };
				});
				ctx.watchVodEncoding = (id) =>
					createVodStatusWait({
						watch: bus.watch(id),
						intervalMs: ctx.poll.intervalMs,
						readIntervalMs: async () => 30_000,
						pollSleep: ctx.poll.sleep,
						renewLease: async () => {},
						shouldCancel: async () => false,
					});
				const result = executeStep(op, ctx);
				if (outcome === "FINISHED")
					await expect(result).resolves.toMatchObject({
						response: { status: outcome },
					});
				else await expect(result).rejects.toThrow(`ended ${outcome}`);
				expect(reads).toHaveLength(0);
			},
		),
		{ numRuns: 80, seed: 293071 },
	);
});
