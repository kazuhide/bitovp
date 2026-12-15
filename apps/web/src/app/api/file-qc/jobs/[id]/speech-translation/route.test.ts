import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as waiting from "@/lib/server/file-qc-wait-transport";

const mocks = vi.hoisted(() => ({
	ctx: vi.fn(),
	flag: vi.fn(),
	job: vi.fn(),
	transport: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: mocks.ctx }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: mocks.flag,
}));

import { POST } from "./route";

const id = "12121212-1212-4121-8121-121212121212";
const org = "56565656-5656-4565-8565-565656565656";
const input = {
	segments: [{ number: 15, text: "Not yet." }],
	targetLanguage: "ja",
};
function run(body: unknown = input) {
	return POST(
		new Request("https://example.org", {
			method: "POST",
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}
function context(role: string, impersonating = false) {
	mocks.ctx.mockReturnValue({
		tenant: {
			organizationId: org,
			actor: "tester",
			role,
			isImpersonating: impersonating,
		},
		prisma: { fileQcJob: { findUnique: mocks.job } },
	});
}
function result(number = 15, model = "installed") {
	return Response.json({
		model,
		choices: [
			{
				finish_reason: "stop",
				message: {
					content: JSON.stringify({
						translations: [{ number, translation: "まだです。" }],
					}),
				},
			},
		],
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	context("OPERATOR");
	mocks.flag.mockReturnValue(null);
	mocks.job.mockReturnValue({ status: "FINISHED", mode: "FULL" });
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "http://127.0.0.1:11445/v1");
	vi.stubEnv("BITOVP_AISA_TRANSLATION_MODEL", "installed");
	vi.stubGlobal("fetch", mocks.transport);
	vi.spyOn(waiting, "postWaitingTranslation").mockImplementation(
		mocks.transport,
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});
const waitType = "application/vnd.bitovp.qc-translation+json";

function waitForBatch(signal?: AbortSignal) {
	return POST(
		new Request("https://example.org", {
			method: "POST",
			signal,
			headers: { accept: waitType },
			body: JSON.stringify(input),
		}),
		{ params: Promise.resolve({ id }) },
	);
}
function delayed(ms: number, make: () => Response = result) {
	let signal: AbortSignal | undefined;
	mocks.transport.mockImplementationOnce((_url, options) => {
		signal = options.signal;
		return new Promise<Response>((resolve, reject) => {
			const timer = setTimeout(() => resolve(make()), ms);
			signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					reject(new Error("canceled"));
				},
				{ once: true },
			);
		});
	});
	return () => signal;
}
it("waits through a 210-second model cold start with whitespace only until all translations are verified", async () => {
	vi.useFakeTimers();
	const outbound = delayed(210479);
	const pending = waitForBatch();
	await vi.advanceTimersByTimeAsync(1);
	// Headers must precede the model. An ordinary POST would still be blocked.
	const res = await Promise.race([pending, Promise.resolve(undefined)]);
	expect(res?.headers.get("content-type")).toContain(waitType);
	if (!res?.body) throw Error("missing translation stream");
	expect(res.headers.get("cache-control")).toContain("no-store");
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let body = "";
	for (let i = 0; i < 15; i++) {
		if (i) await vi.advanceTimersByTimeAsync(15000);
		const next = await reader.read();
		expect(next.done).toBe(false);
		body += decoder.decode(next.value);
		expect(body.trim()).toBe("");
	}
	expect(outbound()?.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(478);
	expect(outbound()?.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	body += decoder.decode((await reader.read()).value);
	expect((await reader.read()).done).toBe(true);
	expect(JSON.parse(body)).toEqual({
		status: "COMPLETE",
		model: "installed",
		translations: [{ number: 15, translation: "まだです。" }],
	});
	expect(mocks.transport).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});
it("emits only a complete verified batch before the deadline for arbitrary model delays", async () => {
	vi.useFakeTimers();
	await fc.assert(
		fc.asyncProperty(
			fc.oneof(
				fc.integer({ min: 1, max: 780000 }),
				fc.constantFrom(1, 14999, 15000, 89999, 90000, 659999, 660000, 660001),
			),
			fc.boolean(),
			async (ms, valid) => {
				const outbound = delayed(ms, () => result(valid ? 15 : 16));
				const res = await waitForBatch();
				await vi.advanceTimersByTimeAsync(Math.min(ms, 660000));
				expect(await res.json()).toEqual(
					valid && ms < 660000
						? {
								status: "COMPLETE",
								model: "installed",
								translations: [{ number: 15, translation: "まだです。" }],
							}
						: { status: "UNAVAILABLE" },
				);
				expect(outbound()?.aborted).toBe(!valid || ms >= 660000);
				expect(vi.getTimerCount()).toBe(0);
			},
		),
		{ numRuns: 32, seed: 7913 },
	);
});
it("ends the wait at 660 seconds and aborts inference without returning a partial batch", async () => {
	vi.useFakeTimers();
	const outbound = delayed(900000);
	const res = waitForBatch();
	await vi.advanceTimersByTimeAsync(659999);
	expect(outbound()?.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	expect(outbound()?.aborted).toBe(true);
	expect(await (await res).json()).toEqual({ status: "UNAVAILABLE" });
	expect(vi.getTimerCount()).toBe(0);
});
it.each([
	"disconnect",
	"cancel",
])("stops work on %s without retaining heartbeat timers", async (kind) => {
	vi.useFakeTimers();
	const req = new AbortController();
	const outbound = delayed(400000);
	const res = await waitForBatch(req.signal);
	if (kind === "cancel") await res.body?.cancel();
	else {
		req.abort();
		expect(await res.json()).toEqual({ status: "UNAVAILABLE" });
	}
	expect(outbound()?.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});
it("checks permission before writing and withholds mismatched model output in wait mode", async () => {
	context("VIEWER");
	expect((await waitForBatch()).status).toBe(403);
	expect(mocks.transport).not.toHaveBeenCalled();
	context("OPERATOR");
	mocks.transport.mockResolvedValueOnce(result(17));
	const res = await waitForBatch();
	expect(await res.json()).toEqual({ status: "UNAVAILABLE" });
});

it("uses a one-shot loopback request in wait mode and rejects redirects, truncation and oversized replies", async () => {
	vi.restoreAllMocks();
	const seen: string[] = [];
	const reply = await result().text();
	const server = createServer((req, res) => {
		seen.push(
			`${req.method} ${req.url} ${req.headers["x-bitovp-organization-id"]}`,
		);
		req.resume();
		switch (seen.length) {
			case 1:
				res.writeHead(200, { "content-type": "application/json" });
				res.write(reply.slice(0, 16));
				res.end(reply.slice(16));
				return;
			case 2:
				res.writeHead(307, { Location: "/unexpected" });
				res.end();
				return;
			case 3:
				res.writeHead(200, { "content-length": "131073" });
				res.end(reply);
				return;
			case 4:
				res.writeHead(200);
				res.write(" ".repeat(131072));
				res.end(reply);
				return;
			case 5:
				res.writeHead(200, {
					"content-length": String(Buffer.byteLength(reply) + 50),
				});
				res.end(reply);
				return;
			default:
				res.writeHead(400);
				res.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const port = (server.address() as AddressInfo).port;
		vi.stubEnv(
			"BITOVP_AISA_TRANSLATION_BASE_URL",
			`http://127.0.0.1:${port}/v1`,
		);
		expect(await (await waitForBatch()).json()).toEqual({
			status: "COMPLETE",
			model: "installed",
			translations: [{ number: 15, translation: "まだです。" }],
		});
		for (let i = 0; i < 4; i++)
			expect(await (await waitForBatch()).json()).toEqual({
				status: "UNAVAILABLE",
			});
		expect(seen).toEqual(Array(5).fill(`POST /v1/chat/completions ${org}`));
		expect(mocks.transport).not.toHaveBeenCalled();
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it("uses only a full report owned by the current organization; verifies an exact ordered response with no cache", async () => {
	mocks.transport.mockResolvedValueOnce(result());
	const r = await run();
	expect(r.status).toBe(200);
	expect(mocks.job).toHaveBeenCalledWith(
		expect.objectContaining({ where: { id, organizationId: org } }),
	);
	expect(mocks.transport).toHaveBeenCalledWith(
		"http://127.0.0.1:11445/v1/chat/completions",
		expect.objectContaining({ redirect: "error", cache: "no-store" }),
	);
	expect(r.headers.get("cache-control")).toContain("no-store");
	expect(await r.json()).toEqual({
		model: "installed",
		translations: [{ number: 15, translation: "まだです。" }],
	});
});
it("blocks viewers, impersonation, disabled QC and missing reports before inference", async () => {
	context("VIEWER");
	expect((await run()).status).toBe(403);
	context("ADMIN", true);
	expect((await run()).status).toBe(403);
	context("OPERATOR");
	mocks.flag.mockReturnValueOnce(new Response(null, { status: 404 }));
	expect((await run()).status).toBe(404);
	mocks.job.mockReturnValueOnce(null);
	expect((await run()).status).toBe(404);
	expect(mocks.transport).not.toHaveBeenCalled();
});
it("bounds input, denies overrides and rejects remote and absent configuration", async () => {
	expect((await run("x".repeat(16384))).status).toBe(413);
	expect((await run({ ...input, model: "override" })).status).toBe(400);
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "https://example.org/v1");
	expect((await run()).status).toBe(503);
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "");
	expect((await run()).status).toBe(503);
	expect(mocks.transport).not.toHaveBeenCalled();
});
it("rejects mismatched identity, surplus response bytes and numbering without returning speech", async () => {
	for (const mock of [
		result(14),
		result(15, "other"),
		new Response("x".repeat(131073)),
	]) {
		mocks.transport.mockResolvedValueOnce(mock);
		const r = await run();
		expect(r.status).toBe(503);
		expect(await r.text()).not.toMatch(/Not yet|まだです/);
	}
});
