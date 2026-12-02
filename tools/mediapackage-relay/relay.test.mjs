import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AudioSampleSizesTransform } from "./audio-samples.mjs";
import { MovieCreationTimeTransform } from "./epoch.mjs";
import { createRelay } from "./relay.mjs";

const token = "local-test-token-with-more-than-32-characters";
const upstream =
	"https://example-1.ingest.shard.mediapackagev2.ap-northeast-1.amazonaws.com/in/v1/test_group/1/test-channel/";
const video = `/ingest/${token}/Streams(video-750K)`;
const audio = `/ingest/${token}/Streams(audio-96K)`;

function box(type, payload = Buffer.alloc(0), extended = false) {
	const header = Buffer.alloc(extended ? 16 : 8);
	header.writeUInt32BE(extended ? 1 : header.length + payload.length);
	header.write(type, 4, 4, "ascii");
	if (extended)
		header.writeBigUInt64BE(BigInt(header.length + payload.length), 8);
	return Buffer.concat([header, payload]);
}

function initSegment(version, creation, extended = false) {
	const mvhd = Buffer.alloc(version === 1 ? 112 : 100, 0x43);
	mvhd.writeUInt32BE(version * 0x1000000);
	if (version === 1) mvhd.writeBigUInt64BE(BigInt(creation), 4);
	else mvhd.writeUInt32BE(Number(creation), 4);
	const decoy = Buffer.alloc(16);
	decoy.write("mvhd", 4);
	return Buffer.concat([
		box("ftyp", Buffer.from("iso5\x00\x00\x02\x00iso6"), extended),
		box(
			"moov",
			Buffer.concat([
				box("free", decoy),
				box("mvhd", mvhd, extended),
				box(
					"trak",
					Buffer.concat([box("tkhd", decoy), box("mdia", box("mdhd", decoy))]),
				),
			]),
			extended,
		),
	]);
}

function word(value) {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32BE(value);
	return bytes;
}

function audioFragment({
	sizes = [3, 3],
	explicit = false,
	extended = false,
	withMetadata = false,
	prefix = Buffer.alloc(0),
} = {}) {
	const sampleData = Buffer.from(
		Array.from(
			{ length: sizes.reduce((total, size) => total + size, 0) },
			(_, i) => i + 1,
		),
	);
	const tfhd = box(
		"tfhd",
		Buffer.concat([
			word(0x20038),
			word(1),
			word(1024),
			word(sizes[0]),
			word(0x02000000),
		]),
		extended,
	);
	function moof(offset) {
		const fields = [
			word((explicit ? 0x200 : 0) | (withMetadata ? 0xd00 : 0) | 1),
			word(sizes.length),
			word(offset),
		];
		for (const [i, size] of sizes.entries()) {
			if (withMetadata) fields.push(word(1024 + i));
			if (explicit) fields.push(word(size));
			if (withMetadata) fields.push(word(0x02000000 + i), word(i));
		}
		return box(
			"moof",
			Buffer.concat([
				box("mfhd", Buffer.concat([word(0), word(1)])),
				box(
					"traf",
					Buffer.concat([
						tfhd,
						box("tfdt", Buffer.alloc(8)),
						box("trun", Buffer.concat(fields), extended),
					]),
					extended,
				),
			]),
			extended,
		);
	}
	const data = box("mdat", sampleData, extended);
	return Buffer.concat([
		prefix,
		moof(moof(0).length + (extended ? 16 : 8)),
		data,
	]);
}

async function normalizeAudio(input, length, changes) {
	const stream = new AudioSampleSizesTransform(length, (delta) =>
		changes.push(delta),
	);
	const chunks = Array.from(input, (byte) => Buffer.from([byte]));
	const result = [];
	for await (const part of Readable.from(chunks).pipe(stream))
		result.push(part);
	return Buffer.concat(result);
}

test("normalizes one-byte chunks with ordinary or extended sizes and validates streamed audio length", async () => {
	for (const extended of [false, true]) {
		for (const withMetadata of [false, true]) {
			const input = audioFragment({ extended, withMetadata });
			const changes = [];
			assert.deepEqual(
				await normalizeAudio(input, input.length, changes),
				audioFragment({ extended, withMetadata, explicit: true }),
			);
			assert.deepEqual(changes, [8]);
			const unsizedRequestChanges = [];
			assert.deepEqual(
				await normalizeAudio(input, undefined, unsizedRequestChanges),
				input,
			);
			assert.deepEqual(unsizedRequestChanges, []);
			await assert.rejects(
				normalizeAudio(input.subarray(0, -1), undefined, []),
				{ statusCode: 400 },
			);
		}
	}
	const excessive = audioFragment();
	excessive.writeUInt32BE(65537, excessive.indexOf("trun") + 8);
	await assert.rejects(normalizeAudio(excessive, undefined, []), {
		statusCode: 413,
	});
	const indexed = Buffer.concat([box("sidx"), audioFragment()]);
	const changes = [];
	assert.deepEqual(
		await normalizeAudio(indexed, indexed.length, changes),
		indexed,
	);
	assert.deepEqual(changes, []);
});

test("expands a terminal zero-size mdat in a chunked request and rejects excess payload", async () => {
	const input = audioFragment();
	const output = audioFragment({ explicit: true });
	for (const bytes of [input, output])
		bytes.writeUInt32BE(0, bytes.indexOf("mdat") - 4);
	const changes = [];
	assert.deepEqual(await normalizeAudio(input, undefined, changes), output);
	assert.deepEqual(changes, [8]);
	await assert.rejects(
		normalizeAudio(Buffer.concat([input, box("free")]), undefined, []),
		{ statusCode: 400 },
	);
});

async function normalize(chunks) {
	const transform = new MovieCreationTimeTransform();
	const parts = [];
	for await (const chunk of Readable.from(chunks).pipe(transform))
		parts.push(chunk);
	return Buffer.concat(parts);
}

test("updates only zero movie creation times in 32/64-bit boxes, including split headers", async () => {
	for (const version of [0, 1]) {
		for (const extended of [false, true]) {
			for (const creation of [
				0,
				123456789,
				...(version ? [0x100000000n] : []),
			]) {
				const init = initSegment(version, creation, extended);
				const chunks = Array.from(init, (byte) => Buffer.from([byte]));
				assert.deepEqual(
					await normalize(chunks),
					initSegment(version, creation || 2082844800, extended),
				);
			}
		}
	}
	const media = Buffer.concat([
		box("styp"),
		box("moof"),
		box("mdat", initSegment(0, 0)),
	]);
	assert.deepEqual(await normalize([media]), media);
});

test("rejects invalid init bounds, unsupported headers and an oversized init", async () => {
	const init = initSegment(0, 0);
	const unknown = Buffer.from(init);
	unknown[unknown.indexOf("mvhd", unknown.indexOf("free") + 16) + 4] = 2;
	const overrun = Buffer.alloc(16);
	overrun.writeUInt32BE(1);
	overrun.write("moov", 4);
	overrun.writeBigUInt64BE(1n << 60n, 8);
	for (const malformed of [
		init.subarray(0, -1),
		box("ftyp"),
		box("moov", box("mvhd", Buffer.alloc(6))),
		box("moov", Buffer.from([0, 0, 0, 4, 109, 118, 104, 100])),
		unknown,
		overrun,
	]) {
		await assert.rejects(normalize([malformed]), { statusCode: 400 });
	}
	await assert.rejects(
		normalize([box("ftyp", Buffer.alloc(2 * 1024 * 1024))]),
		{ statusCode: 413 },
	);
});

test("skips bounded leading boxes and respects a zero-size final movie box", async () => {
	const prefix = box("free", Buffer.from("padding with mvhd"), true);
	const source = initSegment(0, 0);
	const target = initSegment(0, 2082844800);
	for (const init of [source, target]) {
		const movie = init.indexOf("moov") - 4;
		init.writeUInt32BE(0, movie);
	}
	const bytes = Buffer.concat([prefix, source]);
	assert.deepEqual(
		await normalize(Array.from(bytes, (byte) => Buffer.from([byte]))),
		Buffer.concat([prefix, target]),
	);
	const media = Buffer.concat([prefix, box("styp"), box("mdat", source)]);
	assert.deepEqual(
		await normalize([media.subarray(0, 5), media.subarray(5)]),
		media,
	);
});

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
	const start = box("moof");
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
	const init = initSegment(0, 0);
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
		[
			`${prefix}audio-96K.cmfa)`,
			"audio/mp4",
			String(init.length),
			undefined,
			initSegment(0, 2082844800),
		],
		[`${prefix}audio-96K.cmfa)`, "audio/mp4", "8", undefined, media],
		[`${prefix}audio-96K-en-US.cmfa)`, "audio/mp4", "8", undefined, media],
	]);
	assert.deepEqual(
		relay.logs.map((row) => row.movieCreationTimeAdjusted),
		[true, false, false],
	);
});

test("rejects malformed and oversized init POSTs and accepts the encoder's valid retry", async (t) => {
	const received = [];
	const relay = await fixture(t, async (req, res) => {
		const body = [];
		for await (const chunk of req) body.push(chunk);
		received.push(Buffer.concat(body));
		res.writeHead(200).end();
	});
	const init = initSegment(1, 0, true);
	assert.equal((await relay.send(video, init.subarray(0, -1))).status, 400);
	assert.equal(
		(await relay.send(video, box("ftyp", Buffer.alloc(1024 * 1024)))).status,
		413,
	);
	const { client, response } = relay.open(video);
	client.write(init.subarray(0, 3));
	client.write(init.subarray(3, 10));
	client.end(init.subarray(10));
	assert.equal((await response).status, 200);
	assert.deepEqual(received, [initSegment(1, 2082844800, true)]);
	assert.deepEqual(
		relay.logs.map((row) => row.upstreamStatus),
		[null, null, 200],
	);
});

test("expands compact audio sizes before the first PUT byte, streams mdat before EOF, and preserves retries", {
	timeout: 5000,
}, async (t) => {
	const seen = Promise.withResolvers();
	const uploads = [];
	const relay = await fixture(t, async (req, res) => {
		const chunks = [];
		for await (const part of req) {
			chunks.push(part);
			seen.resolve(req.headers);
		}
		uploads.push(Buffer.concat(chunks));
		res.writeHead(204).end();
	});
	const options = {
		extended: true,
		withMetadata: true,
		prefix: box("styp", Buffer.from("cmfscmfc")),
	};
	const input = audioFragment(options);
	const expected = audioFragment({ ...options, explicit: true });
	const { client, response } = relay.open(audio, {
		headers: { "content-length": input.length },
	});
	for (const byte of input.subarray(0, -3)) client.write(Buffer.from([byte]));
	assert.equal((await seen.promise)["content-length"], String(expected.length));
	client.end(input.subarray(-3));
	assert.equal((await response).status, 200);
	assert.equal((await relay.send(audio, input)).status, 200);
	const variable = audioFragment({ sizes: [2, 4], explicit: true });
	assert.equal((await relay.send(audio, variable)).status, 200);
	assert.equal((await relay.send(video, input)).status, 200);
	assert.deepEqual(uploads, [expected, expected, variable, input]);
	assert.deepEqual(
		relay.logs.map((row) => row.audioSampleSizesAdded),
		[2, 2, 0, 0],
	);
});

test("streams a sized mdat and subsequent boxes intact with both fixed and chunked HTTP framing", {
	timeout: 5000,
}, async (t) => {
	let started;
	const uploads = [];
	const relay = await fixture(t, (req, res) => {
		const chunks = [];
		req.on("data", (chunk) => {
			chunks.push(chunk);
			started.resolve(req.headers);
		});
		req.on("end", () => {
			uploads.push(Buffer.concat(chunks));
			res.writeHead(200).end();
		});
		req.on("error", () => {});
	});
	const fragment = audioFragment();
	for (const tail of [box("free"), audioFragment({ extended: true })]) {
		const object = Buffer.concat([fragment, tail]);
		for (const fixed of [true, false]) {
			started = Promise.withResolvers();
			const headers = fixed ? { "content-length": object.length } : {};
			const { client, response } = relay.open(audio, { headers });
			client.write(fragment.subarray(0, -1));
			const received = await started.promise;
			assert.equal(
				received["content-length"],
				fixed ? String(object.length) : undefined,
			);
			assert.equal(
				received["transfer-encoding"],
				fixed ? undefined : "chunked",
			);
			client.write(fragment.subarray(-1));
			client.end(tail);
			assert.equal((await response).status, 200);
			assert.deepEqual(uploads.at(-1), object);
			assert.equal(relay.logs.at(-1).audioSampleSizesAdded, 0);
		}
	}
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

test("forwards only configured audio switching sets, preserving their bitrate and optional language", async (t) => {
	const trackUrl = (name) => `/ingest/${token}/Streams(${name})`;
	const seen = [];
	const receive = async (req, res) => {
		const body = [];
		for await (const chunk of req) body.push(chunk);
		seen.push([req.url, req.headers["content-type"], Buffer.concat(body)]);
		res.writeHead(200).end();
	};
	const defaults = await fixture(t, receive);
	assert.equal(
		(await defaults.send(trackUrl("commentary-1-128K"))).status,
		404,
	);
	const relay = await fixture(t, receive, {
		audioSwitchingSets: "commentary-1, alt_audio, video-commentary",
	});
	for (const unknown of [
		"commentary-2-128K",
		"commentary-1",
		"commentary-1-128",
		"commentary-1-128K%2Fextra",
	]) {
		assert.equal((await relay.send(trackUrl(unknown))).status, 404);
	}
	const names = [
		"commentary-1-128K",
		"commentary-1-256K-en-US",
		"alt_audio-96K",
		"video-commentary-64K",
		"video-750K",
	];
	const data = box("mdat", Buffer.from([0, 127, 255]));
	for (const name of names) {
		assert.equal((await relay.send(trackUrl(name), data)).status, 200);
	}
	assert.deepEqual(
		seen,
		names.map((name) => {
			const video = name === "video-750K";
			return [
				`/in/v1/test_group/1/test-channel/Streams(${name}.${video ? "cmfv" : "cmfa"})`,
				video ? "video/mp4" : "audio/mp4",
				data,
			];
		}),
	);
});

test("rejects ambiguous video or invalid switching-set prefixes at startup", () => {
	for (const value of [
		"video",
		"safe,,other",
		"safe,",
		"../path",
		"item%2Fother",
		"a|.*",
		"test)",
		"https://other.example",
	]) {
		assert.throws(
			() => createRelay({ token, upstream, audioSwitchingSets: value }),
			/BITOVP_RELAY_AUDIO_SWITCHING_SETS/,
		);
	}
});

test("checks the exact audio switching set before interpreting a language suffix", async (t) => {
	const relay = await fixture(
		t,
		(req, res) => {
			req.resume();
			res.writeHead(200).end();
		},
		{ audioSwitchingSets: "commentary-1,commentary-1-96K" },
	);
	const route = (track) => `/ingest/${token}/Streams(${track})`;
	const denied = [
		"commentary-1-128K-256K",
		"commentary-1-128K-en-256K",
		"audio-96K-128K-en",
		"commentary-1-128K-419",
		"commentary-1-128K-8en",
		"audio-96K-x",
		"audio-96K-english",
	];
	for (const track of denied)
		assert.equal((await relay.send(route(track))).status, 404, track);
	assert.deepEqual(relay.targets, []);
	const allowed = [
		"audio-96K",
		"audio-96K-es-419",
		"audio-96K-X-team-42",
		"commentary-1-128K-zh-Hant-TW",
		"commentary-1-96K-256K",
		"commentary-1-96K-256K-eng",
	];
	for (const track of [...allowed, "video-750K"]) {
		assert.equal(
			(await relay.send(route(track), box("mdat"))).status,
			200,
			track,
		);
	}
	assert.deepEqual(relay.targets, [
		...allowed.map((track) => `${upstream}Streams(${track}.cmfa)`),
		`${upstream}Streams(video-750K.cmfv)`,
	]);
});

test("preserves complete native audio language tags when a subtag looks like a bitrate", async (t) => {
	const media = box("mdat", Buffer.from([0x10, 0x20, 0x30]));
	const observed = [];
	const receive = async (req, res) => {
		const pieces = [];
		for await (const piece of req) pieces.push(piece);
		observed.push([
			req.url,
			req.headers["content-type"],
			Buffer.concat(pieces),
		]);
		res.writeHead(200).end();
	};
	const languageTags = [
		"en-x-96K",
		"x-96K",
		"X-96K",
		"en-x-96K-extra",
		"en-x-16K-32K",
		"es-419",
		"eng",
		"zh-Hant-TW",
	];
	const names = languageTags.map((language) => `audio-128K-${language}`);
	const expected = [];
	for (const settings of [
		{},
		{ audioSwitchingSets: "audio-128K-en-x,commentary-1-96K,4_,ending-" },
	]) {
		const relay = await fixture(t, receive, settings);
		const tracks = settings.audioSwitchingSets
			? [...names, "commentary-1-96K-256K", "4_-64K", "ending--96K"]
			: names;
		for (const track of tracks) {
			assert.equal(
				(await relay.send(`/ingest/${token}/Streams(${track})`, media)).status,
				200,
				track,
			);
			expected.push([
				`/in/v1/test_group/1/test-channel/Streams(${track}.cmfa)`,
				"audio/mp4",
				media,
			]);
		}
		for (const track of [
			"audio-128K-96K-en",
			"audio-128K-419",
			"audio-128K-8en-x-96K",
			"commentary-1-128K-en-256K",
		]) {
			assert.equal(
				(await relay.send(`/ingest/${token}/Streams(${track})`, media)).status,
				404,
				track,
			);
		}
	}
	assert.deepEqual(observed, expected);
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
		const reply = await relay.send(audio, box("moof"));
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
	assert.equal((await relay.send(audio, initSegment(0, 0))).status, 502);
	assert.equal((await relay.send(audio, initSegment(0, 0))).status, 502);
});

test("does not acknowledge an upstream 2xx sent before the encoder finishes uploading", async (t) => {
	const relay = await fixture(t, (req, res) => {
		req.once("data", () => res.writeHead(200).end());
	});
	const { client, response } = relay.open(video);
	client.write(box("moof"));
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
	assert.equal((await relay.send(audio, initSegment(0, 0))).status, 504);
	const started = Promise.withResolvers();
	const cancelled = Promise.withResolvers();
	const live = await fixture(t, (req) => {
		req.socket.once("close", () => cancelled.resolve());
		req.once("data", () => started.resolve());
	});
	const { client, response } = live.open(video);
	const error = assert.rejects(response, /socket hang up|ECONNRESET/);
	client.write(box("moof"));
	await started.promise;
	client.destroy();
	await Promise.all([cancelled.promise, error]);
	assert.equal(live.logs[0].status, 499);
});
