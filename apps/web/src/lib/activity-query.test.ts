import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityQuery, observeActivity } from "./activity-query";

function connect() {
	const connections: {
		signal: AbortSignal;
		send: (data: string) => void;
		end: () => void;
	}[] = [];
	const request = vi.fn(async (_url: unknown, init: RequestInit) => {
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const signal = init.signal;
				if (!signal) throw new Error("missing signal");
				signal.addEventListener(
					"abort",
					() => controller.error(signal.reason),
					{ once: true },
				);
				connections.push({
					signal,
					send: (data) => controller.enqueue(encoder.encode(data)),
					end: () => controller.close(),
				});
			},
		});
		return new Response(stream, {
			headers: { "Content-Type": "text/event-stream; charset=utf-8" },
		});
	});
	vi.stubGlobal("fetch", request);
	return { connections, request };
}

const ready = "event: ready\ndata: {}\n\n";
function change(data: object) {
	return `event: change\ndata: ${JSON.stringify(data)}\n\n`;
}

function createQueries() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: Infinity } },
	});
	const subscribe = <T>(
		key: string,
		options: ReturnType<typeof activityQuery>,
		queryFn: () => Promise<T>,
	) =>
		new QueryObserver(client, {
			queryKey: [key],
			queryFn,
			...options,
		}).subscribe(() => {});
	return { client, subscribe };
}

async function drain() {
	await vi.advanceTimersByTimeAsync(0);
}

describe("browser activity updates", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("shares one stream and refreshes only the change's area, channel, run and kind", async () => {
		const { request, connections } = connect();
		const { client, subscribe } = createQueries();
		const stop = observeActivity(client);
		const first = vi.fn(async () => "first");
		const other = vi.fn(async () => "other");
		const oldRun = vi.fn(async () => "old");
		const schedule = vi.fn(async () => "schedule");
		const library = vi.fn(async () => "library");
		try {
			await drain();
			expect(request).not.toHaveBeenCalled();
			subscribe(
				"first",
				activityQuery("live", {
					channelId: "one",
					runId: "current",
					kinds: ["heartbeat"],
				}),
				first,
			);
			subscribe("other", activityQuery("live", { channelId: "two" }), other);
			subscribe(
				"old",
				activityQuery("live", { channelId: "one", runId: "old" }),
				oldRun,
			);
			subscribe(
				"schedule",
				activityQuery("live", { channelId: "one", kinds: ["schedule"] }),
				schedule,
			);
			subscribe("library", activityQuery("library"), library);
			await drain();
			expect(request).toHaveBeenCalledTimes(1);
			expect(request).toHaveBeenCalledWith(
				"/api/activity",
				expect.objectContaining({ credentials: "same-origin" }),
			);
			connections[0]?.send(ready);
			await vi.advanceTimersByTimeAsync(1_000);
			for (const read of [first, other, oldRun, schedule, library])
				read.mockClear();

			const sample = change({
				area: "live",
				kind: "heartbeat",
				channelId: "one",
				runId: "current",
			});
			connections[0]?.send(sample.slice(0, 8));
			connections[0]?.send(sample.slice(8) + sample + sample);
			await vi.advanceTimersByTimeAsync(6_000);
			expect(first).toHaveBeenCalledTimes(1);
			for (const read of [other, oldRun, schedule, library])
				expect(read).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(first).toHaveBeenCalledTimes(1);
		} finally {
			stop();
			client.clear();
		}
	});

	it("refreshes after an older in-flight snapshot and refreshes on each server reconnect", async () => {
		const { connections } = connect();
		const { client, subscribe } = createQueries();
		let finish: (data: string) => void = () => {};
		const read = vi
			.fn<() => Promise<string>>()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			)
			.mockResolvedValue("new");
		const stop = observeActivity(client);
		try {
			subscribe("vod", activityQuery("vod"), read);
			await drain();
			connections[0]?.send(ready);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(read).toHaveBeenCalledTimes(1);
			finish("old");
			await vi.advanceTimersByTimeAsync(1_000);
			expect(read).toHaveBeenCalledTimes(2);
			expect(client.getQueryData(["vod"])).toBe("new");

			connections[0]?.send("event: unavailable\ndata: {}\n\n");
			await vi.advanceTimersByTimeAsync(1_000);
			expect(read).toHaveBeenCalledTimes(2);
			connections[0]?.send(ready);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(read).toHaveBeenCalledTimes(3);

			connections[0]?.end();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(connections).toHaveLength(2);
			connections[1]?.send(ready);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(read).toHaveBeenCalledTimes(4);
		} finally {
			stop();
			client.clear();
		}
	});

	it("closes the stream when the only watched run reaches its final snapshot", async () => {
		const { connections, request } = connect();
		const { client, subscribe } = createQueries();
		const read = vi.fn(async () => ({ current: true }));
		const stop = observeActivity(client);
		try {
			subscribe(
				"run",
				activityQuery("live", {
					channelId: "one",
					runId: "last",
					kinds: ["channel"],
					watch: (data) =>
						(data as { current?: boolean } | undefined)?.current !== false,
				}),
				read,
			);
			await drain();
			connections[0]?.send(ready);
			await vi.advanceTimersByTimeAsync(1_000);
			read.mockResolvedValue({ current: false });
			connections[0]?.send(
				change({
					area: "live",
					kind: "channel",
					channelId: "one",
					runId: "last",
				}),
			);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(connections[0]?.signal.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(request).toHaveBeenCalledTimes(1);
			expect(read).toHaveBeenCalledTimes(3);
		} finally {
			stop();
			client.clear();
		}
	});

	it("stops retrying a permanent authorization failure", async () => {
		const request = vi.fn(async () => new Response(null, { status: 403 }));
		vi.stubGlobal("fetch", request);
		const { client, subscribe } = createQueries();
		const stop = observeActivity(client);
		try {
			subscribe("qc", activityQuery("qc"), async () => "initial");
			await vi.advanceTimersByTimeAsync(60_000);
			expect(request).toHaveBeenCalledTimes(1);
		} finally {
			stop();
			client.clear();
		}
	});
});
