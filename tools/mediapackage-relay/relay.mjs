import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { pathToFileURL } from "node:url";
import { AudioSampleSizesTransform } from "./audio-samples.mjs";
import { MovieCreationTimeTransform } from "./epoch.mjs";

const tokenPattern = /^[A-Za-z0-9._~-]{32,}$/;
const trackPath =
	/^\/ingest\/(?<token>[A-Za-z0-9._~-]+)\/Streams\((?<track>[A-Za-z0-9_-]+)\)$/;
const bitrate = /^[0-9]+K$/;
// Matches bitovp's StreamMetadata.language grammar, including private-use tags.
const mediaLanguage =
	/^(?:[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*|[Xx](?:-[A-Za-z0-9]{1,8})+)$/;
const ingestHost =
	/^[a-z0-9-]+-[12]\.ingest\.(?:[a-z0-9-]+\.)?mediapackagev2\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/;
const channelPath = /^\/in\/v1\/[A-Za-z0-9_-]+\/[0-9]+\/[A-Za-z0-9_-]+\/?$/;

function audioTrackPrefixes(audioSwitchingSets) {
	const prefixes = new Set(["audio"]);
	if (audioSwitchingSets.trim()) {
		for (const item of audioSwitchingSets.split(",")) {
			const prefix = item.trim();
			if (prefix === "video" || !/^[A-Za-z0-9_-]+$/.test(prefix)) {
				throw new Error(
					"BITOVP_RELAY_AUDIO_SWITCHING_SETS requires comma-separated switching-set IDs using letters, digits, hyphens or underscores. The ID video is reserved",
				);
			}
			prefixes.add(prefix);
		}
	}
	return prefixes;
}

function trackType(track, audioPrefixes) {
	const parts = track.split("-");
	// For an explicit switching set the encoder appends only the bitrate.
	if (bitrate.test(parts.at(-1))) {
		const id = parts.slice(0, -1).join("-");
		if (id === "video") return "video";
		if (audioPrefixes.has(id)) return "audio";
	}
	// Default audio uses its first bitrate and the complete language tag.
	// Private-use subtags such as x-96K must retain their original spelling.
	if (
		parts[0] === "audio" &&
		bitrate.test(parts[1]) &&
		mediaLanguage.test(parts.slice(2).join("-"))
	)
		return "audio";
	// The relay also accepts a configured ID, bitrate and language suffix.
	// Use the rightmost bitrate for that extension so an ID is matched exactly.
	const index = parts.findLastIndex((part) => bitrate.test(part));
	if (index < 1 || index === parts.length - 1) return null;
	const prefix = parts.slice(0, index).join("-");
	if (!audioPrefixes.has(prefix)) return null;
	return mediaLanguage.test(parts.slice(index + 1).join("-")) ? "audio" : null;
}

function channelUrl(value) {
	const invalid = new Error(
		"BITOVP_RELAY_UPSTREAM must be an AWS MediaPackage v2 HTTPS ingest channel URL",
	);
	if (
		typeof value !== "string" ||
		!URL.canParse(value) ||
		/[?#\\\s]/.test(value)
	) {
		throw invalid;
	}
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		!ingestHost.test(url.hostname) ||
		!channelPath.test(url.pathname)
	) {
		throw invalid;
	}
	if (!url.pathname.endsWith("/")) {
		url.pathname += "/";
	}
	return url;
}

function writeLog(record) {
	console.log(JSON.stringify(record));
}

function respond(req, res, status) {
	if (!req.complete) {
		// A rejection may arrive while the encoder is still sending the body.
		res.shouldKeepAlive = false;
		req.resume();
	}
	if (!res.destroyed) {
		res.writeHead(status, { "content-length": 0 }).end();
	}
}

export function createRelay({
	upstream,
	token,
	audioSwitchingSets = "",
	log = writeLog,
	requestUpstream = httpsRequest,
	timeoutMs = 30_000,
}) {
	const base = channelUrl(upstream);
	if (typeof token !== "string" || !tokenPattern.test(token)) {
		throw new Error(
			"BITOVP_RELAY_TOKEN must have at least 32 URL-safe characters",
		);
	}
	const expected = Buffer.from(token);
	const audioPrefixes = audioTrackPrefixes(audioSwitchingSets);
	return createServer(
		{ requestTimeout: timeoutMs, headersTimeout: Math.min(10_000, timeoutMs) },
		(req, res) => {
			const route = trackPath.exec(req.url)?.groups;
			if (
				!route ||
				route.token.length !== expected.length ||
				!timingSafeEqual(expected, Buffer.from(route.token))
			) {
				respond(req, res, 404);
				return;
			}
			const track = route.track;
			const type = trackType(track, audioPrefixes);
			if (!type) {
				respond(req, res, 404);
				return;
			}
			if (req.method !== "POST") {
				res.setHeader("allow", "POST");
				respond(req, res, 405);
				return;
			}
			const isVideo = type === "video";
			const target = new URL(
				`Streams(${track}.${isVideo ? "cmfv" : "cmfa"})`,
				base,
			);
			const headers = { "content-type": isVideo ? "video/mp4" : "audio/mp4" };
			// Node removes HTTP chunk framing on ingress and recreates it on egress
			// when the encoder hasn't supplied a length. Only application bytes pass.
			if (req.headers["content-length"] !== undefined) {
				headers["content-length"] = req.headers["content-length"];
			}
			let bytes = 0;
			let upstreamStatus = null;
			let upload;
			let upstreamReply;
			let finished = false;
			const started = performance.now();
			const epoch = new MovieCreationTimeTransform();
			const contentLength = req.headers["content-length"];
			const samples = isVideo
				? null
				: new AudioSampleSizesTransform(contentLength, (growth) => {
						if (contentLength !== undefined)
							upload.setHeader(
								"content-length",
								String(BigInt(contentLength) + BigInt(growth)),
							);
					});
			const output = samples ?? epoch;
			const deadline = setTimeout(() => finish(504), timeoutMs).unref();

			function finish(status) {
				if (finished) {
					return;
				}
				finished = true;
				clearTimeout(deadline);
				req.unpipe(epoch);
				if (samples) epoch.unpipe(samples);
				if (upload) {
					output.unpipe(upload);
					if (!upload.writableFinished || !upstreamReply?.complete) {
						upload.destroy();
					}
				}
				epoch.destroy();
				samples?.destroy();
				log({
					event: "relay_request",
					track,
					bytes,
					status,
					upstreamStatus,
					movieCreationTimeAdjusted: epoch.adjusted,
					audioSampleSizesAdded: samples?.added ?? 0,
					durationMs: Math.round(performance.now() - started),
				});
				respond(req, res, status);
			}

			req.once("error", () => finish(499));
			epoch.once("error", (error) => finish(error.statusCode ?? 500));
			samples?.once("error", (error) => finish(error.statusCode ?? 500));
			res.once("close", () => {
				if (!res.writableFinished) {
					finish(499);
				}
			});
			res.once("error", () => finish(499));
			try {
				upload = requestUpstream(target, { method: "PUT", headers });
			} catch {
				finish(502);
				return;
			}
			upload.once("error", () => finish(502));
			upload.once("response", (reply) => {
				upstreamReply = reply;
				upstreamStatus = reply.statusCode;
				reply.once("error", () => finish(502));
				if (upstreamStatus >= 400 && upstreamStatus <= 599) {
					finish(upstreamStatus);
					return;
				}
				if (
					upstreamStatus < 200 ||
					upstreamStatus >= 300 ||
					!req.complete ||
					!upload.writableFinished
				) {
					finish(502);
					return;
				}
				reply.once("end", () => finish(reply.complete ? 200 : 502));
				reply.resume();
			});
			req.on("data", (chunk) => {
				bytes += chunk.length;
			});
			output.pipe(upload);
			if (samples) epoch.pipe(samples);
			req.pipe(epoch);
		},
	);
}

function run() {
	const portText = process.env.BITOVP_RELAY_PORT ?? "8080";
	const port = Number(portText);
	if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
		throw new Error("BITOVP_RELAY_PORT must be between 1 and 65535");
	}
	const server = createRelay({
		token: process.env.BITOVP_RELAY_TOKEN,
		upstream: process.env.BITOVP_RELAY_UPSTREAM,
		audioSwitchingSets: process.env.BITOVP_RELAY_AUDIO_SWITCHING_SETS,
	});
	server.on("error", () => {
		console.error("CMAF relay could not listen on the configured address");
		process.exitCode = 1;
	});
	server.listen(port, process.env.BITOVP_RELAY_HOST ?? "127.0.0.1", () =>
		writeLog({ event: "relay_listening", port }),
	);
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	try {
		run();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
