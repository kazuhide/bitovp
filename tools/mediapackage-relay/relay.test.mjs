import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createRelay } from "./relay.mjs";

const token = "local-test-token-with-more-than-32-characters";
const upstream =
	"https://example-1.ingest.shard.mediapackagev2.ap-northeast-1.amazonaws.com/in/v1/test_group/1/test-channel/";
const video = `/ingest/${token}/Streams(video-750K)`;
const audio = `/ingest/${token}/Streams(audio-96K)`;

async function listen(t, server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(
		() =>
			new Promise((resolve) => {
				server.close(resolve);
				server.closeAllConnections();
			}),
	);
	return server.address().port;
}

async function fixture(t, receive, options = {}) {
	const origin = http.createServer(receive);
	const originPort = await listen(t, origin);
	const targets = [];
	const logs = [];
	const relay = createRelay({
		upstream,
		token,
		log: (record) => logs.push(record),
		...options,
		requestUpstream(target, settings) {
			targets.push(target.href);
			// Only this test transport connects to loopback. Production uses HTTPS.
			return http.request({
				...settings,
				host: "127.0.0.1",
				port: originPort,
				path: target.pathname,
			});
		},
	});
	const port = await listen(t, relay);
	function open(path, requestOptions = {}) {
		const client = http.request({
			host: "127.0.0.1",
			port,
			method: "POST",
			path,
			...requestOptions,
		});
		const response = once(client, "response").then(async ([reply]) => {
			const chunks = [];
			for await (const chunk of reply) {
				chunks.push(chunk);
			}
			return {
				status: reply.statusCode,
				headers: reply.headers,
				body: Buffer.concat(chunks),
			};
		});
		return { client, response };
	}
	async function send(path, bytes, options) {
		const { client, response } = open(path, options);
		client.end(bytes);
		return await response;
	}
	return { open, send, logs, targets };
}

test("streams a chunked POST before EOF and waits for MediaPackage's complete acceptance", {
	timeout: 5000,
}, async (t) => {
	const first = Promise.withResolvers();
	const body = Promise.withResolvers();
	const accept = Promise.withResolvers();
	const relay = await fixture(t, async (req, res) => {
		const chunks = [];
		for await (const chunk of req) {
			chunks.push(chunk);
			first.resolve({
				method: req.method,
				path: req.url,
				headers: req.headers,
			});
		}
		body.resolve(Buffer.concat(chunks));
		const reply = Buffer.from("OK");
		res.writeHead(201, { "content-length": reply.length });
		res.flushHeaders();
		await accept.promise;
		res.end(reply);
	});
	const { client, response } = relay.open(video, {
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: "discard",
			cookie: "discard",
			"x-forwarded-host": "other.example",
			"x-amz-date": "discard",
		},
	});
	const start = Buffer.from([0, 255, 0, 8, 102, 116, 121, 112]);
	const end = Buffer.from([0x10, 0x0d, 0x0a, 0xff]);
	client.write(start);
	const seen = await first.promise;
	assert.equal(seen.method, "PUT");
	assert.equal(
		seen.path,
		"/in/v1/test_group/1/test-channel/Streams(video-750K.cmfv)",
	);
	assert.equal(seen.headers["content-type"], "video/mp4");
	assert.equal(seen.headers["transfer-encoding"], "chunked");
	for (const header of [
		"content-length",
		"authorization",
		"cookie",
		"x-forwarded-host",
		"x-amz-date",
	]) {
		assert.equal(seen.headers[header], undefined);
	}
	client.end(end);
	const expected = Buffer.concat([start, end]);
	assert.deepEqual(await body.promise, expected);
	let answered = false;
	response.then(() => {
		answered = true;
	});
	await setImmediate();
	assert.equal(answered, false);
	accept.resolve();
	assert.equal((await response).status, 200);
	assert.deepEqual(relay.targets, [`${upstream}Streams(video-750K.cmfv)`]);
	assert.equal(relay.logs[0].track, "video-750K");
	assert.equal(relay.logs[0].bytes, expected.length);
	assert.equal(relay.logs[0].upstreamStatus, 201);
	assert.equal(relay.logs[0].status, 200);
	assert.ok(relay.logs[0].durationMs >= 0);
	assert.doesNotMatch(
		JSON.stringify(relay.logs),
		/local-test-token|amazonaws|discard/,
	);
});

test("forwards fixed-length init and media to the same typed audio track and preserves language", async (t) => {
	const seen = [];
	const relay = await fixture(t, async (req, res) => {
		const bytes = [];
		for await (const chunk of req) {
			bytes.push(chunk);
		}
		seen.push([
			req.url,
			req.headers["content-type"],
			req.headers["content-length"],
			req.headers["transfer-encoding"],
			Buffer.concat(bytes),
		]);
		res.writeHead(204).end();
	});
	const init = Buffer.from([0, 0, 0, 8, 102, 116, 121, 112]);
	const media = Buffer.from([0, 0, 0, 8, 109, 111, 111, 102]);
	for (const [path, bytes] of [
		[audio, init],
		[audio, media],
		[audio.replace("96K)", "96K-en-US)"), media],
	]) {
		const reply = await relay.send(path, bytes, {
			headers: { "content-length": bytes.length },
		});
		assert.equal(reply.status, 200);
	}
	const prefix = "/in/v1/test_group/1/test-channel/Streams(";
	assert.deepEqual(seen, [
		[`${prefix}audio-96K.cmfa)`, "audio/mp4", "8", undefined, init],
		[`${prefix}audio-96K.cmfa)`, "audio/mp4", "8", undefined, media],
		[`${prefix}audio-96K-en-US.cmfa)`, "audio/mp4", "8", undefined, media],
	]);
});

test("rejects untrusted destinations, invalid credentials, unsupported paths and methods", async (t) => {
	for (const invalid of [
		"http://127.0.0.1/",
		upstream.replace("https:", "http:"),
		upstream.replace("amazonaws.com", "amazonaws.com.other.example"),
		upstream.replace("example-1", "user:password@example-1"),
		`${upstream}?token=abc`,
		`${upstream}arbitrary`,
		upstream.replace("/in/v1/", "/out/v1/"),
	]) {
		assert.throws(
			() => createRelay({ token, upstream: invalid }),
			/BITOVP_RELAY_UPSTREAM/,
		);
	}
	for (const invalid of ["short", `${token}/item`]) {
		assert.throws(
			() => createRelay({ token: invalid, upstream }),
			/BITOVP_RELAY_TOKEN/,
		);
	}
	const relay = await fixture(t, (_req, res) => res.end());
	for (const path of [
		"/",
		video.replace(token, "x".repeat(token.length)),
		video.replace("video-750K", "../bad"),
		video.replace("video-750K", "audio-96K%2Fother"),
		video.replace("video-750K", "text-8K"),
		`${video}?url=https://elsewhere.invalid`,
		`http://external.example${video}`,
	]) {
		assert.equal((await relay.send(path)).status, 404);
	}
	assert.equal((await relay.send(video, null, { method: "PUT" })).status, 405);
	assert.deepEqual(relay.targets, []);
	assert.doesNotMatch(
		JSON.stringify(relay.logs),
		/local-test-token|external.example|elsewhere.invalid/,
	);
});

test("returns upstream failures and keeps redirect locations and AWS response bodies private", async (t) => {
	const codes = [403, 429, 503, 307];
	const relay = await fixture(t, (req, res) => {
		req.resume();
		res
			.writeHead(codes.shift(), { location: "http://elsewhere.invalid/secret" })
			.end("upstream diagnostic with sensitive content");
	});
	for (const status of [403, 429, 503, 502]) {
		const reply = await relay.send(audio, "data");
		assert.equal(reply.status, status);
		assert.equal(reply.headers.location, undefined);
		assert.equal(reply.body.length, 0);
	}
	assert.equal(relay.targets.length, 4);
	assert.deepEqual(
		relay.logs.map((log) => log.upstreamStatus),
		[403, 429, 503, 307],
	);
});

test("returns 502 on a broken upstream or an incomplete 2xx response", async (t) => {
	let first = true;
	const relay = await fixture(t, (req, res) => {
		req.resume();
		if (first) {
			first = false;
			req.socket.destroy();
			return;
		}
		res.writeHead(200, { "content-length": 10 });
		res.write("a", () => res.destroy());
	});
	assert.equal((await relay.send(audio, "init")).status, 502);
	assert.equal((await relay.send(audio, "init")).status, 502);
});

test("does not acknowledge an upstream 2xx sent before the encoder finishes uploading", async (t) => {
	const relay = await fixture(t, (req, res) => {
		req.once("data", () => res.writeHead(200).end());
	});
	const { client, response } = relay.open(video);
	client.write("partial");
	assert.equal((await response).status, 502);
	client.destroy();
});

test("applies a transfer deadline and cancels the upstream connection when the encoder disconnects", {
	timeout: 5000,
}, async (t) => {
	const relay = await fixture(
		t,
		(req) => {
			req.resume();
		},
		{ timeoutMs: 150 },
	);
	assert.equal((await relay.send(audio, "init")).status, 504);
	const started = Promise.withResolvers();
	const cancelled = Promise.withResolvers();
	const live = await fixture(t, (req) => {
		req.socket.once("close", () => cancelled.resolve());
		req.once("data", () => started.resolve());
	});
	const { client, response } = live.open(video);
	const error = assert.rejects(response, /socket hang up|ECONNRESET/);
	client.write("partial");
	await started.promise;
	client.destroy();
	await Promise.all([cancelled.promise, error]);
	assert.equal(live.logs[0].status, 499);
});
