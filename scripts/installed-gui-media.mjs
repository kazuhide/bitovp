import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";

/** The internal-only object fixture has two fixed MP4s and no writes. */
export function installedObjectHandler(objects) {
	return (request, response) => {
		const match =
			/^\/(tenant-fixture-(?:alpha|beta))\/(?:clip\.mp4|qc-fixture\/qc\/v720\.mp4)$/.exec(
				request.url ?? "",
			);
		const object = match && objects.get(match[1]);
		if (!object || !["GET", "HEAD"].includes(request.method)) {
			response.writeHead(404).end();
			return;
		}
		const { key, bytes, etag } = object;
		if (
			!request.headers.authorization?.includes(`Credential=${key}/`) ||
			(request.headers["if-match"] !== undefined &&
				request.headers["if-match"] !== etag)
		) {
			response.writeHead(412).end();
			return;
		}
		const range = request.headers.range;
		const bounds = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
		const start = bounds ? Number(bounds[1]) : 0;
		const end = bounds ? Number(bounds[2]) : bytes.length - 1;
		if (
			(range && !bounds) ||
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start > end ||
			end >= bytes.length
		) {
			response
				.writeHead(416, { "content-range": `bytes */${bytes.length}` })
				.end();
			return;
		}
		const slice = bytes.subarray(start, end + 1);
		response
			.writeHead(bounds ? 206 : 200, {
				"content-type": "video/mp4",
				"content-length": slice.length,
				etag,
				...(bounds && {
					"content-range": `bytes ${start}-${end}/${bytes.length}`,
				}),
			})
			.end(request.method === "HEAD" ? undefined : slice);
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const objects = new Map([
		[
			"tenant-fixture-alpha",
			{
				key: "installedalpha",
				bytes: readFileSync("/fixture-media/alpha.mp4"),
				etag: '"installed-alpha-v1"',
			},
		],
		[
			"tenant-fixture-beta",
			{
				key: "installedbeta",
				bytes: readFileSync("/fixture-media/beta.mp4"),
				etag: '"installed-beta-v1"',
			},
		],
	]);
	createHttpServer(installedObjectHandler(objects)).listen(3200, "0.0.0.0");
}
