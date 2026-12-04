import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function result(response, value, status = 200) {
	response
		.writeHead(status, { "content-type": "application/json" })
		.end(JSON.stringify({ status: "SUCCESS", data: { result: value } }));
}

export function makeInstalledVodMedia(input) {
	const directory = mkdtempSync(join(tmpdir(), "bitovp-installed-vod-"));
	try {
		execFileSync(
			"ffmpeg",
			[
				"-nostdin",
				"-hide_banner",
				"-loglevel",
				"error",
				"-i",
				input,
				"-t",
				"3",
				"-an",
				"-c:v",
				"libx264",
				"-preset",
				"ultrafast",
				"-threads",
				"1",
				"-g",
				"30",
				"-sc_threshold",
				"0",
				"-pix_fmt",
				"yuv420p",
				"-hls_time",
				"1",
				"-hls_playlist_type",
				"vod",
				"-hls_segment_filename",
				join(directory, "segment-%03d.ts"),
				join(directory, "media.m3u8"),
			],
			{ timeout: 10_000 },
		);
		const media = new Map(
			readdirSync(directory).map((name) => [
				name,
				readFileSync(join(directory, name)),
			]),
		);
		media.set(
			"stream.m3u8",
			Buffer.from(
				"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90\nmedia.m3u8\n",
			),
		);
		return media;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const encodingRoot = "/v1/encoding/encodings";
const manifestRoot = "/v1/encoding/manifests/hls";
const outputPrefix = "/vod/recovery/";
const expectedDestination = (outputs) =>
	outputs?.length === 1 &&
	outputs[0].outputPath?.replace(/^\/+|\/+$/g, "") === "recovery";

/** The provider state is independent of the Worker container's lifetime. */
export function createInstalledVodProvider(media) {
	const encodingId = randomUUID();
	const encodingPath = `${encodingRoot}/${encodingId}`;
	const manifestId = randomUUID();
	const manifestPath = `${manifestRoot}/${manifestId}`;
	const creationPaths = new Set([
		"/v1/encoding/inputs/s3",
		"/v1/encoding/outputs/s3",
		"/v1/encoding/configurations/video/h264",
		`${encodingPath}/input-streams/ingest`,
		`${encodingPath}/streams`,
		`${encodingPath}/muxings/ts`,
		manifestRoot,
		`${manifestPath}/streams`,
	]);
	const events = new EventEmitter();
	const creations = [];
	const unexpected = [];
	let starts = 0;
	let reads = 0;
	let mediaReads = 0;
	let createdManifest;
	let manifestStarted = false;
	let published = false;
	let status = "CREATED";

	const handle = async (request, response) => {
		const path = new URL(request.url ?? "/", "http://localhost").pathname;
		if (request.method === "GET") {
			if (path === `${encodingPath}/status`) {
				reads++;
				return result(response, { status });
			}
			if (path === encodingPath)
				return result(response, {
					id: encodingId,
					name: "Installed VOD recovery",
				});
			if (path === `${manifestPath}/status` && manifestStarted)
				return result(response, { status: "FINISHED" });
			if (path === manifestRoot)
				return result(response, {
					items: createdManifest ? [createdManifest] : [],
					totalCount: createdManifest ? 1 : 0,
					offset: 0,
					limit: 100,
				});
		}
		if (request.method === "POST") {
			let raw = "";
			for await (const chunk of request) {
				raw += chunk.toString();
				if (raw.length > 64_000) return result(response, {}, 413);
			}
			if (path === `${encodingPath}/start`) {
				starts++;
				if (starts !== 1 || !creations.includes(`${encodingPath}/muxings/ts`))
					return result(response, {}, 409);
				status = "RUNNING";
				events.emit("start");
				// The test kills the first Worker with this response outstanding.
				return;
			}
			if (
				path === `${encodingPath}/muxings/ts` &&
				!expectedDestination(JSON.parse(raw).outputs)
			)
				return result(response, {}, 400);
			if (path === manifestRoot) {
				const manifest = JSON.parse(raw);
				if (
					manifest.manifestName !== "stream.m3u8" ||
					!expectedDestination(manifest.outputs)
				)
					return result(response, {}, 400);
				createdManifest = {
					id: manifestId,
					name: manifest.name,
					manifestName: manifest.manifestName,
					outputs: manifest.outputs,
				};
			}
			if (
				path === `${manifestPath}/streams` &&
				JSON.parse(raw).uri !== "media.m3u8"
			)
				return result(response, {}, 400);
			if (path === `${manifestPath}/start`) {
				if (
					status !== "FINISHED" ||
					!creations.includes(`${manifestPath}/streams`) ||
					manifestStarted
				)
					return result(response, {}, 409);
				manifestStarted = true;
				return result(response, {});
			}
			if (path === encodingRoot || creationPaths.has(path)) {
				creations.push(path);
				const id =
					path === encodingRoot
						? encodingId
						: path === manifestRoot
							? manifestId
							: randomUUID();
				return result(response, { id });
			}
		}
		unexpected.push(`${request.method} ${path}`);
		result(response, {}, 404);
	};

	return {
		events,
		handle,
		control(action) {
			switch (action) {
				case "state":
					return {
						encodingId,
						status,
						starts,
						reads,
						mediaReads,
						published,
						manifestStarted,
						creations: [...creations],
						unexpected: [...unexpected],
					};
				case "finish":
					if (status !== "RUNNING" || starts !== 1 || reads < 1)
						throw new Error("VOD must start and be read back before finishing");
					status = "FINISHED";
					return { status };
				case "publish":
					if (status !== "FINISHED" || !manifestStarted)
						throw new Error(
							"Finish the VOD manifest before publishing its media",
						);
					published = true;
					return { published };
				default:
					throw new Error("Unknown VOD fixture action");
			}
		},
		serveMedia(request, response) {
			const name =
				request.url?.startsWith(outputPrefix) &&
				request.url.slice(outputPrefix.length);
			const bytes = name && media.get(name);
			if (!bytes || !["GET", "HEAD"].includes(request.method)) {
				response.writeHead(404).end();
				return;
			}
			mediaReads++;
			const headers = {
				"access-control-allow-origin": "*",
				"cache-control": "no-store",
			};
			if (!published) response.writeHead(404, headers).end();
			else
				response
					.writeHead(200, {
						...headers,
						"content-type": name.endsWith(".m3u8")
							? "application/vnd.apple.mpegurl"
							: "video/mp2t",
						"content-length": bytes.length,
					})
					.end(request.method === "HEAD" ? undefined : bytes);
		},
	};
}
