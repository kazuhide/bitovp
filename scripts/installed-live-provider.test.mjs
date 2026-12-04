import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createInstalledLiveProvider } from "./installed-live-provider.mjs";

test("fixture exposes output only after the bound Live run receives input and reads back terminal status", async () => {
	const live = createInstalledLiveProvider();
	const server = createServer((request, response) => {
		const handler = request.url.startsWith("/v1/")
			? live.handle
			: live.serveMedia;
		void handler(request, response).catch(() => response.writeHead(500).end());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${server.address().port}`;
	const api = async (path, body) => {
		const response = await fetch(
			`${base}/v1/encoding${path}`,
			body === undefined
				? {}
				: {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					},
		);
		return {
			status: response.status,
			result: (await response.json()).data?.result,
		};
	};
	try {
		const { result: encoding } = await api("/encodings", { name: "Fixture" });
		const resource = `/encodings/${encoding.id}`;
		const { result: output } = await api("/outputs/generic-s3", {
			bucketName: "installed-live-output",
		});
		const { result: manifest } = await api("/manifests/hls", {
			manifestName: "stream.m3u8",
			outputs: [{ outputId: output.id, outputPath: "installed-live/run-1" }],
		});
		const start = {
			streamKey: "fixtureKey",
			hlsManifests: [{ manifestId: manifest.id }],
		};
		assert.equal((await api(`${resource}/live/start`, start)).status, 200);
		assert.equal((await api(`${resource}/status`)).result.status, "RUNNING");
		assert.equal(
			(await api(`${resource}/live/heartbeat`)).result.ingest.status,
			"WAITING_FOR_FIRST_CONNECT",
		);
		assert.equal(
			(await fetch(`${base}/live/installed-live/run-1/stream.m3u8`)).status,
			404,
		);
		assert.equal((await api("/encodings/unowned/live/stop", {})).status, 404);
		assert.equal((await api(`${resource}/live/stop`, {})).status, 200);
		assert.equal((await api(`${resource}/status`)).result.status, "FINISHED");
		assert.equal((await api(`${resource}/live/start`, start)).status, 409);
		const state = await live.control("state");
		assert.equal(state.starts, 1);
		assert.equal(state.stops, 1);
		assert.equal(state.outputReady, false);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await live.close();
	}
});
