import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import {
	syntheticBandingReports,
	syntheticReports,
} from "./qc-comparison-fixture";

const CAMBI_MEDIA = [
	{
		file: "safari-qc-cambi-marker-a.mp4",
		sha256: "2e273372ac17badc6f6b99671adf1ecedef74ec20b91d3bfe44484caec6e0f65",
		origin: 0.5,
	},
	{
		file: "safari-qc-cambi-marker-b.mp4",
		sha256: "7058fa3f926dc21f4971df994b74a9c9ac4ce04c7dfd85e50c1d3df61453b314",
		origin: 1,
	},
] as const;

const reports = syntheticReports();
const bandingReports = syntheticBandingReports()
	.slice(0, CAMBI_MEDIA.length)
	.map((report, index) => {
		const result = report.results[index];
		assert(result, "The native CAMBI fixture needs one rendition per report");
		return { ...report, results: [result] };
	});
const reportPaths = new Map(
	[...reports, ...bandingReports].map((report) => [
		`/api/vmaf-jobs/${report.id}`,
		report,
	]),
);
const media = [
	[
		"safari-qc-frame-marker.mp4",
		"e711beb57c7d7f6aebc37548a4dc6467635659b96c3ac9d5beb5f265a67556e9",
	],
	[
		"safari-qc-frame-marker-b.mp4",
		"657d0674fa7892c933bad12207534d5657a7a3037d7586b30f44dc1129ae46ce",
	],
].map(([name, digest]) => {
	const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
	assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
	return bytes;
});
assert.equal(reports.length, media.length);
const mediaPaths = new Map(
	reports.flatMap((report, index) =>
		report.results.map(({ preview }) => [preview.url, media[index]] as const),
	),
);
for (const [index, report] of bandingReports.entries()) {
	const fixture = CAMBI_MEDIA[index];
	const result = report.results[0];
	assert(fixture && result);
	const bytes = readFileSync(
		new URL(`./fixtures/${fixture.file}`, import.meta.url),
	);
	assert.equal(
		createHash("sha256").update(bytes).digest("hex"),
		fixture.sha256,
	);
	mediaPaths.set(result.bandingPreview.url, bytes);
}
const observer = readFileSync(
	new URL("./safari-qc-observer.js", import.meta.url),
);

interface FrameMarker {
	decodedFrame: number;
	decodedTrack: "A" | "B";
}

interface NativePresentation extends FrameMarker {
	mediaTime: number;
	presentationTime: number;
	presentedFrames: number;
}

interface FrameObservation extends FrameMarker {
	paused: boolean;
	width: number;
	height: number;
	duration: number;
	currentTime: number;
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
	vmafPlayback?: { initial: FrameObservation[]; played: FrameObservation[] };
	cambi?: {
		initial: (NativePresentation & { paused: boolean })[];
		seeks: {
			seconds: number;
			clocks: number[];
			captions: string[];
			displayed: FrameMarker[];
		}[];
		playback: {
			requestedAt: number;
			priorCounts: number[];
			played: NativePresentation[];
		};
	};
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
		assert.deepEqual(
			seek.videos.map(({ decodedTrack }) => decodedTrack),
			["A", "B"],
			"Safari presented a different rendition under the score caption",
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

function checkVmafPlayback(playback: Receipt["vmafPlayback"]) {
	assert(playback, "Safari did not complete synchronized VMAF playback");
	const { initial, played } = playback;
	assert.deepEqual(
		initial.map(({ decodedTrack }) => decodedTrack),
		["A", "B"],
	);
	assert.deepEqual(
		played.map(({ decodedTrack }) => decodedTrack),
		["A", "B"],
	);
	assert(initial.every((video) => video.paused && video.decodedFrame === 0));
	assert(played.every((video) => !video.paused && video.decodedFrame >= 55));
	const [left, right] = played;
	assert(
		left && right && Math.abs(left.decodedFrame - right.decodedFrame) <= 2,
	);
}

function checkCambi(cambi: Receipt["cambi"]) {
	assert(cambi, "Safari did not complete the CAMBI comparison");
	const origins = [CAMBI_MEDIA[0].origin, CAMBI_MEDIA[1].origin] as const;
	const tracks = ["A", "B"] as const;
	assert.deepEqual(
		cambi.initial.map(({ presentationTime: _time, ...frame }) => frame),
		origins.map((mediaTime, slot) => ({
			mediaTime,
			presentedFrames: 1,
			paused: true,
			decodedFrame: 0,
			decodedTrack: tracks[slot],
		})),
	);
	const reverseSeconds = 1.25;
	const seeks = [
		{
			seconds: 2.85,
			frame: 85,
			captions: [
				"Not in the displayed score sample",
				"Not in the displayed score sample",
			],
		},
		{ seconds: reverseSeconds, frame: 37, captions: ["23.0", "11.0"] },
	];
	assert.equal(cambi.seeks.length, seeks.length);
	for (const [index, seek] of seeks.entries()) {
		const measured: (typeof cambi.seeks)[number] | undefined =
			cambi.seeks[index];
		assert(measured);
		assert.equal(measured.seconds, seek.seconds);
		assert.deepEqual(measured.captions, seek.captions);
		assert.deepEqual(
			measured.displayed,
			tracks.map((decodedTrack) => ({
				decodedTrack,
				decodedFrame: seek.frame,
			})),
			"Safari did not display the expected CAMBI frame after seeking",
		);
		assert.equal(measured.clocks.length, origins.length);
		for (const [slot, origin] of origins.entries()) {
			const clock = measured.clocks[slot];
			assert(
				clock !== undefined && Math.abs(clock - origin - seek.seconds) < 0.02,
			);
		}
	}
	const { requestedAt, priorCounts, played } = cambi.playback;
	assert(Number.isFinite(requestedAt));
	assert.equal(priorCounts.length, origins.length);
	assert.equal(played.length, origins.length);
	for (const [slot, origin] of origins.entries()) {
		const sample = played[slot];
		const priorCount = priorCounts[slot];
		assert(
			sample &&
				priorCount !== undefined &&
				Number.isInteger(priorCount) &&
				sample.presentedFrames > priorCount &&
				sample.presentationTime > requestedAt,
			"Safari reused a CAMBI presentation from before Play",
		);
		const relative = sample.mediaTime - origin;
		assert(
			relative >= reverseSeconds + 0.25 &&
				relative <= reverseSeconds + 0.8 &&
				sample.decodedTrack === tracks[slot] &&
				Math.abs(sample.decodedFrame - relative * 30) <= 2,
			"Safari did not advance the CAMBI video from the reverse seek target",
		);
	}
	const [left, right] = played;
	assert(
		left &&
			right &&
			Math.abs(left.mediaTime - origins[0] - (right.mediaTime - origins[1])) <
				0.1,
	);
}

async function main() {
	assert.equal(process.platform, "darwin", "Native Safari requires macOS");
	const value = process.env.BITOVP_SAFARI_QC_URL;
	assert(
		value,
		"Set BITOVP_SAFARI_QC_URL to an isolated local bitovp instance",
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
	const comparisonPages = [reports, bandingReports].map(
		(group) =>
			`/qc/compare?jobs=${group.map(({ id }) => id).join(",")}&fixture=${randomUUID()}`,
	);
	const [vmafPage, cambiPage] = comparisonPages;
	assert(vmafPage && cambiPage);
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
		const origin = `http://127.0.0.1:${address.port}`;
		const target = URL.canParse(path, origin) ? new URL(path, origin) : null;
		if (
			!target ||
			target.origin !== origin ||
			path !== target.pathname + target.search ||
			/%(?:2e|2f|5c)/i.test(target.pathname)
		) {
			outgoing.writeHead(400).end();
			return;
		}
		const { pathname } = target;
		const plain = {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "same-origin",
		};
		if (path === `${entry}receipt` && incoming.method === "POST") {
			const safari = /Version\/([\d.]+) Safari\/[\d.]+$/.exec(
				incoming.headers["user-agent"] ?? "",
			)?.[1];
			if (
				incoming.headers.origin !== origin ||
				incoming.headers.referer !== origin + entry ||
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
					'<!doctype html><html lang="en"><meta charset="utf-8"><title>bitovp Safari QC verification</title>' +
						"<style>html,body,iframe{margin:0;width:100%;height:100%;border:0} iframe{display:block}</style>" +
						'<iframe title="bitovp QC comparison" src="' +
						vmafPage +
						'" data-cambi="' +
						cambiPage +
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
		const media = mediaPaths.get(path);
		if (media) {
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
		const staticAsset = pathname.startsWith("/_next/static/");
		const comparisonDocument = comparisonPages.includes(path);
		const authenticatedApi =
			path === "/api/auth/session" || path === "/api/settings/features";
		const authenticatedRoute = comparisonDocument || authenticatedApi;
		if (!staticAsset && !authenticatedRoute) {
			outgoing.writeHead(404).end();
			return;
		}
		// Browser cookies are shared across localhost ports. Authorize only the
		// nonced document, then require its exact same-origin URL for API reads.
		if (
			authenticatedApi &&
			!comparisonPages.some(
				(page) => incoming.headers.referer === origin + page,
			)
		) {
			outgoing.writeHead(403).end();
			return;
		}
		const upstream = request(
			app,
			{
				method: incoming.method,
				path,
				headers: authenticatedRoute
					? { cookie: [cookie, "ovp-locale=en"].filter(Boolean).join("; ") }
					: {},
				timeout: 75_000,
			},
			(response) => {
				delete response.headers["set-cookie"];
				if ((response.statusCode ?? 502) >= 400 && upstreamErrors.length < 8)
					upstreamErrors.push(`${pathname}: ${response.statusCode}`);
				// Only the synthetic comparison wrapper can embed this loopback copy.
				if (comparisonDocument) {
					response.headers["x-frame-options"] = "SAMEORIGIN";
					response.headers["referrer-policy"] = "same-origin";
				}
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
		const denied = await fetch(new URL("/api/auth/session", url), {
			redirect: "error",
			signal: AbortSignal.timeout(3_000),
		});
		assert.equal(
			denied.status,
			403,
			"The browser entry must grant access to the authenticated test routes",
		);
		const noncanonicalStatus = await new Promise<number | undefined>(
			(resolve, reject) => {
				const probe = request(
					url,
					{
						path: "/_next/static/../../api/auth/session",
						timeout: 3_000,
					},
					(response) => {
						response.resume();
						resolve(response.statusCode);
					},
				);
				probe.on("error", reject);
				probe.on("timeout", () =>
					probe.destroy(new Error("Fixture admission check timed out")),
				);
				probe.end();
			},
		);
		assert.equal(
			noncanonicalStatus,
			400,
			"The fixture must reject a noncanonical target before forwarding",
		);
		execFileSync("/usr/bin/open", ["-a", "Safari", url], { timeout: 10_000 });
		timer = setTimeout(
			() =>
				receipt.reject(
					new Error("No observation received from the Safari tab"),
				),
			140_000,
		);
		const { result, safari } = await receipt.promise;
		if (result.failed)
			console.error(
				JSON.stringify({
					page: result.page,
					vmafSeeksCompleted: result.seeks?.map(({ frame }) => frame),
					reportsServed,
					mediaRequests: servedVideos.size,
					upstreamErrors,
				}),
			);
		checkSeeks(result);
		checkVmafPlayback(result.vmafPlayback);
		checkCambi(result.cambi);
		assert.equal(
			servedVideos.size,
			4,
			"Safari did not fetch both tracks for each QC metric",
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
