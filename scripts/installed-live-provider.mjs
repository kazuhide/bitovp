import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const API_ROOT = "/v1/encoding";
const OUTPUT_BUCKET = "installed-live-output";
const MANIFEST = "stream.m3u8";
const SOURCE_PLAYLIST = "source.m3u8";
const mediaName =
	/^(?:stream\.m3u8|(?:source|audio_128000)(?:\.m3u8|-segment-\d{5}\.ts))$/;

function reply(response, status, result) {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(
		JSON.stringify(
			status < 300
				? { status: "SUCCESS", data: { result } }
				: { status: "ERROR", data: { code: status, message: result } },
		),
	);
}

async function readJson(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		assert(size <= 256 * 1024, "Live fixture received a large request");
		chunks.push(chunk);
	}
	return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function ffmpeg(args) {
	const child = spawn(
		"ffmpeg",
		["-nostdin", "-hide_banner", "-loglevel", "error", ...args],
		{
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	let log = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		log = (log + chunk).slice(-1000);
	});
	let exited = false;
	const closed = new Promise((resolve) => {
		const finish = () => {
			exited = true;
			resolve();
		};
		child.on("error", (error) => {
			log = error.message;
		});
		child.once("close", finish);
	});
	return {
		closed,
		status: () => ({ exited, log }),
		async stop() {
			if (!exited) child.kill("SIGTERM");
			const deadline = setTimeout(() => {
				if (!exited) child.kill("SIGKILL");
			}, 1000);
			try {
				await closed;
			} finally {
				clearTimeout(deadline);
			}
		},
	};
}

/** Synthetic scoped provider, with real local RTMP input and HLS media output. */
export function createInstalledLiveProvider({
	input = "/fixture-media/alpha.mp4",
	rtmpPort = 1935,
} = {}) {
	assert(Number.isInteger(rtmpPort) && rtmpPort > 1024 && rtmpPort <= 65535);
	const rtmpInputId = randomUUID();
	const resources = new Map();
	let encodingId;
	let outputId;
	let manifestId;
	let prefix;
	let startRequest;
	let status = "CREATED";
	let starts = 0;
	let stops = 0;
	let heartbeats = 0;
	let terminalReads = 0;
	let outputReady = false;
	const rejectedCalls = [];
	let directory;
	let ingest;
	let publisher;
	let publishing = false;

	async function close() {
		await Promise.all([ingest?.stop(), publisher?.stop()]);
		if (directory) await rm(directory, { recursive: true, force: true });
		directory = undefined;
		outputReady = false;
	}

	function state() {
		return {
			encodingId,
			status,
			starts,
			stops,
			heartbeats,
			terminalReads,
			outputReady,
			manifestPath: prefix && `/live/${prefix}/${MANIFEST}`,
			rejectedCalls: [...rejectedCalls],
		};
	}

	async function control(action) {
		if (action === "state") return state();
		assert(action === "publish", "Unexpected Live test control");
		assert(
			status === "RUNNING" && !publishing && !directory && prefix,
			"Live input is not awaiting its first connection",
		);
		const rtmp = `rtmp://127.0.0.1:${rtmpPort}/live/${startRequest.streamKey}`;
		publishing = true;
		try {
			directory = await mkdtemp(join(tmpdir(), "bitovp-installed-live-"));
			assert(status === "RUNNING", "Live fixture was stopped before input");
			ingest = ffmpeg([
				"-listen",
				"1",
				"-i",
				rtmp,
				"-map",
				"0:v:0",
				"-map",
				"0:a:0",
				"-c:a",
				"copy",
				"-c:v",
				"libx264",
				"-threads",
				"1",
				"-preset",
				"ultrafast",
				"-pix_fmt",
				"yuv420p",
				"-g",
				"30",
				"-sc_threshold",
				"0",
				"-f",
				"hls",
				"-hls_time",
				"1",
				"-hls_list_size",
				"6",
				"-hls_flags",
				"delete_segments+independent_segments+omit_endlist",
				"-master_pl_name",
				MANIFEST,
				"-var_stream_map",
				"v:0,agroup:audio,name:source a:0,agroup:audio,name:audio_128000,language:en",
				"-hls_segment_filename",
				join(directory, "%v-segment-%05d.ts"),
				join(directory, "%v.m3u8"),
			]);
			// FFmpeg binds its RTMP listener on startup. Retry only the local
			// synthetic publisher until it stays connected, without probing the
			// single-client socket with a second TCP connection.
			for (let attempt = 0; attempt < 4; attempt++) {
				await sleep(150);
				assert(status === "RUNNING", "Live fixture was stopped during input");
				publisher = ffmpeg([
					"-re",
					"-stream_loop",
					"-1",
					"-i",
					input,
					"-re",
					"-f",
					"lavfi",
					"-i",
					"sine=frequency=440:sample_rate=48000",
					"-t",
					"75",
					"-map",
					"0:v:0",
					"-c:v",
					"copy",
					"-map",
					"1:a:0",
					"-c:a",
					"aac",
					"-ac",
					"2",
					"-f",
					"flv",
					rtmp,
				]);
				await sleep(350);
				if (!publisher.status().exited) break;
			}
			const started = Date.now();
			while (Date.now() - started < 12_000) {
				assert(
					status === "RUNNING" && directory,
					"Live fixture was stopped during delivery",
				);
				const manifest = await readFile(
					join(directory, SOURCE_PLAYLIST),
					"utf8",
				).catch(() => "");
				if ((manifest.match(/^#EXTINF:/gm) ?? []).length >= 3) {
					assert(
						status === "RUNNING",
						"Live fixture was stopped during delivery",
					);
					outputReady = true;
					return state();
				}
				assert(
					!ingest.status().exited,
					`Fixture RTMP ingest exited: ${ingest.status().log}`,
				);
				assert(
					!publisher?.status().exited,
					`Fixture RTMP publication exited: ${publisher?.status().log}`,
				);
				await sleep(100);
			}
			throw new Error("Published test input produced no complete HLS window");
		} catch (error) {
			await close();
			throw error;
		} finally {
			publishing = false;
		}
	}

	const reject = (response, code, request, path) => {
		rejectedCalls.push(`${request.method} ${path}`);
		return reply(
			response,
			code,
			"Live fixture request did not match the owned resources",
		);
	};
	const save = (path, body) => {
		const item = { id: randomUUID(), customData: body.customData };
		const items = resources.get(path) ?? [];
		resources.set(path, [...items, item]);
		return item;
	};

	async function handle(request, response) {
		const { pathname } = new URL(request.url, "http://fixture.internal");
		const path = pathname.startsWith(`${API_ROOT}/`)
			? pathname.slice(API_ROOT.length)
			: pathname;
		const owned = encodingId ? `/encodings/${encodingId}` : "";
		const hls = manifestId ? `/manifests/hls/${manifestId}` : "";
		const creates = new Set([
			"/encodings",
			"/outputs/generic-s3",
			"/configurations/video/h264",
			"/configurations/audio/aac",
			"/manifests/hls",
			...(owned
				? [`${owned}/streams`, `${owned}/muxings/ts`, `${owned}/muxings/fmp4`]
				: []),
			...(hls ? [`${hls}/streams`, `${hls}/media/audio`] : []),
		]);
		if (request.method === "GET") {
			if (path === "/inputs/rtmp")
				return reply(response, 200, {
					items: [{ id: rtmpInputId }],
					totalCount: 1,
				});
			if (owned && path === owned)
				return reply(response, 200, {
					id: encodingId,
					name: "Installed Live RTMP to HLS",
				});
			if (
				owned &&
				[
					`${owned}/live/insertable-content`,
					`${owned}/live/insertable-content/scheduled`,
					`/live/encodings/${encodingId}/dns-mappings`,
				].includes(path)
			) {
				return reply(response, 200, { items: [], totalCount: 0 });
			}
			if (owned && path === `${owned}/status`) {
				if (status === "FINISHED") terminalReads++;
				return reply(response, 200, {
					id: encodingId,
					status,
					progress: status === "FINISHED" ? 100 : 0,
				});
			}
			if (owned && path === `${owned}/live`)
				return reply(response, 200, {
					id: encodingId,
					encoderIp: "127.0.0.1",
					application: "live",
					streamKey: startRequest?.streamKey,
				});
			if (owned && startRequest && path === `${owned}/live/start`)
				return reply(response, 200, startRequest);
			if (owned && status === "RUNNING" && path === `${owned}/live/heartbeat`) {
				heartbeats++;
				const timestamp = new Date().toISOString();
				const advancing = outputReady && ingest && !ingest.status().exited;
				const lastManifest = advancing
					? await stat(join(directory, SOURCE_PLAYLIST)).catch(() => undefined)
					: undefined;
				return reply(response, 200, {
					timestamp,
					ingest: {
						status: advancing ? "CONNECTED" : "WAITING_FOR_FIRST_CONNECT",
					},
					...(lastManifest && {
						output: {
							manifests: {
								hls: [
									{
										manifestId,
										manifestUpdates: [
											{
												manifestUpdateWallClockTime:
													lastManifest.mtime.toISOString(),
											},
										],
									},
								],
							},
						},
					}),
					events: [],
				});
			}
			if (creates.has(path)) {
				const items = resources.get(path) ?? [];
				return reply(response, 200, { items, totalCount: items.length });
			}
			const custom = /^(.*)\/([a-f0-9-]{36})\/customData$/.exec(path);
			if (custom && creates.has(custom[1])) {
				const item = resources
					.get(custom[1])
					?.find(({ id }) => id === custom[2]);
				if (item) return reply(response, 200, { customData: item.customData });
			}
		}
		if (request.method === "POST") {
			const body = await readJson(request);
			if (
				owned &&
				[`${owned}/live/start`, `${owned}/live/hd/start`].includes(path)
			) {
				if (
					status !== "CREATED" ||
					!prefix ||
					body.hlsManifests?.[0]?.manifestId !== manifestId ||
					typeof body.streamKey !== "string" ||
					!/^[A-Za-z]{3,20}$/.test(body.streamKey)
				)
					return reject(response, 409, request, path);
				starts++;
				startRequest = body;
				status = "RUNNING";
				return reply(response, 200, { id: encodingId });
			}
			if (owned && path === `${owned}/live/stop`) {
				if (status !== "RUNNING") return reject(response, 409, request, path);
				stops++;
				status = "FINISHED";
				await close();
				return reply(response, 200, { id: encodingId });
			}
			if (creates.has(path) && status === "CREATED") {
				if (path === "/encodings" && encodingId)
					return reject(response, 409, request, path);
				if (
					path === "/outputs/generic-s3" &&
					(outputId || body.bucketName !== OUTPUT_BUCKET)
				)
					return reject(response, 409, request, path);
				if (path === "/manifests/hls") {
					const destination = body.outputs?.[0];
					const requestedPrefix = destination?.outputPath?.replace(
						/^\/+|\/+$/g,
						"",
					);
					if (
						manifestId ||
						!outputId ||
						destination?.outputId !== outputId ||
						body.manifestName !== MANIFEST ||
						!/^installed-live(?:\/[a-z0-9-]+)*$/.test(requestedPrefix ?? "")
					)
						return reject(response, 409, request, path);
					prefix = requestedPrefix;
				}
				const item = save(path, body);
				if (path === "/encodings") encodingId = item.id;
				if (path === "/outputs/generic-s3") outputId = item.id;
				if (path === "/manifests/hls") manifestId = item.id;
				return reply(response, 200, item);
			}
		}
		return reject(response, 404, request, path);
	}

	async function serveMedia(request, response) {
		const { pathname } = new URL(request.url, "http://fixture.internal");
		const publicRoot = `/live/${prefix}/`;
		const storageRoot = `/${OUTPUT_BUCKET}/${prefix}/`;
		const isStorage = pathname.startsWith(storageRoot);
		const file = pathname.startsWith(publicRoot)
			? pathname.slice(publicRoot.length)
			: isStorage
				? pathname.slice(storageRoot.length)
				: "";
		if (
			!mediaName.test(file) ||
			!["GET", "HEAD"].includes(request.method) ||
			(isStorage &&
				!request.headers.authorization?.startsWith("AWS4-HMAC-SHA256 "))
		)
			return response.writeHead(404).end();
		const bytes =
			outputReady && directory
				? await readFile(join(directory, file)).catch(() => undefined)
				: undefined;
		if (!bytes) {
			response.writeHead(404, {
				"content-type": isStorage ? "application/xml" : "text/plain",
			});
			return response.end(
				isStorage && request.method === "GET"
					? "<Error><Code>NoSuchKey</Code><Message>Pending media</Message></Error>"
					: undefined,
			);
		}
		const range = request.headers.range;
		const bounds = /^bytes=(\d+)-(\d*)$/.exec(range ?? "");
		const start = bounds ? Number(bounds[1]) : 0;
		const end = bounds?.[2]
			? Math.min(Number(bounds[2]), bytes.length - 1)
			: bytes.length - 1;
		if ((range && !bounds) || !Number.isSafeInteger(start) || start > end) {
			return response
				.writeHead(416, { "content-range": `bytes */${bytes.length}` })
				.end();
		}
		const body = bytes.subarray(start, end + 1);
		response
			.writeHead(bounds ? 206 : 200, {
				"access-control-allow-origin": "*",
				"cache-control": "no-store",
				"accept-ranges": "bytes",
				"content-length": body.length,
				...(bounds && {
					"content-range": `bytes ${start}-${end}/${bytes.length}`,
				}),
				"content-type": file.endsWith(".m3u8")
					? "application/vnd.apple.mpegurl"
					: "video/mp2t",
			})
			.end(request.method === "HEAD" ? undefined : body);
	}

	return { handle, control, serveMedia, close };
}
