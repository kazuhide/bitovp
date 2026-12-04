import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";

const mediaRoute =
	/^\/(vod|live)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(mp4|m3u8|m4s|ts)$/;
const controlRoute = /^\/(vod|live)\/(state|finish|publish)$/;
const keyRoute = /^installed-(vod|live)-journey$/;
const usageRoute =
	/^\/v1\/encoding\/statistics\/encodings\/(?:vod|live)\/daily\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/;
const liveStorageRoute =
	/^\/installed-live-output\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(m3u8|m4s|mp4|ts)(?:\?[^\r\n]*)?$/;

function mediaKind(request) {
	if (request.method !== "GET" && request.method !== "HEAD") return undefined;
	return mediaRoute.exec(request.url ?? "")?.[1];
}

async function startProvider() {
	const { createInstalledVodProvider, makeInstalledVodMedia } = await import(
		"./installed-vod-provider.mjs"
	);
	const { createInstalledLiveProvider } = await import(
		"./installed-live-provider.mjs"
	);
	const lanes = {
		vod: createInstalledVodProvider(
			makeInstalledVodMedia("/fixture-media/alpha.mp4"),
		),
		live: await createInstalledLiveProvider(),
	};
	createServer(async (request, response) => {
		try {
			const media = mediaKind(request);
			if (media) {
				await lanes[media].serveMedia(request, response);
				return;
			}
			if (
				(request.method === "HEAD" || request.method === "GET") &&
				liveStorageRoute.test(request.url ?? "")
			) {
				await lanes.live.serveMedia(request, response);
				return;
			}
			const key = keyRoute.exec(request.headers["x-api-key"] ?? "")?.[1];
			const path = new URL(request.url ?? "/", "http://localhost").pathname;
			const options = path === "/v1/encoding/statistics/encodings/live/options";
			if (
				key &&
				request.method === "GET" &&
				(options || usageRoute.test(path))
			) {
				response.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						status: "SUCCESS",
						data: {
							result: options
								? { breakdown: [] }
								: { items: [], totalCount: 0, offset: 0, limit: 100 },
						},
					}),
				);
				return;
			}
			if (key && request.url?.startsWith("/v1/")) {
				await lanes[key].handle(request, response);
				return;
			}
			response.writeHead(404).end();
		} catch {
			if (response.headersSent) response.destroy();
			else response.writeHead(500).end();
		}
	}).listen(3300, "0.0.0.0");
	createServer(async (request, response) => {
		const match = controlRoute.exec(request.url ?? "");
		if (request.method !== "POST" || !match) {
			response.writeHead(404).end();
			return;
		}
		try {
			const data = await lanes[match[1]].control(match[2]);
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(data));
		} catch {
			response.writeHead(409).end();
		}
	}).listen(3301, "127.0.0.1");
}

function startGateway() {
	const directory = mkdtempSync("/tmp/bitovp-journey-tls-");
	let tls;
	try {
		const crt = join(directory, "certificate.pem");
		const key = join(directory, "key.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-sha256",
				"-days",
				"1",
				"-nodes",
				"-subj",
				"/CN=localhost",
				"-addext",
				"subjectAltName=DNS:localhost,IP:127.0.0.1",
				"-keyout",
				key,
				"-out",
				crt,
			],
			{ stdio: "ignore", timeout: 5000 },
		);
		tls = { cert: readFileSync(crt), key: readFileSync(key) };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	createHttpsServer(tls, (request, response) => {
		if (!mediaKind(request)) {
			response.writeHead(404).end();
			return;
		}
		const upstream = httpRequest(
			{
				hostname: "journey-provider.internal",
				port: 3300,
				path: request.url,
				method: request.method,
				headers: request.headers.range ? { range: request.headers.range } : {},
				timeout: 10_000,
			},
			(media) => {
				response.writeHead(media.statusCode ?? 502, {
					...media.headers,
					"access-control-allow-origin": "*",
					"access-control-expose-headers":
						"Content-Length, Content-Range, Accept-Ranges",
				});
				media.pipe(response);
			},
		);
		upstream.once("error", () => {
			if (response.headersSent) response.destroy();
			else response.writeHead(502).end();
		});
		upstream.once("timeout", () => upstream.destroy());
		response.once("close", () => upstream.destroy());
		upstream.end();
	}).listen(3300, "0.0.0.0", () => {
		writeFileSync("/tmp/bitovp-journey-ca.pem", tls.cert, { flag: "wx" });
	});
}

switch (process.argv[2]) {
	case "provider":
		await startProvider();
		break;
	case "gateway":
		startGateway();
		break;
	case "control": {
		const path = `/${process.argv[3]}/${process.argv[4]}`;
		if (!controlRoute.test(path)) throw new Error("Unknown fixture command");
		const response = await fetch(`http://127.0.0.1:3301${path}`, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(
				process.argv[4] === "publish" ? 18_000 : 5_000,
			),
		});
		if (!response.ok) throw new Error("Fixture command did not complete");
		process.stdout.write(await response.text());
		break;
	}
	default:
		throw new Error("Unknown installed journey fixture mode");
}
