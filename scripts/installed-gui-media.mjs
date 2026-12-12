import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";

export const installedFileQcObject = {
	bucket: "synthetic-installed-media",
	key: "synthetic-installed-file-qc.mp4",
	versionId: "installed-file-qc-v1",
	etag: '"synthetic-installed-qc"',
	accessKeyId: "synthetic-access-key",
	endpoint: "http://media-fixture.internal:3200",
	hostname: "synthetic-installed-media.media-fixture.internal",
};

/** The internal-only object fixture has two fixed MP4s and no writes. */
export function installedObjectHandler(objects) {
	return (request, response) => {
		const requestPath = request.url ?? "";
		const fileQcHost =
			request.headers.host === `${installedFileQcObject.hostname}:3200`;
		const fileQcUrl = fileQcHost
			? new URL(requestPath, installedFileQcObject.endpoint)
			: null;
		const legacy =
			!fileQcHost &&
			/^\/(tenant-fixture-(?:alpha|beta))\/(?:clip\.mp4|qc-fixture\/qc\/v720\.mp4)$/.exec(
				requestPath,
			);
		const fileQc = fileQcUrl?.pathname === `/${installedFileQcObject.key}`;
		const list =
			request.method === "GET" &&
			fileQcUrl?.pathname === "/" &&
			fileQcUrl.searchParams.get("list-type") === "2";
		const object = objects.get(
			fileQc || list ? "tenant-fixture-alpha" : legacy?.[1],
		);
		if (!object || !["GET", "HEAD"].includes(request.method)) {
			response.writeHead(404).end();
			return;
		}
		const { bytes } = object;
		const key = fileQc || list ? installedFileQcObject.accessKeyId : object.key;
		const etag = fileQc || list ? installedFileQcObject.etag : object.etag;
		const version = fileQcUrl?.searchParams.getAll("versionId") ?? [];
		const admissionHead =
			fileQc &&
			request.method === "HEAD" &&
			version.length === 0 &&
			request.headers["if-match"] === undefined &&
			request.headers.range === undefined;
		if (
			!request.headers.authorization?.includes(`Credential=${key}/`) ||
			(request.headers["if-match"] !== undefined &&
				request.headers["if-match"] !== etag) ||
			(fileQc &&
				!admissionHead &&
				(request.headers["if-match"] !== etag ||
					version.length !== 1 ||
					version[0] !== installedFileQcObject.versionId))
		) {
			response.writeHead(412).end();
			return;
		}
		if (list) {
			response.writeHead(200, { "content-type": "application/xml" });
			response.end(
				`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Name>${installedFileQcObject.bucket}</Name><IsTruncated>false</IsTruncated>
<Contents><Key>${installedFileQcObject.key}</Key><ETag>${etag}</ETag><Size>${bytes.length}</Size>
<LastModified>2026-12-11T00:00:00Z</LastModified><StorageClass>STANDARD</StorageClass></Contents>
</ListBucketResult>`,
			);
			return;
		}
		const range = request.headers.range;
		const bounds = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
		const start = bounds ? Number(bounds[1]) : 0;
		const end = bounds ? Number(bounds[2]) : bytes.length - 1;
		if (
			(fileQc && !admissionHead && !bounds) ||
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
				...(fileQc && { "x-amz-version-id": installedFileQcObject.versionId }),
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
