import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { syntheticReports } from "./qc-comparison-fixture";

const reports = syntheticReports();
const comparison = `/qc/compare?jobs=${reports.map(({ id }) => id).join(",")}`;
const reportPaths = new Map(
	reports.map((report) => [`/api/vmaf-jobs/${report.id}`, report]),
);
const mediaPaths = new Set(
	reports.flatMap((report) => report.results.map((entry) => entry.preview.url)),
);
const media = readFileSync(
	new URL("./fixtures/safari-qc-frame-marker.mp4", import.meta.url),
);
const observer = readFileSync(
	new URL("./safari-qc-observer.js", import.meta.url),
);

interface FrameObservation {
	paused: boolean;
	width: number;
	height: number;
	duration: number;
	currentTime: number;
	decodedFrame: number;
	caption: string;
}

interface Receipt {
	failed?: string;
	page?: {
		title: string;
		lang: string;
		headings: string[];
		controls?: { label: string; expanded: string | null; disabled: boolean }[];
		videos?: {
			ready: number;
			network: number;
			error?: number;
			time: number;
			width: number;
			paused: boolean;
		}[];
		scripts: number;
		compareRequests: number;
	};
	seeks: { frame: number; timeLabel: string; videos: FrameObservation[] }[];
}

function checkSeeks({ failed, seeks }: Receipt) {
	assert(!failed, failed);
	const targets = [
		{ frame: 30, scores: ["98.0", "81.0"] },
		{ frame: 75, scores: ["108.0", "90.0"] },
		{ frame: 45, scores: ["-5.0", "84.0"] },
	];
	assert.equal(seeks.length, targets.length);
	for (const [index, { frame, scores }] of targets.entries()) {
		const seek = seeks[index];
		assert(seek && seek.frame === frame);
		assert.equal(
			seek.timeLabel,
			`Measured frame ${frame} · 30 fps · ${(frame / 30).toFixed(3)}s`,
		);
		assert.deepEqual(
			seek.videos.map(({ caption }) => caption.split(" · VMAF ").at(-1)),
			scores,
		);
		for (const video of seek.videos) {
			assert(video.paused && video.width === 160 && video.height === 90);
			assert(Math.abs(video.duration - 3) < 0.05);
			assert(
				Math.abs(video.currentTime - (frame + 0.5) / 30) < 0.01,
				"Seek clock differs from selected frame",
			);
			assert.equal(
				video.decodedFrame,
				frame,
				"Safari decoded a different frame from the selected preview",
			);
		}
	}
}

async function main() {
	assert.equal(process.platform, "darwin", "Native Safari requires macOS");
	assert.equal(
		createHash("sha256").update(media).digest("hex"),
		"e711beb57c7d7f6aebc37548a4dc6467635659b96c3ac9d5beb5f265a67556e9",
	);
	const value = process.env.BITOVP_SAFARI_QC_URL;
	assert(
		value,
		"Set BITOVP_SAFARI_QC_URL to an isolated local BitOVP instance",
	);
	const app = new URL(value);
	assert(
		app.origin === value &&
			app.protocol === "http:" &&
			app.hostname === "127.0.0.1" &&
			app.port,
		"Only a dedicated HTTP loopback app is supported",
	);
	const sessionFile = process.env.BITOVP_SAFARI_QC_SESSION_FILE;
	const cookie = sessionFile
		? (JSON.parse(readFileSync(sessionFile, "utf8")).cookie as unknown)
		: "";
	assert(
		typeof cookie === "string" && !/[\r\n]/.test(cookie),
		"Invalid session file",
	);
	const flags = await fetch(new URL("/api/settings/features", app), {
		headers: { cookie },
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	assert(
		flags.ok && (await flags.json()).qcVmaf === true,
		"Enable QC on the isolated app",
	);

	const entry = `/safari-qc/${randomUUID()}/`;
	const receipt = Promise.withResolvers<{ result: Receipt; safari: string }>();
	const servedVideos = new Set<string>();
	const upstreamErrors: string[] = [];
	let reportsServed = 0;
	const proxy = createServer(async (incoming, outgoing) => {
		const address = proxy.address();
		if (
			!address ||
			typeof address === "string" ||
			incoming.headers.host !== `127.0.0.1:${address.port}`
		) {
			outgoing.writeHead(403).end();
			return;
		}
		const path = incoming.url ?? "";
		const pathname = path.split("?")[0] ?? "";
		const plain = {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		};
		if (path === `${entry}receipt` && incoming.method === "POST") {
			const safari = /Version\/([\d.]+) Safari\/[\d.]+$/.exec(
				incoming.headers["user-agent"] ?? "",
			)?.[1];
			if (
				incoming.headers.origin !== `http://${incoming.headers.host}` ||
				!safari
			) {
				outgoing.writeHead(403).end();
				return;
			}
			try {
				let body = "";
				for await (const chunk of incoming) {
					body += chunk;
					assert(Buffer.byteLength(body) < 12_000);
				}
				receipt.resolve({ result: JSON.parse(body) as Receipt, safari });
				outgoing.writeHead(204, plain).end();
			} catch {
				outgoing.writeHead(400).end();
			}
			return;
		}
		if (incoming.method !== "GET" && incoming.method !== "HEAD") {
			outgoing.writeHead(405).end();
			return;
		}
		if (path === entry) {
			outgoing
				.writeHead(200, {
					...plain,
					"content-type": "text/html; charset=utf-8",
				})
				.end(
					'<!doctype html><html lang="en"><meta charset="utf-8"><title>BitOVP Safari QC verification</title>' +
						"<style>html,body,iframe{margin:0;width:100%;height:100%;border:0} iframe{display:block}</style>" +
						'<iframe title="BitOVP QC comparison" src="' +
						comparison +
						'"></iframe><script src="observer.js" defer></script></html>',
				);
			return;
		}
		if (path === `${entry}observer.js`) {
			outgoing
				.writeHead(200, { ...plain, "content-type": "text/javascript" })
				.end(observer);
			return;
		}
		const report = reportPaths.get(path);
		if (report) {
			reportsServed++;
			outgoing
				.writeHead(200, { ...plain, "content-type": "application/json" })
				.end(JSON.stringify(report));
			return;
		}
		if (mediaPaths.has(path)) {
			const range = incoming.headers.range;
			const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? "");
			const start = match ? Number(match[1]) : 0;
			const end = match?.[2]
				? Math.min(Number(match[2]), media.length - 1)
				: media.length - 1;
			if ((range && !match) || start > end) {
				outgoing
					.writeHead(416, { "content-range": `bytes */${media.length}` })
					.end();
				return;
			}
			if (incoming.method === "GET") servedVideos.add(path);
			outgoing
				.writeHead(range ? 206 : 200, {
					...plain,
					"content-type": "video/mp4",
					"accept-ranges": "bytes",
					"content-length": end - start + 1,
					...(range && {
						"content-range": `bytes ${start}-${end}/${media.length}`,
					}),
				})
				.end(incoming.method === "HEAD" ? "" : media.subarray(start, end + 1));
			return;
		}
		if (
			path !== comparison &&
			pathname !== "/api/auth/session" &&
			pathname !== "/api/settings/features" &&
			!pathname.startsWith("/_next/static/")
		) {
			outgoing.writeHead(404).end();
			return;
		}
		const upstream = request(
			app,
			{
				method: incoming.method,
				path,
				headers: {
					cookie: [cookie, "ovp-locale=en"].filter(Boolean).join("; "),
				},
				timeout: 75_000,
			},
			(response) => {
				delete response.headers["set-cookie"];
				if ((response.statusCode ?? 502) >= 400 && upstreamErrors.length < 8)
					upstreamErrors.push(`${pathname}: ${response.statusCode}`);
				// Only the synthetic comparison wrapper can embed this loopback copy.
				if (path === comparison)
					response.headers["x-frame-options"] = "SAMEORIGIN";
				outgoing.writeHead(response.statusCode ?? 502, response.headers);
				response.on("error", () => outgoing.destroy());
				response.pipe(outgoing);
			},
		);
		upstream.on("timeout", () => upstream.destroy());
		upstream.on("error", () => {
			if (outgoing.headersSent) outgoing.destroy();
			else outgoing.writeHead(502).end();
		});
		outgoing.on("close", () => upstream.destroy());
		upstream.end();
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			proxy.once("error", reject);
			proxy.listen(0, "127.0.0.1", resolve);
		});
		const address = proxy.address();
		assert(address && typeof address !== "string");
		const url = `http://127.0.0.1:${address.port}${entry}`;
		execFileSync("/usr/bin/open", ["-a", "Safari", url], { timeout: 10_000 });
		timer = setTimeout(
			() =>
				receipt.reject(
					new Error("No observation received from the Safari tab"),
				),
			100_000,
		);
		const { result, safari } = await receipt.promise;
		if (result.failed)
			console.error(
				JSON.stringify({
					page: result.page,
					reportsServed,
					mediaRequests: servedVideos.size,
					upstreamErrors,
				}),
			);
		checkSeeks(result);
		assert.equal(
			servedVideos.size,
			2,
			"Safari did not fetch both QC preview tracks",
		);
		const macOS = execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
			encoding: "utf8",
		}).trim();
		const output = JSON.stringify(
			{ browser: "Safari", safari, macOS, ...result },
			null,
			2,
		);
		const evidence = process.env.BITOVP_SAFARI_QC_EVIDENCE;
		if (evidence)
			writeFileSync(evidence, `${output}\n`, { flag: "wx", mode: 0o600 });
		console.log(output);
	} finally {
		clearTimeout(timer);
		proxy.close();
		proxy.closeAllConnections();
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
