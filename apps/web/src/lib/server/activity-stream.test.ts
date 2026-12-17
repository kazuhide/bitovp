import type { ActivityHint } from "@bitovp/db/notifications";
import { describe, expect, it, vi } from "vitest";
import { createActivityHub, createActivityResponse } from "./activity-stream";

const org = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";

describe("organization activity stream", () => {
	it("shares one connection, routes only its organization's hint, and resyncs after reconnect", async () => {
		const close = vi.fn(async () => {});
		let callbacks:
			| Parameters<Parameters<typeof createActivityHub>[0]>[0]
			| undefined;
		const connect = vi.fn((input: NonNullable<typeof callbacks>) => {
			callbacks = input;
			return close;
		});
		const hub = createActivityHub(connect);
		const a = vi.fn();
		const b = vi.fn();
		const stopA = hub.subscribe(org, a);
		const stopB = hub.subscribe(other, b);
		expect(connect).toHaveBeenCalledTimes(1);
		expect(a).not.toHaveBeenCalled();

		callbacks?.ready();
		expect(a).toHaveBeenLastCalledWith("ready");
		expect(b).toHaveBeenLastCalledWith("ready");
		callbacks?.message(
			JSON.stringify({ organizationId: org, area: "qc", raw: "private" }),
		);
		expect(a).toHaveBeenLastCalledWith("change", { area: "qc" });
		expect(b).toHaveBeenLastCalledWith("ready");
		callbacks?.message(
			JSON.stringify({
				organizationId: other,
				area: "webhooks",
				eventId: org,
				raw: "private",
			}),
		);
		expect(a).toHaveBeenLastCalledWith("change", { area: "qc" });
		expect(b).toHaveBeenLastCalledWith("change", { area: "webhooks" });
		callbacks?.unavailable();
		callbacks?.message(JSON.stringify({ organizationId: org, area: "qc" }));
		expect(a).toHaveBeenLastCalledWith("unavailable");
		callbacks?.ready();
		expect(a).toHaveBeenLastCalledWith("ready");
		callbacks?.message("reauthorize");
		expect(a).toHaveBeenLastCalledWith("reauthorize");
		expect(b).toHaveBeenLastCalledWith("reauthorize");
		stopA();
		expect(close).not.toHaveBeenCalled();
		stopB();
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("uses SSE framing and detaches the subscriber when authorization changes", async () => {
		let send:
			| ((
					type: "ready" | "change" | "reauthorize",
					hint?: ActivityHint,
			  ) => void)
			| undefined;
		const unsubscribe = vi.fn();
		const controller = new AbortController();
		const response = createActivityResponse({
			signal: controller.signal,
			subscribe: (callback) => {
				send = callback;
				return unsubscribe;
			},
		});
		expect(response.headers.get("Content-Type")).toContain("text/event-stream");
		expect(response.headers.get("Cache-Control")).toContain("no-store");
		const reader = response.body?.getReader();
		const decoder = new TextDecoder();
		expect(decoder.decode((await reader?.read())?.value)).toBe(
			": connected\n\n",
		);
		send?.("ready");
		expect(decoder.decode((await reader?.read())?.value)).toBe(
			"event: ready\ndata: {}\n\n",
		);
		send?.("change", { area: "vod" });
		expect(decoder.decode((await reader?.read())?.value)).toBe(
			'event: change\ndata: {"area":"vod"}\n\n',
		);
		send?.("reauthorize");
		expect((await reader?.read())?.done).toBe(true);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("withholds activity when reauthorization after a database interruption is denied", async () => {
		let send:
			| ((
					type: "ready" | "unavailable" | "change",
					hint?: ActivityHint,
			  ) => void)
			| undefined;
		const authorize = vi
			.fn()
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const response = createActivityResponse({
			signal: new AbortController().signal,
			authorize,
			subscribe(callback) {
				send = callback;
				return () => {};
			},
		});
		const reader = response.body?.getReader();
		const decoder = new TextDecoder();
		await reader?.read();
		send?.("ready");
		expect(decoder.decode((await reader?.read())?.value)).toContain(
			"event: ready",
		);
		send?.("unavailable");
		expect(decoder.decode((await reader?.read())?.value)).toContain(
			"event: unavailable",
		);
		send?.("ready");
		send?.("change", { area: "library" });
		expect((await reader?.read())?.done).toBe(true);
		expect(authorize).toHaveBeenCalledTimes(2);
	});

	it("detaches on a client abort", async () => {
		const unsubscribe = vi.fn();
		const controller = new AbortController();
		const response = createActivityResponse({
			signal: controller.signal,
			subscribe: () => unsubscribe,
		});
		controller.abort();
		expect(unsubscribe).toHaveBeenCalledTimes(1);
		expect(await response.text()).toBe(": connected\n\n");
	});
});
