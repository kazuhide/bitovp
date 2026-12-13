import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { workerHealthServer } from "./health";

it("reports the real queue and database lifecycle without exposing diagnostics", async () => {
	let stopping = false;
	let paused = false;
	let running = true;
	const redis = { status: "ready" };
	const consumer = {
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
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const status = async () => (await fetch(`${url}/health`)).status;
	try {
		expect((await fetch(url)).status).toBe(404);
		expect(await status()).toBe(503);
		qc = consumer;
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
