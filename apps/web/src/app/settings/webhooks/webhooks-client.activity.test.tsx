import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { observeActivity } from "@/lib/activity-query";
import { renderWithQuery } from "@/test/render";
import { WebhooksClient } from "./webhooks-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (url: string) => apiFetch(url) }));

const events = "/api/webhook-events";
const delivery = `${events}?view=delivery`;
const older = `${events}?cursor=latest`;
const ready = "event: ready\ndata: {}\n\n";
const hint = 'event: change\ndata: {"area":"webhooks"}\n\n';
const now = "2026-12-18T00:00:00Z";
const row = {
	id: "latest",
	eventType: "ENCODING_FINISHED",
	signatureValid: true,
	receivedAt: now,
	processedAt: null,
};

function mount() {
	vi.useFakeTimers();
	const streams: {
		signal: AbortSignal;
		send(data: string): void;
	}[] = [];
	vi.stubGlobal("fetch", async (url: string, { signal }: RequestInit) => {
		if (url !== "/api/activity" || !signal) throw new Error("unexpected fetch");
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				signal.addEventListener("abort", () => controller.error(signal.reason));
				streams.push({
					signal,
					send: (data) => controller.enqueue(new TextEncoder().encode(data)),
				});
			},
		});
		return new Response(stream, {
			headers: { "Content-Type": "text/event-stream" },
		});
	});
	let receipt = false;
	let processedAt: string | null = null;
	apiFetch.mockImplementation(async (path: string) => {
		if (path === "/api/auth/session")
			return {
				mode: "users",
				configured: true,
				authenticated: true,
				role: "ADMIN",
			};
		if (path === "/api/bitmovin-accounts") return [];
		if (path === "/api/audit-logs") return { items: [] };
		if (path === delivery)
			return {
				asOf: now,
				recent: [],
				registrations: [],
				verified: Number(receipt),
				processed: Number(!!processedAt),
				counters: null,
				processing: null,
				delivery: null,
			};
		if (path === events)
			return receipt
				? { items: [{ ...row, processedAt }], nextCursor: "latest" }
				: { items: [] };
		if (path === older)
			return {
				items: [{ ...row, id: "previous", eventType: "ENCODING_ERROR" }],
			};
		if (path === `${events}/latest`) return { ...row, raw: {} };
		return { rows: [] };
	});
	const { client, unmount } = renderWithQuery(
		<WebhooksClient
			ingress={null}
			receiverEndpoint={null}
			secretSource="generated"
		/>,
	);
	const stop = observeActivity(client);
	return {
		streams,
		receive: () => {
			receipt = true;
		},
		acknowledge: () => {
			processedAt = "2026-12-18T00:00:01Z";
		},
		close: () => {
			stop();
			unmount();
			client.clear();
		},
	};
}

async function advance(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

afterEach(() => {
	focusManager.setFocused(undefined);
	onlineManager.setOnline(true);
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.clearAllMocks();
});

it("batches receipts and acknowledgements into authorized delivery and history reads only", async () => {
	const app = mount();
	try {
		await advance(20);
		expect(apiFetch).toHaveBeenCalledWith("/api/audit-logs");
		expect(app.streams).toHaveLength(1);
		const connection = app.streams[0];
		connection?.send(ready);
		await advance(500);
		apiFetch.mockClear();
		app.receive();
		connection?.send(hint.repeat(20));
		await advance(200);
		expect(apiFetch).not.toHaveBeenCalled();
		await advance(200);
		expect(screen.getByText("ENCODING_FINISHED")).toBeVisible();
		expect(apiFetch.mock.calls.flat().sort()).toEqual([events, delivery]);
		expect(screen.getByText("pending")).toBeVisible();
		fireEvent.click(screen.getByRole("button", { name: "View" }));
		await advance(20);
		expect(apiFetch).toHaveBeenCalledWith(`${events}/latest`);
		apiFetch.mockClear();
		app.acknowledge();
		connection?.send(hint);
		await advance(400);
		expect(apiFetch.mock.calls.flat().sort()).toEqual([events, delivery]);
		expect(screen.queryByText("pending")).toBeNull();
		expect(
			screen.getByText("Processed", { selector: "dt" }).nextElementSibling,
		).toHaveTextContent("1");
	} finally {
		app.close();
	}
});

it("keeps a paged history on its fallback cadence and stops all updates while hidden", async () => {
	const app = mount();
	try {
		await advance(20);
		app.receive();
		app.streams[0]?.send(ready);
		await advance(400);
		fireEvent.click(screen.getByRole("button", { name: "Load more" }));
		await advance(20);
		expect(screen.getByText("ENCODING_ERROR")).toBeVisible();
		apiFetch.mockClear();
		app.streams[0]?.send(hint.repeat(5));
		await advance(400);
		expect(apiFetch.mock.calls).toEqual([[delivery]]);
		apiFetch.mockClear();
		await advance(15_000);
		for (const path of [events, older, delivery])
			expect(apiFetch).toHaveBeenCalledWith(path);
		apiFetch.mockClear();
		app.streams[0]?.send(hint);
		focusManager.setFocused(false);
		await advance(20_000);
		expect(app.streams[0]?.signal.aborted).toBe(true);
		expect(apiFetch).not.toHaveBeenCalled();
		focusManager.setFocused(true);
		await advance(20);
		expect(app.streams).toHaveLength(2);
		for (const path of [events, older, delivery])
			expect(apiFetch).toHaveBeenCalledWith(path);
	} finally {
		app.close();
	}
});

it("waits for connectivity before reading an offline receipt and recovers on reconnect", async () => {
	const app = mount();
	try {
		await advance(20);
		app.streams[0]?.send(ready);
		await advance(400);
		apiFetch.mockClear();
		onlineManager.setOnline(false);
		app.receive();
		app.streams[0]?.send(hint);
		await advance(400);
		expect(apiFetch).not.toHaveBeenCalled();
		expect(screen.getByText("Delivery data unavailable")).toBeVisible();
		onlineManager.setOnline(true);
		await advance(400);
		expect(screen.getByText("ENCODING_FINISHED")).toBeVisible();
		expect(screen.queryByText("Delivery data unavailable")).toBeNull();
	} finally {
		app.close();
	}
});
