import type { AppPrismaClient } from "@bitovp/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeWorkerSdk } from "./make-sdk";
import { CancelRequested } from "./ops/exec-shared";

const modes = ["VOD", "CUSTOM", "HD", "CHANNEL"] as const;
function reply(result: unknown, status = 200) {
	return new Response(JSON.stringify({ status: "SUCCESS", data: { result } }), {
		status,
		headers: { "content-type": "application/json" },
	});
}
function settleWindow() {
	return new Response(
		JSON.stringify({
			status: "ERROR",
			data: { code: 1004, message: "Synthetic settle window" },
		}),
		{ status: 500, headers: { "content-type": "application/json" } },
	);
}
function make(control: {
	check(attempted: boolean): Promise<void>;
	sleep(ms: number): Promise<void>;
}) {
	return makeWorkerSdk({
		auditLog: { create: vi.fn(async () => ({})) },
	} as unknown as AppPrismaClient)({
		apiKey: "synthetic-key",
		tenantOrgId: null,
		bitmovinAccountId: "synthetic-account",
		startControl: control,
	});
}
function start(sdk: ReturnType<typeof make>, mode: (typeof modes)[number]) {
	return mode === "VOD"
		? sdk.startEncoding("owned-encoding", {})
		: sdk.startLiveEncoding("owned-encoding", {
				streamKey: "synthetic",
				encodingOption: mode,
			});
}
afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("START control through the production SDK factory", () => {
	it.each([
		"RUNNING",
		"UNKNOWN",
		"CREATED",
	])("rechecks the same 24/7 encoding before retrying a 1004 response (%s)", async (status) => {
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			calls.push(`${init.method} ${new URL(url).pathname}`);
			if (calls.length === 1) return settleWindow();
			return init.method === "GET"
				? reply({ status })
				: reply({ id: "owned-encoding" }, 202);
		});
		const sdk = make({ check: async () => {}, sleep: async () => {} });
		const pending = start(sdk, "CHANNEL");
		if (status === "UNKNOWN")
			await expect(pending).rejects.toThrow(/24\/7 channel start/);
		else await expect(pending).resolves.toBeUndefined();
		const post =
			"POST /v1/encoding/encodings/owned-encoding/live/channel/start";
		expect(calls).toEqual([
			post,
			"GET /v1/encoding/encodings/owned-encoding/status",
			...(status === "CREATED" ? [post] : []),
		]);
	});

	it.each([
		"RUNNING",
		"CREATED",
	])("reconciles a 24/7 START timeout against %s without resending the key or changing service", async (status) => {
		const create = vi.fn(async (_arg: unknown) => ({}));
		const sdk = makeWorkerSdk({
			auditLog: { create },
		} as unknown as AppPrismaClient)({
			apiKey: "synthetic",
			tenantOrgId: null,
			bitmovinAccountId: "synthetic-account",
		});
		const requests: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			requests.push(`${init.method} ${new URL(url).pathname}`);
			if (init.method === "POST") {
				expect(init.redirect).toBe("manual");
				expect(JSON.parse(String(init.body))).toMatchObject({
					streamKey: "privateChannelKey",
				});
				throw new Error("connection timed out");
			}
			return reply({ status });
		});
		const pending = sdk.startLiveEncoding("owned-encoding", {
			streamKey: "privateChannelKey",
			encodingOption: "CHANNEL",
		});
		if (status === "RUNNING") await expect(pending).resolves.toBeUndefined();
		else await expect(pending).rejects.toThrow();
		expect(requests).toEqual([
			"POST /v1/encoding/encodings/owned-encoding/live/channel/start",
			"GET /v1/encoding/encodings/owned-encoding/status",
		]);
		expect(create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				path: "/encoding/encodings/owned-encoding/live/channel/start",
				...(status === "RUNNING"
					? { response: { started: true, startReconciledFrom: "RUNNING" } }
					: {}),
			}),
		});
		expect(JSON.stringify(create.mock.calls)).not.toContain(
			"privateChannelKey",
		);
	});

	it.each([
		1007, 8015, 8005,
	])("does not fall back to another service after channel refusal %s", async (code) => {
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			calls.push(`${init.method} ${new URL(url).pathname}`);
			return init.method === "POST"
				? Response.json(
						{ status: "ERROR", data: { code, message: "channel unavailable" } },
						{ status: 403 },
					)
				: reply({ status: "CREATED" });
		});
		const sdk = make({ check: async () => {}, sleep: async () => {} });
		await expect(start(sdk, "CHANNEL")).rejects.toMatchObject({
			errorCode: code,
		});
		expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
			"POST /v1/encoding/encodings/owned-encoding/live/channel/start",
		]);
	});

	it("records a failed VOD start without persisting a signed storage diagnostic", async () => {
		const create = vi.fn(async (_arg: unknown) => ({}));
		const sdk = makeWorkerSdk({
			auditLog: { create },
		} as unknown as AppPrismaClient)({
			apiKey: "synthetic",
			tenantOrgId: null,
			bitmovinAccountId: "synthetic-account",
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							status: "ERROR",
							data: {
								code: 1001,
								message:
									"Cannot read https://fixture.invalid/object?signature=START_AUDIT_FIXTURE",
							},
						}),
						{ status: 400, headers: { "content-type": "application/json" } },
					),
			),
		);
		await expect(sdk.startEncoding("owned-encoding", {})).rejects.toThrow();
		expect(create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				path: "/encoding/encodings/owned-encoding/start",
				statusCode: 400,
				error: "[withheld] (code 1001)",
				response: { errorCode: 1001 },
			}),
		});
		expect(JSON.stringify(create.mock.calls)).not.toContain(
			"START_AUDIT_FIXTURE",
		);
	});
	it.each(
		modes,
	)("%s stops its first 1004 delay promptly without another send or success reconciliation", async (mode) => {
		vi.useFakeTimers();
		const calls: { method: string; path: string }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				calls.push({
					method: init?.method ?? "GET",
					path: new URL(url).pathname,
				});
				return init?.method === "POST"
					? settleWindow()
					: reply({ status: "RUNNING" });
			}),
		);
		let cancelled = false;
		let signal: CancelRequested | undefined;
		const sdk = make({
			check: async (attempted) => {
				if (cancelled) {
					signal = new CancelRequested("start", !attempted);
					throw signal;
				}
			},
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		});
		let outcome: unknown;
		void start(sdk, mode).then(
			() => {
				outcome = "success";
			},
			(error) => {
				outcome = error;
			},
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toHaveLength(1);
		cancelled = true;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(outcome).toBeInstanceOf(CancelRequested);
		expect(outcome).toBe(signal);
		expect(signal?.beforeSend).toBe(false);
		expect(calls).toHaveLength(1);
	});
	it.each(
		modes,
	)("%s preserves an ownership error during the retry wait", async (mode) => {
		vi.useFakeTimers();
		const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
			init?.method === "POST" ? settleWindow() : reply({ status: "RUNNING" }),
		);
		vi.stubGlobal("fetch", fetch);
		const lost = new Error("Synthetic owner replaced");
		let current = true;
		const sdk = make({
			check: async () => {
				if (!current) throw lost;
			},
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		});
		let outcome: unknown;
		void start(sdk, mode).then(
			() => {
				outcome = "success";
			},
			(error) => {
				outcome = error;
			},
		);
		await vi.advanceTimersByTimeAsync(0);
		current = false;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(outcome).toBe(lost);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it.each(
		modes,
	)("%s awaits an in-flight accepted response before propagating cancellation", async (mode) => {
		vi.useFakeTimers();
		let accept: ((response: Response) => void) | undefined;
		const fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					accept = resolve;
				}),
		);
		vi.stubGlobal("fetch", fetch);
		let cancelled = false;
		const sdk = make({
			check: async (attempted) => {
				if (cancelled) throw new CancelRequested("start", !attempted);
			},
			sleep: async () => {},
		});
		let outcome: unknown;
		void start(sdk, mode).then(
			() => {
				outcome = "success";
			},
			(error) => {
				outcome = error;
			},
		);
		await vi.advanceTimersByTimeAsync(0);
		cancelled = true;
		expect(outcome).toBeUndefined();
		expect(accept).toBeDefined();
		accept?.(reply({ id: "owned-encoding" }, 202));
		await vi.advanceTimersByTimeAsync(0);
		expect(outcome).toBeInstanceOf(CancelRequested);
		expect((outcome as CancelRequested).beforeSend).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
