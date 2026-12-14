/** Offline acceptance fixture. Run with the pinned FFmpeg tools in an isolated Linux container. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { FILE_QC_STRUCTURAL_PROBE_BYTES } from "../../../apps/worker/src/file-qc/quality-work";
import { createLocalVmafResources } from "../../../apps/worker/src/vmaf/local-resources";
import { createVodRangeBridge } from "../../../apps/worker/src/vod-input-preview/range-bridge";
import { mayAcceptFileQcAcquisitionEvidence } from "../../../packages/core/src/file-qc/acquisition-policy";
import { createBrowserForCredential } from "../../../packages/storage/src/factory";
import { fileQcStorageNamespace } from "../../../packages/storage/src/file-qc-namespace";
import {
	evaluateSampledFieldOrder,
	isSampledWindow,
	SAMPLED_MAX_FRAMES,
	type SampledFieldOrder,
	type SampledWindow,
} from "./sampled-field-order";

const MIB = 1024 ** 2;
const maxBytes = 32 * MIB;
const maxRequestBytes = 4 * MIB;
const maxRequests = 128;
const toolVersion = "n8.1.3-34-ga35157abb9-fileqc14-lgpl1";
const exec = promisify(execFile);
const resources = createLocalVmafResources();

function safeNatural(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function flag(value: unknown): boolean | null {
	if (value === 0) return false;
	if (value === 1) return true;
	return null;
}

function parseSampledProbe(raw: string, window: SampledWindow) {
	const parsed = JSON.parse(raw) as {
		program_version?: { version?: unknown };
		format?: { format_name?: unknown; start_time?: unknown };
		streams?: Record<string, unknown>[];
		frames?: Record<string, unknown>[];
	};
	assert.equal(parsed.program_version?.version, toolVersion);
	const formatName = parsed.format?.format_name;
	assert(typeof formatName === "string" && formatName.split(",")[0] === "mov");
	assert.equal(parsed.format?.start_time, "0.000000");
	assert.equal(parsed.streams?.length, 1);
	const stream = parsed.streams?.[0];
	assert(stream);
	assert.equal(stream.codec_type, "video");
	assert.equal(stream.codec_name, "h264");
	assert.equal(stream.start_pts, 0);
	const streamIndex = safeNatural(stream.index);
	assert(streamIndex !== null);
	const { frames } = parsed;
	assert(frames && frames.length <= SAMPLED_MAX_FRAMES);
	assert(frames.every((frame) => frame.stream_index === streamIndex));
	const timeBase = /^(\d+)\/(\d+)$/.exec(String(stream.time_base ?? ""));
	assert(timeBase);
	const result = evaluateSampledFieldOrder({
		window,
		timeBase: { num: Number(timeBase[1]), den: Number(timeBase[2]) },
		frames: frames.map((frame) => ({
			pts: safeNatural(frame.pts),
			interlaced: flag(frame.interlaced_frame),
			topFieldFirst: flag(frame.top_field_first),
		})),
	});
	assert(result);
	return {
		...result,
		method: "DECODED_FRAME_FLAGS" as const,
		streamIndex,
		decodedCandidates: frames.length,
		ffprobeVersion: toolVersion,
	};
}

async function sample(
	loopbackUrl: string,
	window: SampledWindow,
	signal: AbortSignal,
) {
	assert(isSampledWindow(window));
	assert.match(loopbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/\d+$/u);
	const seconds = `${Math.floor(window.startMs / 1_000)}.${String(window.startMs % 1_000).padStart(3, "0")}`;
	const { stdout, stderr } = await exec(
		"/usr/bin/prlimit",
		[
			"--as=402653184",
			"--",
			"/usr/local/bin/ffprobe",
			"-v",
			"error",
			"-threads",
			"1",
			"-protocol_whitelist",
			"http,tcp",
			"-http_proxy",
			"",
			"-format_whitelist",
			"mov",
			"-max_alloc",
			"67108864",
			"-rw_timeout",
			"15000000",
			"-probesize",
			"8388608",
			"-analyzeduration",
			"5000000",
			"-enable_drefs",
			"0",
			"-use_absolute_path",
			"0",
			"-of",
			"json",
			"-select_streams",
			"V:0",
			"-read_intervals",
			`${seconds}%+#${SAMPLED_MAX_FRAMES}`,
			"-show_program_version",
			"-show_format",
			"-show_streams",
			"-show_frames",
			"-show_entries",
			"program_version=version:format=format_name,start_time:stream=index,codec_name,codec_type,time_base,start_pts:frame=stream_index,pts,interlaced_frame,top_field_first",
			loopbackUrl,
		],
		{ signal, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 4 * MIB },
	);
	assert.equal(stderr.trim(), "");
	return parseSampledProbe(stdout, window);
}

async function makeFixture(
	path: string,
	order: SampledFieldOrder,
	gop: number,
) {
	const interlaced = order !== "PROGRESSIVE";
	await exec(
		process.env.FFMPEG_PATH ?? "/usr/local/bin/ffmpeg",
		[
			"-hide_banner",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			`testsrc2=s=320x${interlaced ? 90 : 180}:r=${interlaced ? 50 : 25}:d=6`,
			...(interlaced
				? [
						"-vf",
						`weave=first_field=${order === "TFF" ? "top" : "bottom"},setfield=${order.toLowerCase()}`,
						"-flags",
						"+ilme+ildct",
					]
				: []),
			"-c:v",
			"h264_nvenc",
			"-threads:v",
			"1",
			"-pix_fmt",
			"yuv420p",
			"-preset",
			"p5",
			"-g",
			String(gop),
			"-bf",
			"0",
			"-rc-lookahead",
			"0",
			"-video_track_timescale",
			"90000",
			path,
		],
		{ timeout: 15_000, killSignal: "SIGKILL", maxBuffer: MIB },
	);
}

async function withFreeAtom(path: string, output: string) {
	// Insert a sparse top-level free atom immediately before the existing terminal moov atom.
	// The sample offsets in mdat stay intact.
	const bytes = await readFile(path);
	let offset = 0;
	while (offset + 8 < bytes.length) {
		const length = bytes.readUInt32BE(offset);
		assert(length >= 8 && offset + length <= bytes.length);
		if (bytes.toString("ascii", offset + 4, offset + 8) === "moov") break;
		offset += length;
	}
	assert.equal(bytes.toString("ascii", offset + 4, offset + 8), "moov");
	assert.equal(offset + bytes.readUInt32BE(offset), bytes.length);
	const spacer = 96 * MIB;
	const header = Buffer.alloc(8);
	header.writeUInt32BE(spacer);
	header.write("free", 4, "ascii");
	const file = await open(output, "wx", 0o600);
	try {
		await file.write(bytes.subarray(0, offset));
		await file.write(header);
		const tail = bytes.subarray(offset);
		await file.write(tail, 0, tail.length, offset + spacer);
	} finally {
		await file.close();
	}
}

type Range = { start: number; end: number };
const directory = await mkdtemp(join(tmpdir(), "file-qc-sampled-"));
const fixtures = new Map<
	string,
	{
		path: string;
		size: number;
		etag: string;
		versionId: string;
		requests: Range[];
	}
>();
let fixtureError: unknown;
let staleVersionReads = 0;
const storage = createServer((request, response) => {
	try {
		const url = new URL(request.url ?? "", "http://127.0.0.1");
		const entry = fixtures.get(url.pathname);
		assert(entry);
		assert.equal(request.method, "GET");
		const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
		assert(range, "A request for the whole object is forbidden");
		const start = Number(range[1]);
		const end = Number(range[2]);
		const length = end - start + 1;
		assert(Number.isSafeInteger(start) && Number.isSafeInteger(end));
		assert(start <= end && end < entry.size && length <= maxRequestBytes);
		if (
			request.headers["if-match"] !== entry.etag ||
			url.searchParams.get("versionId") !== entry.versionId
		) {
			staleVersionReads++;
			response.writeHead(412).end();
			return;
		}
		entry.requests.push({ start, end });
		response.writeHead(206, {
			"Accept-Ranges": "bytes",
			"Content-Length": length,
			"Content-Range": `bytes ${start}-${end}/${entry.size}`,
			"Content-Type": "application/octet-stream",
			ETag: entry.etag,
			"x-amz-version-id": entry.versionId,
		});
		void pipeline(createReadStream(entry.path, { start, end }), response).catch(
			(error) => {
				if (
					error.code !== "ERR_STREAM_PREMATURE_CLOSE" &&
					error.code !== "ECONNRESET"
				)
					fixtureError ??= error;
			},
		);
	} catch (error) {
		fixtureError ??= error;
		response.writeHead(500).end();
	}
});

try {
	storage.listen(0, "127.0.0.1");
	await once(storage, "listening");
	const address = storage.address();
	assert(address && typeof address !== "string");
	const credential = {
		provider: "GENERIC_S3" as const,
		config: {
			host: "127.0.0.1",
			port: address.port,
			ssl: false,
			accessStyle: "PATH",
		},
		secret: { accessKeyId: "fixture", secretAccessKey: "fixture" },
	};
	const namespaceId = fileQcStorageNamespace(credential);
	const cases = [
		{ key: "progressive.mp4", order: "PROGRESSIVE", gop: 25 },
		{ key: "tff.mov", order: "TFF", gop: 25 },
		{ key: "bff.mov", order: "BFF", gop: 25 },
		{ key: "long-gop.mov", order: "PROGRESSIVE", gop: 150 },
		{ key: "sparse-tff.mov", order: "TFF", gop: 25 },
	] as const;
	for (const { key, order, gop } of cases) {
		const path = join(directory, key);
		if (key === "sparse-tff.mov")
			await withFreeAtom(join(directory, "tff.mov"), path);
		else await makeFixture(path, order, gop);
		fixtures.set(`/media/${key}`, {
			path,
			size: (await stat(path)).size,
			etag: `"${key}-fixture"`,
			versionId: "fixture-version-1",
			requests: [],
		});
	}

	const window = { startMs: 3_200, endMs: 4_000 };
	async function read(key: (typeof cases)[number]["key"], stale = false) {
		const source = fixtures.get(`/media/${key}`);
		assert(source);
		const identity = {
			size: source.size,
			etag: source.etag,
			versionId: source.versionId,
		};
		if (stale) identity.etag = '"previous-version-fixture"';
		let bytesTransferred = 0;
		let requests = 0;
		const report = await resources.runCpuWork(
			FILE_QC_STRUCTURAL_PROBE_BYTES,
			AbortSignal.timeout(60_000),
			async (signal) => {
				const bridge = await createVodRangeBridge({
					sources: [
						{
							source: {
								key,
								credentialId: "fixture",
								bucket: "media",
								objectKey: key,
							},
							identity,
						},
					],
					browserFor: async () =>
						createBrowserForCredential(credential, {
							endpointAllowlist: ["127.0.0.1"],
							readTimeoutMs: 15_000,
						}),
					signal,
					maxBytes,
					maxRequestBytes,
					maxRequests,
					verifyRangeResponse: true,
				});
				try {
					const result = await sample(bridge.urlFor(key), window, signal);
					assert(bridge.bytesRead > 0);
					bytesTransferred = bridge.bytesRead;
					requests = bridge.requestCount;
					return result;
				} finally {
					await bridge.close();
					bridge.throwIfFailed();
				}
			},
		);
		if (fixtureError) throw fixtureError;
		return {
			mode: "SAMPLED_RANGE" as const,
			report,
			namespaceId,
			identity,
			bytesTransferred,
			requests,
		};
	}

	let firstTff: Awaited<ReturnType<typeof read>>["report"] | undefined;
	for (const { key, order, gop } of cases) {
		const source = fixtures.get(`/media/${key}`);
		assert(source);
		const receipt = await read(key);
		const { report } = receipt;
		assert.deepEqual(report.timeBase, { num: 1, den: 90_000 });
		assert.equal(report.scope, "SAMPLED");
		assert.equal(report.decodedCandidates, SAMPLED_MAX_FRAMES);
		assert.equal(receipt.requests, source.requests.length);
		assert(receipt.requests <= maxRequests);
		const bytesRequested = source.requests.reduce(
			(total, { start, end }) => total + end - start + 1,
			0,
		);
		assert(
			receipt.bytesTransferred <= bytesRequested && bytesRequested <= maxBytes,
		);
		assert.deepEqual(
			report.observations,
			gop === 150
				? []
				: Array.from({ length: 20 }, (_, index) => ({
						pts: 288_000 + index * 3_600,
						fieldOrder: order,
					})),
		);
		assert.equal(
			mayAcceptFileQcAcquisitionEvidence({
				required: "FULL",
				receipt: {
					scope: report.scope,
					completed: true,
					matchesSource: true,
					mandatoryFactsMeasured: true,
				},
			}),
			false,
		);
		assert(
			!("sha256" in receipt) &&
				!("verdict" in receipt) &&
				!("target" in receipt),
		);
		if (key === "tff.mov") firstTff = report;
		if (key === "sparse-tff.mov") {
			assert.deepEqual(report, firstTff);
			assert(bytesRequested < source.size);
		}
		console.log(
			JSON.stringify({
				key,
				bytesRequested,
				...receipt,
				report: {
					...report,
					observations: report.observations.length,
					first: report.observations.at(0) ?? null,
					last: report.observations.at(-1) ?? null,
				},
			}),
		);
	}
	await assert.rejects(read("tff.mov", true), { code: "SOURCE_CHANGED" });
	assert(staleVersionReads > 0);
	console.log(
		"Five sampled File QC fixtures passed; stale object evidence rejected",
	);
} finally {
	storage.closeAllConnections();
	await new Promise<void>((done) => storage.close(() => done()));
	await rm(directory, { force: true, recursive: true });
}
