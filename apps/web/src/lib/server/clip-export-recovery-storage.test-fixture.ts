import { createHash } from "node:crypto";
import { once } from "node:events";
import { open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createS3Browser } from "@bitovp/storage";

export const clipFixtureBucket = "clip-recovery";
export const clipFixtureSource = "prepared.mp4";
export const clipFixtureEtag = (data: Buffer) =>
	`"${createHash("md5").update(data).digest("hex")}"`;

export function clipStorageBrowser(endpoint: string) {
	return createS3Browser({
		endpoint,
		region: "us-east-1",
		credentials: {
			accessKeyId: "clip-fixture",
			secretAccessKey: "clip-fixture-secret",
		},
		readTimeoutMs: 45_000,
	});
}

/** Only the prepared source and this run's one immutable output can be served. */
export async function openClipStorage(
	directory: string,
	runId: string,
	sourcePath: string,
) {
	const preparedPath = `/${clipFixtureBucket}/${clipFixtureSource}`;
	const artifactPattern = new RegExp(
		`^/${clipFixtureBucket}/clips/renders/${runId}/[a-f0-9-]{36}/recipes/[a-f0-9]{64}/artifact\\.mp4$`,
	);
	const artifactFile = join(directory, "persisted-artifact.mp4");
	const uploaded = Promise.withResolvers<{ key: string; file: string }>();
	const puts: string[] = [];
	const recoveryReads: string[] = [];
	const unexpected: string[] = [];
	let artifactPath: string | undefined;
	let sourceReads = 0;
	const server = createServer(async (request, response) => {
		try {
			const path = request.url ?? "";
			const key = path.slice(clipFixtureBucket.length + 2);
			if (request.method === "PUT" && artifactPattern.test(path)) {
				puts.push(key);
				if (artifactPath) {
					unexpected.push("repeat artifact PUT");
					request.resume();
					response.writeHead(409).end();
					return;
				}
				const length = Number(request.headers["content-length"]);
				if (
					!Number.isSafeInteger(length) ||
					length <= 0 ||
					length > 4 * 1024 * 1024
				)
					throw Error("Invalid fixture content length");
				const data: Buffer[] = [];
				let bytes = 0;
				for await (const chunk of request) {
					const buffer = Buffer.from(chunk);
					bytes += buffer.length;
					if (bytes > length) throw Error("Oversized fixture upload");
					data.push(buffer);
				}
				if (bytes !== length) throw Error("Truncated fixture upload");
				const file = await open(artifactFile, "wx");
				try {
					await file.writeFile(Buffer.concat(data));
					await file.sync();
				} finally {
					await file.close();
				}
				artifactPath = path;
				// Leave the response open until the test kills the uploading worker.
				uploaded.resolve({ key, file: artifactFile });
				return;
			}
			if (
				(request.method === "HEAD" || request.method === "GET") &&
				(path === preparedPath || path === artifactPath)
			) {
				const fromSource = path === preparedPath;
				if (fromSource) sourceReads += 1;
				else if (request.method === "GET") recoveryReads.push(key);
				const data = await readFile(fromSource ? sourcePath : artifactFile);
				const etag = clipFixtureEtag(data);
				const ifMatch = request.headers["if-match"];
				if (request.method === "GET" && ifMatch !== etag) {
					unexpected.push("GET without the exact stored ETag");
					response.writeHead(412).end();
					return;
				}
				const headers = {
					etag,
					"content-length": data.length,
					"content-type": "video/mp4",
					"accept-ranges": "bytes",
				};
				const range = request.headers.range;
				if (range && request.method === "GET") {
					const match = /^bytes=(\d+)-(\d+)$/.exec(range);
					const start = Number(match?.[1]);
					const end = Number(match?.[2]);
					if (!match || start > end || end >= data.length) {
						response.writeHead(416).end();
						return;
					}
					const body = data.subarray(start, end + 1);
					response
						.writeHead(206, {
							...headers,
							"content-length": body.length,
							"content-range": `bytes ${start}-${end}/${data.length}`,
						})
						.end(body);
					return;
				}
				response
					.writeHead(200, headers)
					.end(request.method === "GET" ? data : undefined);
				return;
			}
			unexpected.push(`${request.method} ${path}`);
			request.resume();
			response.writeHead(404).end();
		} catch (error) {
			unexpected.push(
				error instanceof Error ? error.message : "storage fixture failed",
			);
			response.writeHead(500).end();
		}
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	if (!address || typeof address === "string")
		throw Error("Expected a loopback endpoint");
	return {
		endpoint: `http://127.0.0.1:${address.port}`,
		uploaded: uploaded.promise,
		puts,
		recoveryReads,
		unexpected,
		sourceReads: () => sourceReads,
		async close() {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}
