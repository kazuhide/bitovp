import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";

import { createInstalledVodProvider } from "./installed-vod-provider.mjs";

test("the installed VOD fixture retains a single start across response loss and late media", {
	timeout: 5000,
}, async (t) => {
	const bytes = Buffer.from("#EXTM3U\n");
	const object = "/vod/recovery/stream.m3u8";
	const fixture = createInstalledVodProvider(new Map([["stream.m3u8", bytes]]));
	const server = createServer((request, response) => {
		if (request.url === object) fixture.serveMedia(request, response);
		else void fixture.handle(request, response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `http://127.0.0.1:${server.address().port}`;
	const api = (path, init) =>
		fetch(origin + path, {
			...init,
			signal: init?.signal
				? AbortSignal.any([t.signal, init.signal])
				: t.signal,
		});
	const post = { method: "POST", body: "{}" };
	try {
		const { data } = await (await api("/v1/encoding/encodings", post)).json();
		const path = `/v1/encoding/encodings/${data.result.id}`;
		assert.equal(
			(
				await api(`${path}/muxings/ts`, {
					method: "POST",
					body: JSON.stringify({
						outputs: [{ outputPath: "recovery" }],
					}),
				})
			).status,
			200,
		);
		const disconnected = new AbortController();
		const awaitingStart = api(`${path}/start`, {
			...post,
			signal: disconnected.signal,
		});
		const lost = assert.rejects(awaitingStart, { name: "AbortError" });
		await once(fixture.events, "start", { signal: t.signal });
		assert.equal(fixture.control("state").status, "RUNNING");
		disconnected.abort();
		await lost;
		const readback = await (await api(`${path}/status`)).json();
		assert.equal(readback.data.result.status, "RUNNING");
		assert.equal((await api(object)).status, 404);
		fixture.control("finish");
		assert.throws(() => fixture.control("publish"), /Finish the VOD manifest/);
		const manifest = await (
			await api("/v1/encoding/manifests/hls", {
				method: "POST",
				body: JSON.stringify({
					manifestName: "stream.m3u8",
					outputs: [{ outputPath: "recovery" }],
				}),
			})
		).json();
		const manifestPath = `/v1/encoding/manifests/hls/${manifest.data.result.id}`;
		const listed = await (await api("/v1/encoding/manifests/hls")).json();
		assert.deepEqual(
			listed.data.result.items.map(({ id }) => id),
			[manifest.data.result.id],
		);
		assert.equal(
			(
				await api(`${manifestPath}/streams`, {
					method: "POST",
					body: JSON.stringify({ uri: "media.m3u8" }),
				})
			).status,
			200,
		);
		assert.equal((await api(`${manifestPath}/start`, post)).status, 200);
		assert.equal((await api(object)).status, 404);
		assert.equal(fixture.control("state").mediaReads, 2);
		fixture.control("publish");
		const media = await api(object);
		assert.equal(media.status, 200);
		assert.deepEqual(Buffer.from(await media.arrayBuffer()), bytes);
		assert.equal(
			(await (await api(`${path}/status`)).json()).data.result.status,
			"FINISHED",
		);
		assert.equal(fixture.control("state").starts, 1);
		assert.equal((await api(`${path}/start`, post)).status, 409);
		assert.equal(fixture.control("state").starts, 2);
	} finally {
		server.closeAllConnections();
		await new Promise((close) => server.close(close));
	}
});
