import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { createV1Upload } from "./v1-upload.mjs";

const upstream =
	"https://6d2c.mediapackage.us-west-2.amazonaws.com/in/v2/9dj8/e333/channel.m3u8";
const options = {
	upstream,
	username: "upload-user",
	password: 'one:two\\three"four',
};
const type = "video/mp2t";
const body = Buffer.alloc(3 * 1024 * 1024 + 17, 0x47);

test("v1 input and WebDAV settings are validated before invoking curl", async () => {
	for (const value of [
		upstream.replace("https:", "http:"),
		upstream.replace("mediapackage", "mediapackagev2"),
		upstream.replace(".com/", ".com.invalid/"),
		upstream.replace(".com/", ".com:443/"),
		upstream.replace("6d2c", "6d2c@invalid"),
		upstream.replace("/e333/", "/../"),
		upstream.replace("/e333/", "/%2e%2e/"),
		upstream.replace("channel", "child"),
		`${upstream}?`,
		`${upstream}#`,
		`${upstream}\n`,
	])
		assert.throws(() => createV1Upload({ ...options, upstream: value }));
	for (const bad of [
		{ password: "" },
		{ username: "a:b" },
		{ username: "bad\n" },
		{ password: "line\rinjection" },
		{ timeoutMs: Infinity },
	])
		assert.throws(() => createV1Upload({ ...options, ...bad }));
	const put = createV1Upload(options, () => {
		throw new Error("should never launch");
	});
	for (const name of [
		"../a.ts",
		"foo/1.ts",
		"a.ts?",
		"a.ts\n",
		"h.m4s",
		"x.ts#",
	])
		await assert.rejects(put(name, body, type), /Invalid v1 upload object/);
	await assert.rejects(
		put("a.ts", body, `${type}\r\nHeader: x`),
		/Invalid v1 upload object/,
	);
});

function md5(text) {
	return createHash("md5").update(text).digest("hex");
}

test("system curl handles a Digest challenge, replays every byte, ignores redirects and keeps settings private", async (t) => {
	const observed = [];
	let status = 201;
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		observed.push({
			method: req.method,
			url: req.url,
			headers: req.headers,
			bytes: Buffer.concat(chunks),
		});
		if (status === 0) {
			res.writeHead(201);
		} else if (!req.headers.authorization) {
			res.writeHead(401, {
				"WWW-Authenticate":
					'Digest realm="unit", nonce="example", algorithm=MD5, qop="auth"',
			});
		} else {
			res.writeHead(status, { Location: "/no-redirect" });
		}
		res.end("response intentionally ignored");
	});
	t.after(() => server.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `http://127.0.0.1:${server.address().port}`;
	let config;
	const invocations = [];
	const launch = (exe, args, settings) => {
		invocations.push({ exe, args, settings });
		const child = spawn(
			exe,
			args.map((arg) => (arg === "=https" ? "=http" : arg)),
			settings,
		);
		const end = child.stdin.end.bind(child.stdin);
		child.stdin.end = (value) => {
			config = value;
			// Only the test launcher redirects curl to our loopback fixture.
			return end(value.replace(new URL(upstream).origin, origin));
		};
		return child;
	};
	const put = createV1Upload(options, launch);
	await put("video-1.ts", body, type);
	const [{ exe, args, settings }] = invocations;
	assert.equal(exe, "/usr/bin/curl");
	assert.equal(args[0], "--disable");
	assert.ok(
		args.includes("--digest") &&
			args.includes("=https") &&
			!args.includes("--location"),
	);
	assert.deepEqual(settings.env, {});
	assert.equal(settings.stdio[2], "ignore");
	for (const secret of [options.username, "two", "9dj8", "mediapackage"])
		assert.ok(!args.join(" ").includes(secret));
	assert.ok(config.includes(upstream.replace("channel.m3u8", "video-1.ts")));
	assert.equal(observed.length, 2);
	assert.equal(observed[0].bytes.length, 0);
	const request = observed[1];
	assert.equal(request.method, "PUT");
	assert.equal(request.url, "/in/v2/9dj8/e333/video-1.ts");
	assert.equal(request.headers["content-type"], type);
	assert.deepEqual(request.bytes, body);
	const auth = Object.fromEntries(
		[...request.headers.authorization.matchAll(/(\w+)="?([^", ]+)"?/g)].map(
			([, key, value]) => [key, value],
		),
	);
	const ha1 = md5(`${options.username}:unit:${options.password}`);
	const ha2 = md5(`PUT:${request.url}`);
	assert.equal(
		auth.response,
		md5([ha1, "example", auth.nc, auth.cnonce, "auth", ha2].join(":")),
	);
	for (status of [200, 204]) await put("video-2.ts", Buffer.from("unit"), type);
	for (status of [202, 207, 302, 403, 503]) {
		await assert.rejects(put("video-2.ts", Buffer.from("unit"), type), {
			message: `v1 upload HTTP ${status}`,
			status,
		});
	}
	assert.equal(observed.length, 16);
	status = 201;
	const rawInput = createV1Upload(
		{ ...options, upstream: upstream.replace(".m3u8", "") },
		launch,
	);
	await rawInput(
		"channel.m3u8",
		Buffer.from("#EXTM3U"),
		"application/vnd.apple.mpegurl",
	);
	assert.equal(observed.at(-1).url, "/in/v2/9dj8/e333/channel.m3u8");
	status = 0;
	await assert.rejects(
		put("video-2.ts", Buffer.from("unit"), type),
		/v1 upload failed/,
	);
});

test("curl startup failure redacts local diagnostics", async () => {
	const put = createV1Upload(options, () => {
		throw new Error(options.password);
	});
	await assert.rejects(put("main.ts", body, type), {
		message: "v1 upload failed",
	});
});
