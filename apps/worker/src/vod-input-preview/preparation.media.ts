import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCloudTimelineRequirements } from "@bitovp/core/vod-input-timeline";
import { createS3Browser, type ObjectStorageBrowser } from "@bitovp/storage";
import { runMediaProcess } from "../library-editing/process";
import { probeVodInputSources, renderVodInputPreview } from "./media";
import {
	prepareVodInputCloudTimeline,
	prepareVodInputTimeline,
} from "./prepare-timeline";

test("cloud filler stays black and silent and full preparation preserves independent cuts", {
	timeout: 120_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "bitovp-av-preparation-"));
	try {
		const paths = new Map<string, string>();
		for (const [name, color, width, height, duration, frequency] of [
			["a", "red", 960, 540, 12, 440],
			["b", "blue", 640, 360, 12, 880],
			["still", "yellow", 1920, 1080, 2, 0],
		] as const) {
			const path = join(directory, `${name}.mp4`);
			paths.set(`${name}.mp4`, path);
			await runMediaProcess(
				"ffmpeg",
				[
					"-v",
					"error",
					"-nostdin",
					"-filter_threads",
					"1",
					"-f",
					"lavfi",
					"-i",
					`color=${color}:s=${width}x${height}:r=30000/1001:d=${duration},setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709`,
					"-f",
					"lavfi",
					"-i",
					`sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
					"-c:v",
					"libx264",
					"-preset",
					"ultrafast",
					"-crf",
					"12",
					"-threads",
					"1",
					"-pix_fmt",
					"yuv420p",
					"-color_primaries",
					"bt709",
					"-color_trc",
					"bt709",
					"-colorspace",
					"bt709",
					"-c:a",
					"aac",
					"-ac",
					"2",
					"-movflags",
					"+faststart",
					path,
				],
				{ timeoutMs: 30_000 },
			);
		}
		const reads: string[] = [];
		const browserFor = async (): Promise<ObjectStorageBrowser> => ({
			listBuckets: async () => [],
			listObjects: async () => ({ objects: [], prefixes: [] }),
			headObject: async ({ key }) => ({
				size: (await stat(paths.get(key) ?? "")).size,
				etag: `"${key}"`,
			}),
			getObject: async ({ key, range, expect }) => {
				reads.push(key);
				const path = paths.get(key);
				assert.ok(path);
				assert.ok(expect?.etag);
				return createReadStream(path, { start: range?.start, end: range?.end });
			},
			putObject: async ({ key, filePath }) => {
				const path = join(directory, `uploaded-${paths.size}.mp4`);
				await copyFile(filePath, path);
				paths.set(key, path);
			},
		});
		const sources = ["a", "b", "still"].map((key) => ({
			key,
			credentialId: "00000000-0000-4000-8000-000000000001",
			bucket: "synthetic",
			objectKey: `${key}.mp4`,
		}));
		const signal = AbortSignal.timeout(110_000);
		const facts = await probeVodInputSources({ browserFor, sources, signal });
		const clip = (
			sourceKey: string,
			startMs: number,
			inMs: number,
			outMs: number,
		) => ({ id: randomUUID(), sourceKey, startMs, inMs, outMs });
		for (const gap of [1000, 20_000]) {
			const folder = join(directory, `cloud-${gap}`);
			await mkdir(folder);
			const readStart = reads.length;
			const { filler } = await prepareVodInputCloudTimeline({
				browserFor,
				sources,
				facts,
				signal,
				directory: folder,
				organizationId: randomUUID(),
				taskId: randomUUID(),
				attemptId: randomUUID(),
				request: {
					kind: "TIMELINE_PREPARE",
					mode: "CLOUD_CONCATENATION",
					probeId: randomUUID(),
					output: {
						credentialId: "00000000-0000-4000-8000-000000000001",
						bucket: "output",
						prefix: "cloud/",
					},
					document: {
						schemaVersion: 2,
						id: randomUUID(),
						audioEnabled: true,
						durationMs: gap + 3000,
						videoClips: [clip("a", 0, 0, 1000), clip("b", 1000 + gap, 0, 2000)],
						audioClips: [clip("b", 0, 0, 2000), clip("a", 2000 + gap, 0, 1000)],
					},
				},
			});
			assert.ok(filler);
			assert.deepEqual(
				[...new Set(reads.slice(readStart))],
				["a.mp4", "b.mp4", filler.source.objectKey],
			);
			const seconds = gap === 1000 ? 12 : 20;
			assert.equal(filler.facts.video?.durationMs, seconds * 1000);
			assert.equal(filler.facts.audio?.durationMs, seconds * 1000);
			const path = paths.get(filler.source.objectKey);
			assert.ok(path);
			const decode = ["-v", "error", "-nostdin", "-threads", "1", "-i", path];
			const picture = await runMediaProcess("ffmpeg", [
				...decode,
				"-map",
				"0:v:0",
				"-pix_fmt",
				"yuv420p",
				"-f",
				"framehash",
				"-hash",
				"sha256",
				"-",
			]);
			const frames = picture.stdout
				.split("\n")
				.filter((line) => line.startsWith("0,"));
			const black = createHash("sha256")
				.update(Buffer.alloc(640 * 360, 16))
				.update(Buffer.alloc(640 * 180, 128))
				.digest("hex");
			assert.equal(frames.length, seconds * 24);
			assert.ok(frames.every((line) => line.trim().endsWith(black)));
			const sound = await runMediaProcess("ffmpeg", [
				...decode,
				"-map",
				"0:a:0",
				"-c:a",
				"pcm_s16le",
				"-t",
				String(seconds),
				"-f",
				"hash",
				"-hash",
				"sha256",
				"-",
			]);
			const silence = createHash("sha256")
				.update(Buffer.alloc(seconds * 48_000 * 2 * 2))
				.digest("hex");
			assert.equal(sound.stdout.trim(), `SHA256=${silence}`);
			console.log("verified black and silent cloud filler", {
				seconds,
				frames: frames.length,
				sha256: filler.sha256,
			});
		}
		await checkStoredSeed(directory, signal);
		const vfrPath = join(directory, "vfr.mp4");
		paths.set("vfr.mp4", vfrPath);
		await runMediaProcess(
			"ffmpeg",
			[
				"-v",
				"error",
				"-nostdin",
				"-f",
				"lavfi",
				"-i",
				"color=c=red:s=320x180:r=30:d=2",
				"-vf",
				// At 30 kHz both 1/30 s and 1040 ms are exact. A millisecond
				// clock rounds the last frame differently across FFmpeg builds.
				"settb=1/30000,setpts='if(eq(N,31),31200,PTS)'",
				"-fps_mode",
				"vfr",
				"-enc_time_base",
				"1/30000",
				"-video_track_timescale",
				"30000",
				"-threads",
				"1",
				"-g",
				"15",
				"-bf",
				"0",
				"-c:v",
				"libx264",
				"-movflags",
				"+faststart",
				vfrPath,
			],
			{ signal, timeoutMs: 30_000 },
		);
		const vfr = {
			key: "vfr",
			credentialId: randomUUID(),
			bucket: "synthetic",
			objectKey: "vfr.mp4",
		};
		const vfrFacts = await probeVodInputSources({
			browserFor,
			sources: [vfr],
			signal,
		});
		assert.deepEqual(vfrFacts[0]?.video?.frameRate, { num: 30, den: 1 });
		for (const outMs of [1034, 1041]) {
			const document = {
				schemaVersion: 2 as const,
				id: randomUUID(),
				audioEnabled: true,
				durationMs: outMs - 1016,
				videoClips: [clip("vfr", 0, 1016, outMs)],
				audioClips: [clip("a", 0, 0, outMs - 1016)],
			};
			const selectedFacts = [...facts, ...vfrFacts];
			assert.ok(getCloudTimelineRequirements(document, selectedFacts));
			const readStart = reads.length;
			const result = prepareVodInputCloudTimeline({
				browserFor,
				sources: [...sources, vfr],
				facts: selectedFacts,
				signal,
				directory,
				organizationId: randomUUID(),
				taskId: randomUUID(),
				attemptId: randomUUID(),
				request: {
					kind: "TIMELINE_PREPARE",
					mode: "CLOUD_CONCATENATION",
					probeId: randomUUID(),
					output: { credentialId: randomUUID(), bucket: "output", prefix: "" },
					document,
				},
			});
			if (outMs === 1034)
				await assert.rejects(result, { code: "TIMELINE_CLOUD_UNSUPPORTED" });
			else assert.deepEqual(await result, {});
			assert.deepEqual([...new Set(reads.slice(readStart))], ["vfr.mp4"]);
		}
		console.log(
			"verified 30 fps VFR source rejects [1016,1034) and admits [1016,1041) with the frame at 1040 ms",
		);
		const work = join(directory, "work");
		await mkdir(work);
		const prepared = await prepareVodInputTimeline({
			browserFor,
			sources,
			facts,
			signal,
			directory: work,
			organizationId: randomUUID(),
			taskId: randomUUID(),
			attemptId: randomUUID(),
			request: {
				kind: "TIMELINE_PREPARE",
				probeId: randomUUID(),
				output: {
					credentialId: "00000000-0000-4000-8000-000000000001",
					bucket: "output",
					prefix: "timeline/",
				},
				document: {
					schemaVersion: 2,
					id: randomUUID(),
					durationMs: 24000,
					audioEnabled: true,
					videoClips: [
						clip("a", 0, 0, 8000),
						clip("b", 8000, 0, 2000),
						clip("still", 10000, 0, 2000),
						clip("b", 12000, 2000, 6000),
						clip("a", 16000, 0, 8000),
					],
					audioClips: [
						clip("a", 0, 0, 8000),
						clip("b", 8000, 0, 8000),
						clip("a", 16000, 0, 8000),
					],
				},
			},
		});
		assert.equal(prepared.facts.video?.width, 960);
		assert.equal(prepared.facts.video?.height, 540);
		assert.deepEqual(prepared.facts.video?.frameRate, {
			num: 30000,
			den: 1001,
		});
		assert.ok(Math.abs(prepared.facts.durationMs - 24000) < 60);
		const path = paths.get(prepared.source.objectKey);
		assert.ok(path);
		assert.equal(
			createHash("sha256")
				.update(await readFile(path))
				.digest("hex"),
			prepared.sha256,
		);
		for (const [at, channel] of [
			[7.8, 0],
			[8.2, 2],
			[10.5, 1],
			[12.5, 2],
			[16.3, 0],
		] as const) {
			const frame = join(directory, `at-${at}.rgb`);
			await runMediaProcess("ffmpeg", [
				"-v",
				"error",
				"-ss",
				String(at),
				"-i",
				path,
				"-frames:v",
				"1",
				"-vf",
				"scale=1:1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				frame,
			]);
			const pixel = await readFile(frame);
			assert.ok(
				(pixel[channel] ?? -1) > 150,
				`expected picture at ${at}s: ${pixel.toString("hex")}`,
			);
		}
		// The middle still picture must keep the independently selected 880Hz audio, without silence or a swapped source.
		for (const [at, expected] of [
			[7, 440],
			[10.5, 880],
			[17, 440],
		] as const) {
			const audio = join(directory, `at-${at}.pcm`);
			await runMediaProcess("ffmpeg", [
				"-v",
				"error",
				"-ss",
				String(at),
				"-i",
				path,
				"-t",
				"0.2",
				"-vn",
				"-ac",
				"1",
				"-ar",
				"48000",
				"-f",
				"s16le",
				audio,
			]);
			const raw = await readFile(audio);
			const samples = Array.from({ length: raw.length / 2 }, (_, i) =>
				raw.readInt16LE(i * 2),
			);
			const energy = (hz: number) => {
				let re = 0,
					im = 0;
				samples.forEach((sample, index) => {
					re += sample * Math.cos((2 * Math.PI * hz * index) / 48000);
					im += sample * Math.sin((2 * Math.PI * hz * index) / 48000);
				});
				return re * re + im * im;
			};
			assert.ok(
				energy(expected) > 100 * energy(expected === 440 ? 880 : 440),
				`wrong audio at ${at}s`,
			);
		}
		// Sub-second edits must use one program clock, rather than adding one rounded frame per part.
		const shortDirectory = join(directory, "short-preview");
		await mkdir(shortDirectory);
		const shortDocument = {
			schemaVersion: 2 as const,
			id: randomUUID(),
			audioEnabled: false,
			durationMs: 13 * 117,
			videoClips: Array.from({ length: 13 }, (_, index) =>
				clip(index % 2 ? "b" : "a", index * 117, 0, 117),
			),
			audioClips: [],
		};
		const shortPreview = await renderVodInputPreview({
			browserFor,
			sources,
			facts,
			signal,
			directory: shortDirectory,
			request: {
				kind: "PREVIEW",
				probeId: randomUUID(),
				document: shortDocument,
				range: { startMs: 0, durationMs: shortDocument.durationMs },
			},
		});
		const shortPreparedDirectory = join(directory, "short-prepared");
		await mkdir(shortPreparedDirectory);
		const shortPrepared = await renderVodInputPreview({
			browserFor,
			sources,
			facts,
			signal,
			directory: shortPreparedDirectory,
			request: {
				kind: "TIMELINE_PREPARE",
				probeId: randomUUID(),
				document: shortDocument,
				output: {
					credentialId: "00000000-0000-4000-8000-000000000001",
					bucket: "output",
					prefix: "short",
				},
			},
		});
		for (const [name, path] of [
			["preview", shortPreview.path],
			["prepared", shortPrepared.path],
		] as const) {
			const frame = join(directory, `short-clock-${name}.rgb`);
			await runMediaProcess("ffmpeg", [
				"-v",
				"error",
				"-ss",
				"1.23",
				"-i",
				path,
				"-frames:v",
				"1",
				"-vf",
				"scale=1:1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				frame,
			]);
			const pixel = await readFile(frame);
			assert.ok(
				(pixel[0] ?? -1) > 150 && (pixel[2] ?? 256) < 50,
				`${name} cut 11 must remain red at 1.23s; per-part rounding must not show the earlier blue cut`,
			);
		}
		console.log(
			`verified prepared ${prepared.facts.video?.width}x${prepared.facts.video?.height} 30000/1001, 24s, 5V/3A, still and frequency-aligned audio; sha256=${prepared.sha256}`,
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

// Exercise the production S3 range checks against a loopback-only source.
async function checkStoredSeed(directory: string, signal: AbortSignal) {
	const bytes = await readFile(
		new URL("./fixtures/black-silence.mp4", import.meta.url),
	);
	const etag = '"pinned"',
		versionId = "active";
	let mismatch = false;
	const server = createServer((request, response) => {
		const identity = {
			ETag: mismatch ? '"changed"' : etag,
			"x-amz-version-id": versionId,
		};
		if (request.method === "HEAD") {
			response
				.writeHead(200, { ...identity, "Content-Length": bytes.length })
				.end();
			return;
		}
		const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
		const query = new URL(request.url ?? "/", "http://localhost").searchParams;
		if (
			!range ||
			request.headers["if-match"] !== etag ||
			query.get("versionId") !== versionId
		) {
			response.writeHead(412).end();
			return;
		}
		const start = Number(range[1]),
			end = Number(range[2]);
		response
			.writeHead(206, {
				...identity,
				"Content-Length": end - start + 1,
				"Content-Range": `bytes ${start}-${end}/${bytes.length}`,
			})
			.end(bytes.subarray(start, end + 1));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const browserFor = async () =>
			createS3Browser({
				credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
				region: "us-east-1",
				endpoint: `http://127.0.0.1:${address.port}`,
				readTimeoutMs: 5000,
			});
		const sources = [
			{
				key: "av",
				credentialId: randomUUID(),
				bucket: "synthetic",
				objectKey: "seed.mp4",
			},
		];
		const facts = await probeVodInputSources({ browserFor, sources, signal });
		const clip = (startMs: number, inMs: number, durationMs: number) => ({
			id: randomUUID(),
			sourceKey: "av",
			startMs,
			inMs,
			outMs: inMs + durationMs,
		});
		const prepare = () =>
			prepareVodInputCloudTimeline({
				directory,
				signal,
				browserFor,
				sources,
				facts,
				organizationId: randomUUID(),
				taskId: randomUUID(),
				attemptId: randomUUID(),
				request: {
					kind: "TIMELINE_PREPARE",
					mode: "CLOUD_CONCATENATION",
					probeId: randomUUID(),
					output: { credentialId: randomUUID(), bucket: "unused", prefix: "" },
					document: {
						schemaVersion: 2,
						id: randomUUID(),
						audioEnabled: true,
						durationMs: 1000,
						videoClips: [clip(0, 2000, 500), clip(500, 8000, 500)],
						audioClips: [clip(0, 0, 1000)],
					},
				},
			});
		assert.deepEqual(await prepare(), {});
		mismatch = true;
		await assert.rejects(prepare(), { code: "SOURCE_CHANGED" });
		console.log(
			"verified two selected H.264 trims through pinned S3 ranges and rejected a mismatched ETag",
		);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
