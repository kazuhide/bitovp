import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute } from "node:path";

// The operator fixes one path-style S3 endpoint and run prefix. HLS may only
// select an adjacent object. No URL resolution, redirects or bucket listing.
function field(value, pattern) {
	return typeof value === "string" && pattern.test(value);
}
const printable = /^[\x21-\x7e]{1,512}$/;
export function createV1Source(source, launch = spawn) {
	const {
		endpoint,
		bucket,
		prefix,
		region,
		accessKeyId,
		secretAccessKey,
		sessionToken,
		caFile,
	} = source ?? {};
	if (
		!field(endpoint, /^https:\/\/[a-zA-Z0-9.-]{1,253}(:[0-9]{1,5})?$/) ||
		!URL.canParse(endpoint) ||
		!field(bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/) ||
		!field(region, /^[a-z0-9-]{1,63}$/) ||
		typeof prefix !== "string" ||
		!prefix ||
		prefix.length > 800 ||
		!prefix
			.split("/")
			.every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part)) ||
		!field(accessKeyId, printable) ||
		accessKeyId.includes(":") ||
		!field(secretAccessKey, printable) ||
		(caFile !== undefined &&
			(!field(caFile, /^[^\p{Cc}]{1,4096}$/u) || !isAbsolute(caFile))) ||
		(sessionToken !== undefined &&
			!field(sessionToken, /^[A-Za-z0-9+/=_-]{1,8192}$/))
	)
		throw new Error("Invalid v1 source configuration");
	const url = `${new URL(endpoint).origin}/${bucket}/${prefix}`;
	const config =
		"user = " +
		JSON.stringify(`${accessKeyId}:${secretAccessKey}`) +
		"\n" +
		(sessionToken ? `header = "x-amz-security-token: ${sessionToken}"\n` : "");
	return {
		url,
		async read(name) {
			if (!field(name, /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,175}\.(ts|m3u8)$/))
				throw new Error("Invalid v1 object");
			const max = name.endsWith(".ts") ? 64 * 1024 * 1024 : 256 * 1024;
			const child = launch(
				"/usr/bin/curl",
				[
					"--disable",
					"--silent",
					"--proto",
					"=https",
					...(caFile ? ["--cacert", caFile] : []),
					"--aws-sigv4",
					`aws:amz:${region}:s3`,
					"--max-time",
					"20",
					"--max-filesize",
					String(max),
					"--write-out",
					"%{http_code}",
					"--config",
					"-",
				],
				{ stdio: ["pipe", "pipe", "ignore"], env: {} },
			);
			const closed = once(child, "close");
			const chunks = [];
			let received = 0;
			child.stdout.on("data", (bytes) => {
				received += bytes.length;
				if (received > max + 3) child.kill();
				else chunks.push(bytes);
			});
			child.stdin.on("error", () => child.kill());
			child.stdout.on("error", () => child.kill());
			child.stdin.end(`${config}url = ${JSON.stringify(`${url}/${name}`)}\n`);
			const [code] = await closed.catch(() => [null]);
			if (code !== 0 || received < 3 || received > max + 3)
				throw new Error("v1 read failed");
			const result = Buffer.concat(chunks);
			const status = Number(result.subarray(-3).toString());
			if (status !== 200)
				throw Object.assign(new Error("v1 read failed"), { status });
			return result.subarray(0, -3);
		},
	};
}
