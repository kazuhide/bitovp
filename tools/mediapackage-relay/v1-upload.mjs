import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Standard MediaPackage (v1) uses /in/v2 for its redundant HLS inputs.
// The v2 CMAF service has a different hostname and authentication scheme.
const inputUrl =
	/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.mediapackage\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?\/in\/(?:v2\/[a-zA-Z0-9_-]{1,128}\/|v1\/)[a-zA-Z0-9_-]{1,128}\/channel(?:\.m3u8)?$/;

function credential(value) {
	return (
		typeof value === "string" &&
		/^[\x20-\x7e]{1,512}$/.test(value) &&
		value.trim().length > 0
	);
}

async function upload(launch, config, body, timeoutMs) {
	// Digest may require rewinding a PUT. Pass curl a seekable anonymous
	// object on fd 3 and reserve stdin for config. No secrets in argv/env.
	const path = join(tmpdir(), `hls-${randomUUID()}`);
	const file = await open(path, "wx+", 0o600);
	try {
		await unlink(path);
		let written = 0;
		while (written < body.length) {
			const { bytesWritten } = await file.write(
				body,
				written,
				body.length - written,
				written,
			);
			if (!bytesWritten) throw new Error("short write");
			written += bytesWritten;
		}
		const child = launch(
			"/usr/bin/curl",
			[
				"--disable",
				"--silent",
				"--proto",
				"=https",
				"--digest",
				"--max-time",
				String(timeoutMs / 1000),
				"--output",
				"/dev/null",
				"--dump-header",
				"-",
				"--write-out",
				"%{http_code} %{size_upload}",
				"--upload-file",
				"/dev/fd/3",
				"--config",
				"-",
			],
			{
				stdio: ["pipe", "pipe", "ignore", file.fd],
				env: {},
				timeout: timeoutMs + 2000,
				killSignal: "SIGKILL",
			},
		);
		let response = "";
		const closed = once(child, "close");
		child.stdout.on("error", () => child.kill());
		child.stdout.on("data", (bytes) => {
			if (response.length + bytes.length > 65536) child.kill();
			else response += bytes.toString("latin1");
		});
		// A local curl startup error can close stdin before config is sent.
		child.stdin.on("error", () => child.kill());
		child.stdin.end(config);
		const [code] = await closed;
		const headers = response.split(/\r?\n\r?\n/);
		const result = headers.pop();
		if (code !== 0 || !/^\d{3} \d+$/.test(result))
			throw new Error("curl failed");
		const [status, size] = result.split(" ").map(Number);
		// curl can upload to a server that never issues a challenge even
		// with --digest. A bare 2xx cannot confirm authenticated delivery.
		if (
			status >= 200 &&
			status < 300 &&
			!headers.some(
				(block) =>
					/^HTTP\/[0-9.]+ 401\b/.test(block) &&
					/^WWW-Authenticate:[ \t]*Digest[ \t]/im.test(block),
			)
		)
			throw new Error("missing digest challenge");
		return [status, size];
	} finally {
		await file.close();
	}
}

export function createV1Upload(
	{ upstream, username, password, timeoutMs = 30000 },
	launch = spawn,
) {
	if (
		typeof upstream !== "string" ||
		!inputUrl.test(upstream) ||
		!credential(username) ||
		username.includes(":") ||
		!credential(password) ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 120000
	)
		throw new Error("Invalid v1 upload configuration");

	const user = JSON.stringify(`${username}:${password}`);
	// DescribeChannel returns /channel. Both forms publish channel.m3u8.
	const base = upstream.slice(0, upstream.lastIndexOf("/") + 1);
	return async (name, body, contentType) => {
		if (
			typeof name !== "string" ||
			!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,175}\.(ts|m3u8)$/.test(name) ||
			!Buffer.isBuffer(body) ||
			!body.length ||
			body.length > 64 * 1024 * 1024 ||
			contentType !==
				(name.endsWith(".ts") ? "video/mp2t" : "application/vnd.apple.mpegurl")
		)
			throw new Error("Invalid v1 upload object");
		const config = [
			`user = ${user}`,
			`url = ${JSON.stringify(base + name)}`,
			`header = ${JSON.stringify(`Content-Type: ${contentType}`)}`,
			"",
		].join("\n");
		const [status, size] = await upload(launch, config, body, timeoutMs).catch(
			() => {
				throw new Error("v1 upload failed");
			},
		);
		// A 202 or WebDAV multi-status is not confirmation of a completed PUT.
		if (![200, 201, 204].includes(status))
			throw Object.assign(new Error(`v1 upload HTTP ${status}`), { status });
		if (size !== body.length) throw new Error("v1 upload failed");
	};
}
