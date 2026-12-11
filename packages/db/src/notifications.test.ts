import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	listenForDatabaseNotifications,
	parseActivityNotification,
	parseInboundWebhookNotification,
} from "./notifications";

const pg = vi.hoisted(() => ({ clients: [] as EventEmitter[] }));
vi.mock("pg", () => ({
	Client: class extends EventEmitter {
		connect = vi.fn(async () => undefined);
		query = vi.fn(async () => undefined);
		end = vi.fn(async () => {
			this.emit("end");
		});
		constructor() {
			super();
			pg.clients.push(this);
		}
	},
}));

const organizationId = "00000000-0000-4000-8000-000000000001";
const eventId = "e0352f90-3f1d-43ba-a629-f99f6aa35262";
afterEach(() => {
	pg.clients.length = 0;
	vi.useRealTimers();
});

describe("PostgreSQL notifications", () => {
	it("announces readiness only after LISTEN, disconnects, then listens again", async () => {
		vi.useFakeTimers();
		const ready = vi.fn();
		const unavailable = vi.fn();
		const message = vi.fn();
		const stop = listenForDatabaseNotifications({
			databaseUrl: "postgresql://localhost/bitovp_test",
			channel: "bitovp_activity",
			ready,
			unavailable,
			message,
		});
		expect(ready).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(0);
		expect(ready).toHaveBeenCalledTimes(1);
		const first = pg.clients[0];
		if (!first) throw new Error("Missing test client");
		first.emit("notification", { channel: "other", payload: "ignored" });
		first.emit("notification", {
			channel: "bitovp_activity",
			payload: "first",
		});
		expect(message.mock.calls).toEqual([["first"]]);
		first.emit("error", new Error("connection lost"));
		first.emit("notification", {
			channel: "bitovp_activity",
			payload: "ignored",
		});
		expect(unavailable).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(ready).toHaveBeenCalledTimes(2);
		expect(pg.clients).toHaveLength(2);
		await stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(pg.clients).toHaveLength(2);
	});

	it("accepts only typed routing hints and discards extra message fields", () => {
		expect(
			parseActivityNotification(
				JSON.stringify({
					organizationId,
					area: "live",
					kind: "heartbeat",
					runId: eventId,
					raw: "ignored",
				}),
			),
		).toEqual({
			organizationId,
			area: "live",
			kind: "heartbeat",
			runId: eventId,
		});
		expect(
			parseActivityNotification(
				JSON.stringify({ organizationId, area: "unknown" }),
			),
		).toBeNull();
		expect(
			parseActivityNotification(
				JSON.stringify({ organizationId, area: "live", runId: 42 }),
			),
		).toBeNull();
		expect(
			parseInboundWebhookNotification(
				JSON.stringify({ organizationId, eventId }),
			),
		).toEqual({ organizationId, eventId });
		expect(
			parseInboundWebhookNotification(
				JSON.stringify({ organizationId: "bad", eventId }),
			),
		).toBeNull();
		expect(parseInboundWebhookNotification("{")).toBeNull();
	});
});
