import { afterEach, expect, it, vi } from "vitest";
import {
	createUsageStatisticsFetch,
	USAGE_READ_TIMEOUT_MS,
} from "./statistics-fetch";

const url = "https://fixture.invalid/statistics";
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it.each([
	"headers",
	"stream",
])("bounds usage %s through the response body under a single deadline", async (stage) => {
	vi.useFakeTimers();
	let signal: AbortSignal | null | undefined;
	const cancel = vi.fn();
	const transport = vi.fn(async (_url: string, init: RequestInit) => {
		signal = init.signal;
		if (stage === "headers") return new Promise<Response>(() => {});
		return new Response(
			new ReadableStream({
				start(sink) {
					sink.enqueue(new TextEncoder().encode('{"items":['));
				},
				cancel,
			}),
		);
	});
	vi.stubGlobal("fetch", transport);
	const answer = createUsageStatisticsFetch()(url);
	const rejected = expect(answer).rejects.toThrow("timed out");
	await vi.advanceTimersByTimeAsync(USAGE_READ_TIMEOUT_MS - 1);
	expect(signal?.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await rejected;
	expect(signal?.aborted).toBe(true);
	expect(cancel).toHaveBeenCalledTimes(stage === "headers" ? 0 : 1);
	expect(transport).toHaveBeenCalledTimes(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("does not wait for a throttling response body or lose its 429 status", async () => {
	const cancel = vi.fn();
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () => new Response(new ReadableStream({ cancel }), { status: 429 }),
		),
	);
	const result = await createUsageStatisticsFetch()(url);
	expect(result.status).toBe(429);
	expect(await result.text()).toBe("");
	expect(cancel).toHaveBeenCalledOnce();
});

it("returns complete page bytes and refuses oversized decoded bodies", async () => {
	const transport = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ items: [{ date: "2026-09-05" }] }))
		.mockResolvedValueOnce(new Response(new Uint8Array(8 * 1024 * 1024 + 1)));
	vi.stubGlobal("fetch", transport);
	const read = createUsageStatisticsFetch();
	expect(await (await read(url)).json()).toEqual({
		items: [{ date: "2026-09-05" }],
	});
	await expect(read(url)).rejects.toThrow("response too large");
});
