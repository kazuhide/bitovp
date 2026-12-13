import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { workerHealthServer } from "./health";

it("reports the real queue and database lifecycle without exposing diagnostics", async () => {
	let stopping = false;
	let paused = false;
	let running = true;
	const redis = { status: "ready", hget: vi.fn(async () => null) };
	const ownsQc = vi.fn(async () => true);
	const blocking = { status: "connecting" };
	const consumer = {
		waitUntilReady: async () => blocking,
		toKey: (type: string) => `bull:test:${type}`,
		client: Promise.resolve(redis),
		isRunning: () => running,
		isPaused: () => paused,
	};
	let qc: typeof consumer | undefined;
	const database = vi.fn(async () => 1);
	const server = workerHealthServer({
		stopping: () => stopping,
		consumers: () => [consumer, qc],
		database,
		ownsQc,
		timeoutMs: 100,
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const status = async () => (await fetch(`${url}/health`)).status;
	try {
		expect((await fetch(url)).status).toBe(404);
		expect(await status()).toBe(503);
		qc = consumer;
		expect(await status()).toBe(503);
		blocking.status = "ready";
		expect(await status()).toBe(200);
		blocking.status = "reconnecting";
		expect(await status()).toBe(503);
		blocking.status = "ready";
		expect(await status()).toBe(200);
		expect(redis.hget).toHaveBeenCalledWith("bull:test:meta", "version");
		redis.hget.mockRejectedValueOnce(new Error("unavailable"));
		expect(await status()).toBe(503);
		ownsQc.mockResolvedValueOnce(false);
		expect(await status()).toBe(503);
		let resolveLate!: (n: number) => void;
		database.mockReturnValueOnce(
			new Promise<number>((resolve) => {
				resolveLate = resolve;
			}),
		);
		expect(await status()).toBe(503);
		redis.status = "reconnecting";
		expect(await status()).toBe(503);
		resolveLate(1);
		expect(await status()).toBe(503);
		redis.status = "ready";
		expect(await status()).toBe(200);
		paused = true;
		expect(await status()).toBe(503);
		paused = false;
		running = false;
		expect(await status()).toBe(503);
		running = true;
		redis.status = "reconnecting";
		expect(await status()).toBe(503);
		redis.status = "ready";
		database.mockRejectedValueOnce(new Error("private error"));
		const failed = await fetch(`${url}/health`);
		expect(failed.status).toBe(503);
		expect(await failed.text()).toBe("");
		expect(await status()).toBe(200);
		stopping = true;
		expect(await status()).toBe(503);
	} finally {
		server.close();
	}
});
