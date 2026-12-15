import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRelay, loadRelayConfig, runRelay } from "./v1-runner.mjs";
import { createV1Source } from "./v1-source.mjs";

const source = {
	endpoint: "https://storage.example.org",
	bucket: "ingest",
	prefix: "events/my-show/runs/2-1234abcd",
	region: "us-east-1",
	accessKeyId: "fakeAccess",
	secretAccessKey: "fakeSecret",
	sessionToken: "temporary",
};
const destination = {
	upstream:
		"https://test.mediapackage.us-west-2.amazonaws.com/in/v2/aa/bb/channel.m3u8",
	username: "test",
	password: "example",
};

test("requires private settings and binds checkpoints to output and run, not credentials", async (t) => {
	const path = await mkdtemp(join(tmpdir(), "v1-test-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	const config = { source, destination };
	const file = join(path, "settings.json");
	await writeFile(file, JSON.stringify(config), { mode: 0o600 });
	const { id } = createRelay(await loadRelayConfig(file), path);
	// Preserve the original playlist-based watermark when AWS returns /channel.
	const original = JSON.stringify([
		createV1Source(source).url,
		destination.upstream,
	]);
	assert.equal(id, createHash("sha256").update(original).digest("hex"));
	assert.equal(
		createRelay(
			{
				source,
				destination: {
					...destination,
					upstream: destination.upstream.replace(".m3u8", ""),
				},
			},
			path,
		).id,
		id,
	);
	assert.equal(
		id,
		createRelay(
			{ ...config, source: { ...source, secretAccessKey: "rotated" } },
			path,
		).id,
	);
	assert.notEqual(
		id,
		createRelay({ ...config, source: { ...source, prefix: "next" } }, path).id,
	);
	assert.notEqual(
		id,
		createRelay(
			{
				...config,
				destination: {
					...destination,
					upstream: destination.upstream.replace("/aa/", "/ab/"),
				},
			},
			path,
		).id,
	);
	await writeFile(join(path, "large"), " ".repeat(32769), { mode: 0o600 });
	await assert.rejects(loadRelayConfig(join(path, "large")));
});

test("limits the source to the configured HTTPS prefix and flat objects", async () => {
	for (const settings of [
		{ prefix: "" },
		{ caFile: "relative.pem" },
		{ caFile: "/bad\nfile" },
		{ prefix: "./live" },
		{ prefix: "foo//hello" },
		{ prefix: "live/../other" },
		{ prefix: "live/%2f" },
		{ prefix: "a".repeat(801) },
		{ endpoint: "http://s3.example.org" },
		{ endpoint: "https://a.example.org/path" },
		{ endpoint: "https://user@host" },
		{ region: "" },
		{ secretAccessKey: "foo\nbar" },
		{ accessKeyId: "abc:def" },
		{ sessionToken: 'x"y' },
	])
		assert.throws(() => createV1Source({ ...source, ...settings }));
	const { read } = createV1Source(source, () => assert.fail("no I/O"));
	for (const name of [
		"../video.ts",
		"x/y.ts",
		"http://a/channel.m3u8",
		"a.ts?x",
		"a.ts\n",
		"a.mp4",
	])
		await assert.rejects(read(name), /Invalid v1 object/);
});

test("signed GET, bounded binary response and no redirect following using curl", async (t) => {
	const body = Buffer.from([0x47, 0xff, 0, 0x31, 0x32, 0x33]);
	const requests = [];
	let code = 200;
	const server = http.createServer((req, res) => {
		requests.push({ path: req.url, method: req.method, headers: req.headers });
		res.writeHead(code, { Location: "/other" });
		res.end(req.url.endsWith(".ts") ? body : Buffer.alloc(262145));
	});
	t.after(() => server.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { read } = createV1Source(source, (exe, args, settings) => {
		assert.deepEqual(settings.env, {});
		assert.doesNotMatch(args.join(" "), /fake|temporary|storage/);
		const child = spawn(
			exe,
			args.map((v) => (v === "=https" ? "=http" : v)),
			settings,
		);
		const end = child.stdin.end.bind(child.stdin);
		child.stdin.end = (value) =>
			end(
				value.replace(
					source.endpoint,
					`http://127.0.0.1:${server.address().port}`,
				),
			);
		return child;
	});
	assert.deepEqual(await read("video-1.ts"), body);
	assert.equal(requests[0].method, "GET");
	assert.equal(
		requests[0].path,
		"/ingest/events/my-show/runs/2-1234abcd/video-1.ts",
	);
	assert.match(
		requests[0].headers.authorization,
		/AWS4-HMAC-SHA256 .*us-east-1\/s3\/aws4_request/,
	);
	assert.equal(
		requests[0].headers["x-amz-security-token"],
		source.sessionToken,
	);
	await assert.rejects(read("channel.m3u8"));
	for (code of [206, 302, 404, 503])
		await assert.rejects(read("video-1.ts"), { status: code });
	assert.equal(requests.length, 6);
});

test("serializes retries, reports an unchanged window separately, and logs no raw errors", async () => {
	const controller = new AbortController();
	const waits = [],
		logs = [];
	let calls = 0;
	await runRelay({
		signal: controller.signal,
		log: (item) => logs.push(item),
		wait: async (ms) => {
			waits.push(ms);
		},
		sync: async () => {
			calls++;
			if (calls === 1)
				throw Object.assign(new Error("private"), {
					operation: "source",
					status: 404,
				});
			if (calls === 2) throw new Error("private");
			if (calls === 4) controller.abort();
			return calls === 3
				? { segments: 2, playlists: 2 }
				: { segments: 0, playlists: 0 };
		},
	});
	assert.deepEqual(waits, [2000, 4000, 1000]);
	assert.deepEqual(
		logs.map((item) => item.event),
		["retry", "retry", "published"],
	);
	assert.equal(logs[0].status, 404);
	assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("stops polling when all media playlists have been finalized", async () => {
	const logs = [];
	await runRelay({
		signal: new AbortController().signal,
		sync: async () => ({ ended: true, segments: 1, playlists: 1 }),
		wait: () => assert.fail("must not poll after ENDLIST"),
		log: (event) => logs.push(event),
	});
	assert.deepEqual(logs, [
		{ event: "ended", ended: true, segments: 1, playlists: 1 },
	]);
});
