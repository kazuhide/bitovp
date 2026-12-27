import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { resolveAvcHardware } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import type { ObjectStorageBrowser, StorageObject } from "@bitovp/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessRunner } from "../feeder/supervisor";
import type { ResolvedCredential } from "../orchestrator/executor";
import {
	alignWithFallback,
	type CaptureWindow,
	captureWindowMismatches,
	createLiveVmafProcessor,
	type LiveVmafProcessorDeps,
	spliceDistortedInput,
	windowFromNow,
} from "./live-processor";
import { liveSourceFixture } from "./live-source-fixture";
import {
	createLocalVmafResources,
	type LocalVmafResources,
} from "./local-resources";
import { createResourceAdmission } from "./resource-admission";
import type { LocalResourcePlan } from "./resource-plan";
import type { FrameStats } from "./signatures";

/**
 * Live VMAF processor units run WITHOUT ffmpeg/storage: the injected runner
 * returns canned signalstats stdout for the signature passes and writes a
 * canned libvmaf JSON for the score pass; a fake browser scripts the segment
 * listing + bytes; a fake prisma holds rows in memory. Mirrors the VOD
 * processor + feeder test style.
 */

const VMAF_JOB_ID = "00000000-0000-4000-8000-0000000000b1";
const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c1";
const FEEDER_ID = "00000000-0000-4000-8000-0000000000f1";
const SRC_CRED = "00000000-0000-4000-8000-000000000001";
const OUT_CRED = "00000000-0000-4000-8000-000000000002";

/** A minimal one-video-rendition pseudo-live plan (fMP4). */
function livePlan(presetConfiguration?: string): Record<string, unknown> {
	return {
		planVersion: 1,
		name: "live-vmaf-test",
		bitmovin: { cloudRegion: "AUTO", encoderVersion: "STABLE" },
		liveInput: { key: "main", kind: "RTMP" },
		outputs: [
			{
				key: "origin",
				kind: "S3",
				credentialId: OUT_CRED,
				bucket: "out-bucket",
				name: "Out",
			},
		],
		ingest: [{ key: "video", inputPath: "live", position: 0 }],
		renditions: [
			{
				key: "v1080",
				codec: "H264",
				ingestKey: "video",
				height: 1080,
				bitrate: 4500000,
				...(presetConfiguration ? { presetConfiguration } : {}),
			},
		],
		muxings: [
			{
				key: "v1080",
				kind: "FMP4",
				streamKey: "v1080",
				segmentLength: 6,
				segmentNaming: "segment_%number%.m4s",
				initSegmentName: "init.mp4",
				destination: { outputKey: "origin", path: "out/v1080" },
			},
		],
		liveManifests: [
			{
				key: "hls",
				kind: "HLS",
				manifestName: "s.m3u8",
				name: "HLS",
				destination: { outputKey: "origin", path: "out" },
			},
		],
		start: { streamKey: "abcde" },
	};
}

/** Canned signalstats stdout: one complete block per signature value. */
function signalstats(values: number[]): string {
	return `${values
		.map(
			(v, i) =>
				`frame:${i} pts:${i} pts_time:${i / 30}\nlavfi.signalstats.YAVG=${v}\nlavfi.signalstats.YDIF=0`,
		)
		.join("\n")}\n`;
}

/** Canned libvmaf JSON for the given scores. */
function vmafJson(scores: number[]): string {
	return JSON.stringify({
		frames: scores.map((vmaf, i) => ({ frameNum: i, metrics: { vmaf } })),
		pooled_metrics: {
			vmaf: {
				min: Math.min(...scores),
				max: Math.max(...scores),
				mean: scores.reduce((a, b) => a + b, 0) / scores.length,
				harmonic_mean: scores.reduce((a, b) => a + b, 0) / scores.length,
			},
		},
	});
}

function logPathFromArgv(argv: string[]): string | undefined {
	const fc = argv[argv.indexOf("-filter_complex") + 1] ?? "";
	return fc.match(/log_path=([^:]+)/)?.[1];
}

function outputTime(admittedAt: Date, secondsBefore: number) {
	return new Date(admittedAt.getTime() - secondsBefore * 1000).toISOString();
}

function obj(key: string, lastModified?: string): StorageObject {
	return {
		key,
		size: Buffer.byteLength(`bytes:${key}`),
		etag: "fixture",
		...(lastModified ? { lastModified } : {}),
	};
}

type Row = Record<string, unknown>;

function setup(
	opts: {
		job?: Row;
		localResources?: LocalVmafResources;
		resolveLocalResources?: LiveVmafProcessorDeps["resolveLocalResources"];
		channel?: Row | null;
		feeder?: Row | null;
		plan?: Record<string, unknown> | null;
		sourceSig?: number[];
		distortedSig?: number[];
		clockedSegmentFrames?: number;
		vmafScores?: number[];
		ffmpegScoreExit?: number;
		/** Reference source W×H the canned ffprobe reports (default 1920×1080). */
		sourceSize?: [number, number];
		/** Non-zero ⇒ the source ffprobe fails (geometry unavailable). */
		ffprobeExit?: number;
		/**
		 * the container period the canned ffprobe reports, in frames
		 * at 30 fps (default: the source signature's length — a hole-free loop).
		 */
		probeFrames?: number;
		/**
		 * the canned decode of the reproduced push (default: three
		 * plays of `sourceSig`). A longer canned decode lets the period
		 * estimator run — it needs `2·(probeFrames + 60)` frames at 30 fps.
		 */
		pushedSig?: number[];
		/**  follow-up: the feeder row's `loopProfile` (a normalized push). */
		loopProfile?: Row;
		/**  follow-up: place `<spoolDir>/<FEEDER_ID>.loop.mp4` and pass the spool dir. */
		spoolLoop?: boolean;
		/**  follow-up: the frame count the loop's probe reports (default: the profile's). */
		loopProbeFrames?: number;
		now?: string;
		/**
		 * An INJECTED advancing clock : successive `deps.now` calls
		 * return successive values, the last held once the queue drains. Models the
		 * wall-clock drift over a long multi-rendition download/score WITHOUT a
		 * real-time race — the fixed processor reads it ONCE, so only the first
		 * value is consumed and every rendition shares that window.
		 */
		nowValues?: string[];
		resolveModelPath?: (model: string) => string | undefined;
		/** libvmaf `n_subsample` — applied to the command AND recorded in params. */
		subsample?: number;
		/** #155: the latest run the capture resolves (null/absent = never-run). */
		run?: { id: string; seq: number; outputPrefix: string } | null;
		/** review-284 m4: runs served by id for the PINNED-run read. */
		runById?: Record<string, { id: string; seq: number; outputPrefix: string }>;
		/** Where the fixture segment objects live (defaults from `run`). */
		segDir?: string;
	} = {},
) {
	const plan = opts.plan === undefined ? livePlan() : opts.plan;
	const pinned = Object.values(opts.runById ?? {})[0] ?? opts.run;
	const fixture = liveSourceFixture({
		plan,
		bytes: Buffer.from("bytes:src/loop.mp4"),
		...(pinned ? { run: pinned } : {}),
		...(opts.loopProfile ? { loopProfile: opts.loopProfile } : {}),
		...(opts.feeder?.protocol === "SRT_CALLER"
			? { protocol: "SRT_CALLER" }
			: {}),
	});
	const job: Row = {
		id: VMAF_JOB_ID,
		mode: "LIVE",
		model: "vmaf_v0.6.1",
		status: "PENDING",
		error: null,
		...fixture.job,
		...opts.job,
	};
	const channel = opts.channel === undefined ? fixture.channel : opts.channel;
	const feeder = opts.feeder === null ? null : fixture.feeder;
	const attempts: Row[] = [fixture.attempt];
	const sessions: Row[] = feeder ? [feeder] : [];
	const results: Row[] = [];
	const vmafJob = {
		findUnique: vi.fn(async (): Promise<Row | null> => ({ ...job })),
		updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
			const statusOk =
				where.status === undefined || where.status === job.status;
			if (where.id === job.id && statusOk) {
				Object.assign(job, data);
				return { count: 1 };
			}
			return { count: 0 };
		}),
		update: vi.fn(async ({ data }: { data: Row }) => {
			Object.assign(job, data);
			return { ...job };
		}),
	};
	const vmafResult = {
		create: vi.fn(async ({ data }: { data: Row }) => {
			results.push(data);
			return { id: `r${results.length}`, ...data };
		}),
	};
	const liveChannel = {
		findUnique: vi.fn(async () => (channel ? { ...channel } : null)),
	};
	const feederSession = {
		findMany: vi.fn(
			async ({
				where,
			}: {
				where: {
					liveChannelId: string;
					organizationId: string;
					OR: { liveChannelRunId: string | null }[];
				};
			}) =>
				sessions.filter(
					(row) =>
						row.organizationId === where.organizationId &&
						row.liveChannelId === where.liveChannelId &&
						where.OR.some(
							(candidate) =>
								row.liveChannelRunId === candidate.liveChannelRunId,
						),
				),
		),
	};
	const feederPushAttempt = {
		findMany: vi.fn(
			async ({ where }: { where: { organizationId: string; OR: Row[] } }) =>
				attempts.filter(
					(row) =>
						row.organizationId === where.organizationId &&
						where.OR.some(
							(candidate) =>
								candidate.liveChannelRunId === row.liveChannelRunId ||
								candidate.feederSessionId === row.feederSessionId,
						),
				),
		),
	};
	const liveChannelRun = {
		findFirst: vi.fn(async () => opts.run ?? null),
		findUnique: vi.fn(async ({ where }: { where: Row }) =>
			where.id === fixture.run.id &&
			where.liveChannelId === CHANNEL_ID &&
			where.organizationId === fixture.run.organizationId
				? { ...fixture.run }
				: null,
		),
	};
	const prisma = {
		credential: fixture.credential,
		vmafJob,
		vmafResult,
		liveChannel,
		feederSession,
		feederPushAttempt,
		liveChannelRun,
	} as unknown as AppPrismaClient;

	const sourceSig = opts.sourceSig ?? [10, 20, 30, 40, 50, 60, 70, 80];
	const distortedSig = opts.distortedSig ?? [30, 40, 50, 60, 70, 80, 10, 20];
	const perSegment = opts.clockedSegmentFrames ?? distortedSig.length;
	const vmafScores = opts.vmafScores ?? [97, 98, 96, 99, 95];
	const calls: string[][] = [];
	const runner: ProcessRunner = {
		spawn: vi.fn(() => {
			throw new Error("spawn not used");
		}),
		run: vi.fn(async (_bin: string, argv: string[]) => {
			calls.push(argv);
			const dest = argv.at(-1);
			if (dest?.includes("/aligned-") && dest.endsWith(".nut"))
				await writeFile(dest, "measured-aligned-clip");
			const joined = argv.join(" ");
			if (opts.clockedSegmentFrames && joined.includes("-show_frames")) {
				return {
					code: 0,
					stderr: "",
					stdout: JSON.stringify({
						frames: distortedSig.map((_, i) => ({
							pts_time: String(i / 30),
							duration_time: String(1 / 30),
							pkt_pos: String(
								Buffer.byteLength("bytes:out/v1080/init.mp4") +
									Math.floor(i / perSegment) *
										Buffer.byteLength("bytes:out/v1080/segment_1.m4s") +
									(i % perSegment),
							),
						})),
					}),
				};
			}
			// ffprobe on the downloaded source → the reference geometry the
			// distorted side is conformed to (HIGH-1). Canned 1080p30 unless the
			// test asks for another source size.
			if (joined.includes("-f hash") && joined.includes("loop.mp4"))
				return { code: 0, stdout: `SHA256=${"c".repeat(64)}\n`, stderr: "" };
			if (joined.includes("-show_streams") && joined.includes("loop.mp4")) {
				//  follow-up: the reference LOOP's probe — the frame count the
				// feeder's profile must be reproduced by, at the profile's fps.
				const [width, height] = opts.sourceSize ?? [1920, 1080];
				const frames =
					opts.loopProbeFrames ??
					(opts.loopProfile?.frames as number | undefined) ??
					sourceSig.length;
				const seconds = frames / 30;
				return {
					code: 0,
					stdout: JSON.stringify({
						format: { start_time: "0.000000", duration: seconds.toFixed(6) },
						streams: [
							{
								codec_type: "video",
								codec_name: "h264",
								width,
								height,
								r_frame_rate: "30/1",
								avg_frame_rate: "30/1",
								start_time: "0.000000",
								duration: seconds.toFixed(6),
								nb_frames: String(frames),
							},
						],
					}),
					stderr: "",
				};
			}
			// the loop rebuild (feeder/command.ts `buildNormalizeCommand`) → exit 0
			if (joined.includes("-vf fps=") && joined.includes("loop.mp4")) {
				return { code: 0, stdout: "", stderr: "" };
			}
			if (joined.includes("-show_streams")) {
				const [width, height] = opts.sourceSize ?? [1920, 1080];
				const periodSec = (opts.probeFrames ?? sourceSig.length) / 30;
				return {
					code: opts.ffprobeExit ?? 0,
					stdout:
						(opts.ffprobeExit ?? 0) === 0
							? JSON.stringify({
									format: { duration: periodSec.toFixed(6) },
									streams: [
										{
											codec_type: "video",
											...(opts.localResources
												? { codec_name: "h264", pix_fmt: "yuv420p" }
												: {}),
											width,
											height,
											r_frame_rate: "30/1",
											start_time: "0.000000",
											duration: periodSec.toFixed(6),
										},
									],
								})
							: "",
					stderr: opts.ffprobeExit ? "ffprobe: no such file\n" : "",
				};
			}
			// libvmaf score pass → write the canned JSON to its log path.
			if (joined.includes("-filter_complex") && joined.includes("libvmaf")) {
				const logPath = logPathFromArgv(argv);
				if (logPath && (opts.ffmpegScoreExit ?? 0) === 0) {
					await writeFile(logPath, vmafJson(vmafScores));
				}
				return {
					code: opts.ffmpegScoreExit ?? 0,
					stdout: "",
					stderr: opts.ffmpegScoreExit
						? "libvmaf [error]: model load failed\n"
						: "",
				};
			}
			// signalstats passes: distinguish source vs distorted by the input.
			if (joined.includes("signalstats")) {
				// : the ring comes from the reproduced push (three plays
				// of the canned source signature, the second of which is the ring).
				if (joined.includes("pushed.ts")) {
					return {
						code: 0,
						stdout: signalstats(
							opts.pushedSig ?? [...sourceSig, ...sourceSig, ...sourceSig],
						),
						stderr: "",
					};
				}
				return { code: 0, stdout: signalstats(distortedSig), stderr: "" };
			}
			// : the only `-stream_loop` run left is the push reproduction
			// (`-c copy -f mpegts`); signalstats over `pushed.ts` is answered
			// above, so this branch just lets the copy succeed.
			if (joined.includes("-stream_loop")) {
				return { code: 0, stdout: "", stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		}),
	};

	const resolveCredential = vi.fn(
		async (id: string): Promise<ResolvedCredential & { updatedAt?: Date }> => ({
			...(id === OUT_CRED
				? fixture.output
				: { provider: "AWS_S3", config: { region: "us-east-1" } }),
			secret: { accessKeyId: `ak-${id}`, secretAccessKey: `sk-${id}` },
		}),
	);

	// #155: when a run with a prefix is served, the encoder "wrote" under the
	// run's subtree — the fixture objects live where the capture must look.
	const segDir =
		opts.segDir ??
		(opts.run?.outputPrefix ? `${opts.run.outputPrefix}/v1080` : "out/v1080");
	const listed: StorageObject[] = [
		obj(`${segDir}/init.mp4`, outputTime(fixture.job.createdAt, 60)),
		obj(`${segDir}/segment_1.m4s`, outputTime(fixture.job.createdAt, 20)),
		obj(`${segDir}/segment_2.m4s`, outputTime(fixture.job.createdAt, 10)),
	];
	if (opts.clockedSegmentFrames) {
		listed.splice(1);
		for (let i = 0; i < distortedSig.length / perSegment; i++)
			listed.push(
				obj(
					`${segDir}/segment_${i + 1}.m4s`,
					outputTime(fixture.job.createdAt, 20 - i),
				),
			);
	}
	const manifest = Buffer.from(
		[
			"#EXTM3U",
			'#EXT-X-MAP:URI="v1080/init.mp4"',
			`#EXT-X-PROGRAM-DATE-TIME:${outputTime(fixture.job.createdAt, 21)}`,
			...listed
				.slice(1)
				.flatMap((object) => [
					`#EXTINF:${perSegment / 30},`,
					object.key.replace(/^out\//, ""),
				]),
		].join("\n"),
	);
	const getObject = vi.fn(async ({ key }: { key: string }) =>
		Readable.from([
			key.endsWith(".m3u8") ? manifest : Buffer.from(`bytes:${key}`),
		]),
	);
	const browser: ObjectStorageBrowser = {
		listBuckets: vi.fn(async () => ["b"]),
		headObject: async ({ key }) => {
			if (key.endsWith(".m3u8")) {
				if (!opts.clockedSegmentFrames) throw Error("No program clock");
				return { size: manifest.length, etag: "manifest" };
			}
			return obj(key);
		},
		listObjects: vi.fn(async () => ({
			prefixes: [],
			objects: listed,
		})),
		getObject,
		dispose: vi.fn(),
	};

	// Injected clock. With `nowValues` it advances (successive values, last held)
	// so a per-target re-derivation would DRIFT; the fixed processor calls it once
	// and only the first value is consumed. Exposed so a test can assert the call
	// count .
	const nowQueue = [...(opts.nowValues ?? [])];
	const nowFn = vi.fn((): string => {
		if (nowQueue.length === 0) {
			return opts.now ?? new Date().toISOString();
		}
		return nowQueue.length > 1
			? (nowQueue.shift() as string)
			: (nowQueue[0] as string);
	});

	const spoolDir = join(workDir, "spool");
	if (opts.spoolLoop) {
		mkdirSync(spoolDir, { recursive: true });
		writeFileSync(join(spoolDir, `${FEEDER_ID}.loop.mp4`), "loop-bytes");
	}
	const deps: LiveVmafProcessorDeps = {
		prisma,
		...(opts.localResources ? { localResources: opts.localResources } : {}),
		...(opts.resolveLocalResources
			? { resolveLocalResources: opts.resolveLocalResources }
			: {}),
		resolveCredential,
		runner,
		ffmpegPath: "ffmpeg",
		ffprobePath: "ffprobe",
		workDir,
		...(opts.spoolLoop ? { spoolDir } : {}),
		now: nowFn,
		makeBrowser: () => browser,
		...(opts.resolveModelPath
			? { resolveModelPath: opts.resolveModelPath }
			: {}),
		...(opts.subsample !== undefined ? { subsample: opts.subsample } : {}),
	};

	return {
		processor: createLiveVmafProcessor(deps),
		fixture,
		sessions,
		attempts,
		liveChannelRun,
		getObject,
		job,
		results,
		runner,
		calls,
		browser,
		resolveCredential,
		vmafJob,
		nowFn,
	};
}

let workDir: string;
beforeEach(() => {
	workDir = mkdtempSync(join(tmpdir(), "live-vmaf-test-"));
});
afterEach(() => {
	rmSync(workDir, { recursive: true, force: true });
});

describe("live reference admission across a queue delay", () => {
	const runA = {
		id: "cafebabe-0000-4000-8000-000000000000",
		seq: 2,
		outputPrefix: "out/runs/2-cafebabe",
	};
	const runB = {
		id: "beefface-0000-4000-8000-000000000000",
		seq: 3,
		outputPrefix: "out/runs/3-beefface",
	};
	const job = { vmafJobId: VMAF_JOB_ID };
	for (const state of ["DOWNLOADING", "PUSHING", "STOPPED"]) {
		it.each([
			"before dequeue",
			"during source GET",
			"on retry",
		])(`keeps only A when B is ${state} %s`, async (when) => {
			const t = setup({
				runById: { [runA.id]: runA },
				run: runB,
				segDir: `${runA.outputPrefix}/v1080`,
			});
			function changeAiring() {
				t.fixture.stop();
				Object.assign(t.fixture.channel, {
					bitmovinEncodingId: "encoder-B",
					encoderIp: "203.0.113.99",
					streamKey: "after-key",
				});
				const b = {
					...t.fixture.feeder,
					id: "00000000-0000-4000-8000-0000000000f3",
					liveChannelRunId: runB.id,
					status: state,
					sourceKey: "src/other.mp4",
					sourceVersionId: "B-version",
					sourceSha256: "b".repeat(64),
				};
				t.sessions.unshift(b);
				if (state !== "DOWNLOADING")
					t.attempts.unshift({
						...t.fixture.attempt,
						id: "00000000-0000-4000-8000-0000000000f4",
						feederSessionId: b.id,
						liveChannelRunId: runB.id,
						sourceSha256: b.sourceSha256,
					});
			}
			if (when === "during source GET") {
				t.getObject.mockImplementationOnce(async ({ key }) => {
					changeAiring();
					return Readable.from([Buffer.from(`bytes:${key}`)]);
				});
			} else {
				if (when === "on retry") {
					t.getObject.mockRejectedValueOnce(new Error("storage unavailable"));
					await expect(t.processor.process(job)).rejects.toThrow(
						/exact feeder source version/,
					);
					expect(t.results).toHaveLength(0);
					t.job.status = "PENDING";
				}
				changeAiring();
			}
			expect(await t.processor.process(job)).toMatchObject({
				status: "FINISHED",
				results: 1,
			});
			expect(await t.processor.process(job)).toMatchObject({
				status: "FINISHED",
				results: 0,
			});
			expect(t.results).toHaveLength(1);
			expect(t.results[0]?.provenance).toMatchObject({
				liveSource: t.fixture.job.params.liveSource,
				reference: { key: "src/loop.mp4", pinned: true },
			});
			expect(t.liveChannelRun.findFirst).not.toHaveBeenCalled();
			const requests = t.getObject.mock.calls.map(([request]) => request);
			expect(requests[0]).toEqual({
				bucket: "src-bucket",
				key: "src/loop.mp4",
				expect: { versionId: "A-version", etag: '"A-etag"' },
				expectSize: Buffer.byteLength("bytes:src/loop.mp4"),
			});
			expect(
				requests.every(
					({ key }) =>
						key === "src/loop.mp4" || key.startsWith(`${runA.outputPrefix}/`),
				),
			).toBe(true);
		});
	}
	it.each([
		"before dequeue",
		"during source GET",
		"during output GET",
		"on retry",
	])("holds an ambiguous switch within the same airing %s, including a deleted predecessor", async (when) => {
		const t = setup();
		const switchOnSameRun = () => {
			t.attempts.push({
				...t.fixture.attempt,
				id: "another-attempt",
				feederSessionId: "already-deleted",
			});
		};
		if (when === "during source GET" || when === "during output GET") {
			t.getObject.mockImplementation(async ({ key }) => {
				if ((when === "during source GET") === (key === "src/loop.mp4"))
					switchOnSameRun();
				return Readable.from([Buffer.from(`bytes:${key}`)]);
			});
		} else {
			if (when === "on retry") {
				t.getObject.mockRejectedValueOnce(new Error("temporary failure"));
				await expect(t.processor.process(job)).rejects.toThrow();
				t.job.status = "PENDING";
			}
			switchOnSameRun();
		}
		await expect(t.processor.process(job)).rejects.toThrow(
			/reference cannot be verified/,
		);
		expect(t.job.status).toBe("ERROR");
		expect(t.results).toHaveLength(0);
		if (when === "before dequeue")
			expect(t.resolveCredential).not.toHaveBeenCalled();
	});
	it.each([
		"lost attempt",
		"retaken claim",
		"wrong tenant",
		"run moved",
		"run rebuilt",
		"version",
		"other credential",
		"expired lease",
		"invalid stop",
		"changed receipt",
		"late confirmation",
		"incomplete receipt",
	])("fails before opening an object for %s", async (change) => {
		const t = setup();
		const { attempt, feeder, run } = t.fixture;
		if (change === "lost attempt") t.attempts.pop();
		if (change === "retaken claim")
			feeder.publisherGeneration = attempt.publisherGeneration = 2;
		if (change === "wrong tenant") t.job.organizationId = "another-org";
		if (change === "run moved") run.liveChannelId = "another-channel";
		if (change === "run rebuilt") run.bitmovinEncodingId = "another-encoder";
		if (change === "version") feeder.sourceVersionId = "B-version";
		if (change === "other credential") feeder.sourceCredentialId = OUT_CRED;
		if (change === "expired lease")
			feeder.ownerLeaseAt = new Date(Date.now() - 91000);
		if (change === "invalid stop") {
			t.fixture.stop();
			feeder.processGoneAt = null;
		}
		if (change === "changed receipt")
			t.fixture.job.params.liveSource.proofSha256 = "d".repeat(64);
		if (change === "late confirmation") attempt.providerAcceptedAt = new Date();
		if (change === "incomplete receipt")
			t.job.params = { ...t.fixture.job.params, liveSource: undefined };
		await expect(t.processor.process(job)).rejects.toThrow();
		expect(t.job.status).toBe("ERROR");
		expect(t.resolveCredential).not.toHaveBeenCalled();
		expect(t.results).toHaveLength(0);
	});
	it.each([
		"credential",
		"GET",
	])("does not leak SDK errors or fall back to the latest version after a failed %s", async (stage) => {
		const t = setup();
		const error = new Error("s3://sensitive/?X-Amz-Credential=do-not-store");
		if (stage === "credential")
			t.resolveCredential.mockRejectedValueOnce(error);
		else t.getObject.mockRejectedValueOnce(error);
		await expect(t.processor.process(job)).rejects.toThrow(
			/exact feeder source version/,
		);
		expect(t.job.error).not.toMatch(/sensitive|do-not-store/);
		expect(t.getObject).toHaveBeenCalledTimes(stage === "credential" ? 0 : 1);
		expect(t.calls).toEqual([]);
	});
	it("demands an exact GCS generation and refuses a selector the credential cannot enforce", async () => {
		const t = setup();
		const { feeder } = t.fixture;
		feeder.sourceVersionId = null;
		feeder.sourceGeneration = "1712345678901234";
		t.fixture.bindPush();
		t.fixture.job.params.liveSource = t.fixture.receipt();
		await expect(t.processor.process(job)).rejects.toThrow(
			/exact feeder source version/,
		);
		expect(t.getObject).not.toHaveBeenCalled();
		t.job.status = "PENDING";
		t.resolveCredential.mockResolvedValueOnce({
			provider: "GCS_SERVICE_ACCOUNT",
			config: {},
			secret: {},
		});
		expect(await t.processor.process(job)).toMatchObject({
			status: "FINISHED",
			results: 1,
		});
		expect(t.getObject.mock.calls[0]?.[0]).toMatchObject({
			expect: { generation: feeder.sourceGeneration, etag: feeder.sourceEtag },
		});
	});
});
describe("live local resource policy", () => {
	it("forwards the abort grace only for scoring while retaining its liveness signal", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const calls = vi.mocked(t.runner.run).mock.calls;
		const scoring = calls.filter(([, argv]) =>
			argv.join(" ").includes("libvmaf"),
		);
		const preparation = calls.filter(
			([, argv]) => !argv.join(" ").includes("libvmaf"),
		);
		expect(scoring).toHaveLength(1);
		expect(preparation.length).toBeGreaterThan(0);
		for (const [, , options] of scoring) {
			expect(options).toMatchObject({
				abortKillAfterMs: 250,
				signal: expect.any(AbortSignal),
			});
		}
		for (const [, , options] of preparation) {
			expect(options).not.toHaveProperty("abortKillAfterMs");
			expect(options?.signal).toBe(scoring[0]?.[2]?.signal);
		}
	});

	it.each([
		undefined,
		2,
	])("uses automatic or explicit threads (%s) through the real factory", async (threads) => {
		const localResources = createLocalVmafResources({
			threads,
			readResources: () => ({
				cpuCapacity: 4,
				memoryLimitBytes: 4 * 1024 ** 3,
				headroomBytes: 3.5 * 1024 ** 3,
				reserveBytes: 512 * 1024 ** 2,
				budgetBytes: 3 * 1024 ** 3,
			}),
		});
		const t = setup({ localResources });
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const argv = t.calls.find((args) => args.join(" ").includes("libvmaf"));
		expect(argv).toBeDefined();
		expect(argv?.join(" ")).toContain(`n_threads=${threads ?? 4}`);
		expect(argv?.filter((arg) => arg === "-threads")).toHaveLength(2);
		expect(argv?.[argv.indexOf("-filter_complex_threads") + 1]).toBe("1");
		expect(t.job).toMatchObject({
			status: "FINISHED",
			threads: threads ?? 4,
			concurrency: 1,
			params: {
				liveChannelId: CHANNEL_ID,
				localResources: { units: [{ threads: threads ?? 4 }] },
			},
		});
	});
});

describe("live rendition progress", () => {
	it("initializes the target count and reports only persisted results", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.vmafJob.update).toHaveBeenCalledWith({
			where: { id: VMAF_JOB_ID },
			data: { totalUnits: 1, doneUnits: 0 },
		});
		expect(t.job).toMatchObject({
			status: "FINISHED",
			totalUnits: 1,
			doneUnits: 1,
		});
	});
	it("does not count a failed rendition as scored", async () => {
		const t = setup({ ffmpegScoreExit: 1 });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(t.job).toMatchObject({
			status: "ERROR",
			totalUnits: 1,
			doneUnits: 0,
		});
	});
	it("keeps scoring when a non-authoritative progress write fails", async () => {
		const t = setup();
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		t.vmafJob.update.mockRejectedValueOnce(new Error("progress unavailable"));
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).resolves.toMatchObject({
			status: "FINISHED",
			results: 1,
		});
		expect(t.job).toMatchObject({
			status: "FINISHED",
			totalUnits: 1,
			doneUnits: 1,
		});
		expect(warning).toHaveBeenCalledWith(
			JSON.stringify({
				event: "live_vmaf_progress_write_failed",
				entryPoint: "live_vmaf_processor",
				vmafJobId: VMAF_JOB_ID,
			}),
		);
		warning.mockRestore();
	});
});

describe("spliceDistortedInput", () => {
	it("replaces the -i __distorted__ pair with a concat input", () => {
		const base = [
			"-i",
			"__distorted__",
			"-i",
			"/ref.mp4",
			"-filter_complex",
			"x",
		];
		const out = spliceDistortedInput(base, [
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			"/list.txt",
		]);
		expect(out).toEqual([
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			"/list.txt",
			"-i",
			"/ref.mp4",
			"-filter_complex",
			"x",
		]);
	});

	it("throws when the placeholder is absent", () => {
		expect(() => spliceDistortedInput(["-i", "/x"], ["-i", "/y"])).toThrow(
			/placeholder/,
		);
	});
});

describe("alignWithFallback", () => {
	// : one segment over the whole 8-frame window, no holes.
	const FALLBACK_OPTS = {
		segmentFrames: 8,
		mask: new Array<boolean>(8).fill(false),
		includeThreshold: 0.5,
	};
	function stats(lumas: number[], ydifs?: number[]): FrameStats[] {
		return lumas.map((yavg, i) => ({
			yavg,
			...(ydifs ? { ydif: ydifs[i] } : {}),
		}));
	}

	it("requires the retained epoch to align independently of a perfect leading match", () => {
		const ring = [
			14, 207, 70, 153, 23, 251, 86, 179, 12, 212, 22, 194, 85, 106, 61, 89, 51,
			108, 33, 118, 85, 85, 85, 85, 85, 85,
		];
		const { alignment } = alignWithFallback(stats(ring), stats(ring), {
			segmentFrames: 30,
			mask: ring.map(() => false),
			includeThreshold: 0.5,
			activeRange: { start: 20, end: 26 },
		});
		expect(alignment.includedFrames).toBe(0);
		expect(alignment.confidence).toBe(0);
		expect(
			alignment.segments.map((s) => [s.frameStart, s.frameEnd, s.included]),
		).toEqual([
			[0, 20, false],
			[20, 26, false],
		]);
	});

	it("uses the luma signature when luma aligns confidently", () => {
		// Discriminative luma, offset 2 → luma alignment is strong.
		const src = stats([10, 20, 30, 40, 50, 60, 70, 80]);
		const dist = stats([30, 40, 50, 60, 70, 80, 10, 20]);
		const { alignment, signatureMode } = alignWithFallback(
			src,
			dist,
			FALLBACK_OPTS,
		);
		expect(signatureMode).toBe("luma");
		expect(alignment.confidence).toBeGreaterThanOrEqual(0.5);
	});

	it("falls back to the enriched signature when luma is flat", () => {
		// Luma is CONSTANT (no structure) but YDIF carries a discriminative
		// pattern → luma cannot align, enriched can.
		const flat = 50;
		const srcYdif = [0, 2, 8, 1, 9, 3, 7, 4];
		const src = stats(Array(8).fill(flat), srcYdif);
		// Distorted is the source rotated by 3 (same flat luma, rotated ydif).
		const rot = 3;
		const distYdif = srcYdif.map((_, i) => srcYdif[(i + rot) % 8] as number);
		const dist = stats(Array(8).fill(flat), distYdif);
		const { signatureMode } = alignWithFallback(src, dist, FALLBACK_OPTS);
		// Luma alone is hopeless (all 50s → ncc undefined → confidence 0), so the
		// fallback must have engaged.
		expect(signatureMode).toBe("enriched");
	});
});

describe("capture lifetime", () => {
	it("retains a complete first segment but excludes a coarse same-second timestamp", async () => {
		const t = setup();
		const admitted = t.fixture.job.createdAt;
		const connected = new Date(admitted.getTime() - 7123);
		t.fixture.attempt.providerAcceptedAt = connected;
		t.job.params = { ...t.fixture.job.params, liveSource: t.fixture.receipt() };
		vi.mocked(t.browser.listObjects).mockResolvedValue({
			prefixes: [],
			objects: [
				obj("out/v1080/init.mp4", outputTime(admitted, 30)),
				obj("out/v1080/segment_1.m4s", outputTime(admitted, 1.123)),
				obj(
					"out/v1080/segment_2.m4s",
					new Date(Math.floor(admitted.getTime() / 1000) * 1000).toISOString(),
				),
			],
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const output = t.getObject.mock.calls.map(([{ key }]) => key);
		expect(output).toContain("out/v1080/segment_1.m4s");
		expect(output).not.toContain("out/v1080/segment_2.m4s");
		expect((t.results[0]?.provenance as Row).captureWindow).toMatchObject({
			from: connected.toISOString(),
			to: admitted.toISOString(),
		});
	});

	it("never selects a replacement written after a clean stop, even when a queued request runs days later", async () => {
		const t = setup({ now: "2030-01-01T12:00:00.000Z" });
		t.fixture.stop();
		vi.mocked(t.browser.listObjects).mockResolvedValue({
			prefixes: [],
			objects: [
				obj("out/v1080/init.mp4", outputTime(t.fixture.job.createdAt, 60)),
				obj("out/v1080/segment_1.m4s", outputTime(t.fixture.job.createdAt, 20)),
				obj("out/v1080/segment_2.m4s", "2030-01-01T11:59:59.000Z"),
			],
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const output = t.getObject.mock.calls.map(([{ key }]) => key);
		expect(output).toContain("out/v1080/segment_1.m4s");
		expect(output).not.toContain("out/v1080/segment_2.m4s");
	});

	it.each([
		"pre-attempt",
		"crosses-start",
		"new-init",
		"undated",
		"after-stop",
		"same-second",
	])("refuses an unprovable attempt window (%s) before downloading output", async (reason) => {
		const t = setup();
		t.fixture.stop();
		const start = t.fixture.attempt.providerAcceptedAt as Date;
		const admitted = t.fixture.job.createdAt;
		const at =
			reason === "undated"
				? undefined
				: reason === "pre-attempt"
					? outputTime(start, 1)
					: reason === "crosses-start"
						? outputTime(start, -1)
						: reason === "same-second"
							? new Date(
									Math.floor(admitted.getTime() / 1000) * 1000,
								).toISOString()
							: reason === "after-stop"
								? outputTime(admitted, -9)
								: outputTime(admitted, 20);
		t.job.params = { ...t.fixture.job.params, windowSeconds: 300 };
		vi.mocked(t.browser.listObjects).mockResolvedValue({
			prefixes: [],
			objects: [
				obj(
					"out/v1080/init.mp4",
					outputTime(admitted, reason === "new-init" ? -9 : 152),
				),
				obj("out/v1080/segment_1.m4s", at),
			],
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/capture/);
		expect(t.results).toHaveLength(0);
		expect(
			t.getObject.mock.calls
				.map(([{ key }]) => key)
				.some((key) => key.startsWith("out/")),
		).toBe(false);
	});
});

describe("createLiveVmafProcessor", () => {
	it("PENDING→RUNNING→FINISHED, writes a result with live metadata", async () => {
		const t = setup();
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });

		expect(res).toMatchObject({ status: "FINISHED", results: 1 });
		expect(t.job.status).toBe("FINISHED");
		expect(t.job.error).toBeNull();
		// Atomic claim happened.
		expect(t.vmafJob.updateMany).toHaveBeenCalledWith({
			where: { id: VMAF_JOB_ID, status: "PENDING" },
			data: { status: "RUNNING", error: null },
		});

		expect(t.results).toHaveLength(1);
		const pooled = t.results[0]?.pooled as Row;
		const live = pooled.live as Row;
		expect(live).toMatchObject({
			mode: "LIVE",
			fps: 30,
			sourceFrames: 8,
			distortedFrames: 8,
		});
		// loopMap exists and the offset is a number.
		expect(Array.isArray(live.loopMap)).toBe(true);
		expect(typeof live.offset).toBe("number");
		// Frames gzipped.
		const frames = JSON.parse(
			gunzipSync(t.results[0]?.framesGzip as Uint8Array).toString(),
		);
		expect(frames).toHaveLength(5);
	});

	it("row #256: the period comes from the container probe, never from the signature length — a mismatch fails closed", async () => {
		// the canned push decodes to 24 frames; a 30-frame period needs 60
		const t = setup({ probeFrames: 30 });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/but the ring needs 60 \(period 30\)/);
		expect(t.results).toHaveLength(0);
	});

	it("row #256 (rev428 O2): the period the timeline records is MEASURED on the pushed decode — a probe one frame long is overruled", async () => {
		// A 120-frame ring repeated four times (480 frames ≥ 2·(121 + 60)) while
		// the container probe claims 121 frames: the estimator's peak at lag 120
		// must win, so `timeline.frames` is 120 and the ring is loop 2 exactly.
		const ring = Array.from({ length: 120 }, (_, i) => 10 + ((i * 37) % 127));
		const t = setup({
			sourceSig: ring,
			probeFrames: 121,
			pushedSig: [...ring, ...ring, ...ring, ...ring],
			distortedSig: ring.slice(30, 38),
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const live = (t.results[0]?.pooled as Row).live as Row;
		// `timeline.frames` is the decode-measured period (the probe said 121);
		// `measuredPeriodFrames` is the per-rendition cross-check over the
		// DISTORTED clip, null here because 8 frames cannot hold 2·(F + 60).
		expect(live.timeline).toMatchObject({ frames: 120, holes: [] });
		expect(live.measuredPeriodFrames).toBeNull();
		const push = t.calls.find((a) => a.join(" ").includes("-f mpegts"));
		const loopAt = (push as string[]).indexOf("-stream_loop");
		// pushedPlaysFor(121, 30): shortest = max(61, 61, 1) = 61 → 1 + ceil(362/61) = 7
		expect(Number((push as string[])[loopAt + 1])).toBe(6);
	});

	it("row #256: the reference is the feeder's own push decoded like the encoder — the ring, the mask and the reference pieces are cut from it", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const push = t.calls.find((a) => a.join(" ").includes("-f mpegts"));
		expect(push).toBeDefined();
		const loopAt = (push as string[]).indexOf("-stream_loop");
		expect(Number((push as string[])[loopAt + 1])).toBeGreaterThanOrEqual(2);
		expect(push?.join(" ")).toContain("-c copy -f mpegts");
		expect(push?.join(" ")).toContain("source.mp4");
		const ringSig = t.calls.find(
			(a) =>
				a.join(" ").includes("signalstats") &&
				a.join(" ").includes("pushed.ts"),
		);
		expect(ringSig?.join(" ")).toContain("fps=30,signalstats");
		const refBuild = t.calls.find((a) => a.join(" ").includes("select="));
		expect(refBuild?.join(" ")).toContain("pushed.ts");
		expect(refBuild?.join(" ")).not.toContain("-stream_loop");
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live).toMatchObject({
			alignmentVersion: 2,
			coarseOffset: null,
			sourceFrames: 8,
			timeline: { source: "container-probe", frames: 8, holes: [] },
			masked: { frames: 0, share: 0 },
			pooledWithoutAlignment: false,
			captureSelection: { mode: "window" },
		});
		expect((live.segments as unknown[]).length).toBeGreaterThanOrEqual(1);
		expect((live.referenceRuns as unknown[]).length).toBeGreaterThanOrEqual(1);
	});

	it("row #256 (rev427 round 4): a window whose two segments align to different offsets is not trusted — the warning names two alignments, each run scored against its own offset", async () => {
		// a non-monotone ring, so a 6-frame slice is unique at every offset
		// (a ramp's slices all correlate with each other and never align)
		const ring = [10, 80, 30, 60, 20, 70, 40, 50];
		// two 6-frame segments (segmentLength 0.2 s × 30 fps): the first at
		// offset 0, the second at offset 4 — one agreeing segment of two
		const distortedSig = [
			...ring.slice(0, 6),
			...[4, 5, 6, 7, 0, 1].map((k) => ring[k] as number),
		];
		const plan = livePlan();
		const muxing = (plan.muxings as { segmentLength: number }[])[0];
		if (muxing) muxing.segmentLength = 0.2;
		const t = setup({ plan, sourceSig: ring, distortedSig });
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(res.status).toBe("FINISHED");
		const live = (t.results[0]?.pooled as Row).live as Row;
		const segments = live.segments as { offset: number; included: boolean }[];
		expect(segments).toHaveLength(2);
		expect(segments.every((s) => s.included)).toBe(true);
		expect(new Set(segments.map((s) => s.offset)).size).toBe(2);
		expect(live.lowConfidence).toBe(true);
		expect(String(live.warning)).toMatch(/two alignments/);
		// and the reference was cut per run: two runs, two offsets
		expect(
			(live.referenceRuns as { offset: number }[]).map((r) => r.offset),
		).toEqual(segments.map((s) => s.offset));
	});

	it("records a low-confidence WARNING when alignment is weak (no fail)", async () => {
		// A distorted signal unrelated to the source → low confidence.
		const t = setup({
			sourceSig: [10, 20, 30, 40, 50, 60, 70, 80],
			clockedSegmentFrames: 8,
			distortedSig: [5, 5, 5, 5, 5, 5, 5, 5],
		});
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		// Still FINISHED — a bogus alignment is surfaced, not failed.
		expect(res.status).toBe("FINISHED");
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live.lowConfidence).toBe(true);
		expect(typeof live.warning).toBe("string");
		// The full diagnostic series survives, but an unaligned window
		// cannot produce a score, even if libvmaf emitted numeric values.
		expect(live.pooledWithoutAlignment).toBe(false);
		expect(live.excluded).toEqual({ segments: [0], frames: 8 });
		expect(live.scoring).toMatchObject({
			status: "unavailable",
			included: 0,
			scored: 5,
			counts: { unaligned: 5 },
		});
		expect(t.results[0]?.pooled).not.toHaveProperty("mean");
		const raw = JSON.parse(
			gunzipSync(t.results[0]?.framesGzip as Uint8Array).toString(),
		);
		expect(raw).toHaveLength(5);
	});

	it("keeps a single black frame in the observed minimum when both halves independently confirm its phase", async () => {
		const src = Array.from(
			{ length: 72 },
			(_, i) => 90 + Math.sin(i * i + 7 * i),
		);
		const t = setup({
			sourceSig: src,
			distortedSig: src.with(24, 16),
			clockedSegmentFrames: 24,
			vmafScores: src.map((_, i) => (i === 24 ? 0 : 96)),
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.results[0]?.pooled).toMatchObject({
			min: 0,
			worstFrame: { frameNum: 24 },
			live: {
				segments: expect.arrayContaining([
					expect.objectContaining({
						isolatedFrame: 24,
						offset: 0,
						included: true,
					}),
				]),
				scoring: {
					included: 72,
					status: "reference",
					issues: expect.arrayContaining(["isolated-frame-alignment"]),
				},
			},
		});
	});
	it("retains a rejected black segment for diagnosis, excluding it from all pooled metrics", async () => {
		const sourceSig = [
			10, 80, 30, 60, 20, 70, 40, 50, 32, 86, 55, 1, 69, 75, 41, 84, 28, 6,
		];
		const plan = livePlan();
		const muxing = (plan.muxings as { segmentLength: number }[])[0];
		if (muxing) muxing.segmentLength = 0.2;
		const t = setup({
			plan,
			sourceSig,
			clockedSegmentFrames: 6,
			distortedSig: sourceSig.map((n, i) => (i >= 6 && i < 12 ? 5 : n)),
			vmafScores: sourceSig.map((_, i) => (i < 6 ? 96 : i < 12 ? 0 : 94)),
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.results[0]?.pooled).toMatchObject({
			mean: 95,
			min: 94,
			worstFrame: { frameNum: 12 },
			live: {
				scoring: {
					status: "reference",
					included: 12,
					scored: 18,
					counts: { unaligned: 6 },
				},
			},
		});
		const raw = JSON.parse(
			gunzipSync(t.results[0]?.framesGzip as Uint8Array).toString(),
		);
		expect(raw[6]).toEqual({ frameNum: 6, vmaf: 0 });
	});

	it("feeds the captured clip to libvmaf as a plain input — never a concat list (ledger #210)", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		// One reference build (select over the pushed decode) ran.
		const refBuild = t.calls.find((a) => a.join(" ").includes("select="));
		expect(refBuild).toBeDefined();
		expect(refBuild?.join(" ")).toContain("-c:v ffv1");
		expect(refBuild?.join(" ")).toMatch(/select='gte\(n/);
		// The libvmaf pass reads the ONE byte-concatenated clip with `-i`; the
		// concat demuxer cannot open a bare fMP4 fragment and decoded every real
		// capture to zero frames .
		const score = t.calls.find(
			(a) => a.join(" ").includes("libvmaf") && a.includes("-filter_complex"),
		);
		expect(score?.join(" ")).not.toContain("-f concat");
		expect(score?.join(" ")).toMatch(/-i \S*cap-[^ ]+\.(mp4|ts)/);
	});

	it("loads a bundled model by path (model=path=) when resolveModelPath finds it", async () => {
		const modelFile = "/opt/vmaf/model/vmaf_v1.0.16_3d0h.json";
		const t = setup({
			job: { model: "vmaf_v1.0.16_3d0h" },
			resolveModelPath: (m) =>
				m === "vmaf_v1.0.16_3d0h" ? modelFile : undefined,
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const score = t.calls.find(
			(a) => a.join(" ").includes("libvmaf") && a.includes("-filter_complex"),
		);
		expect(score?.join(" ")).toContain(`model=path=${modelFile}`);
		expect(score?.join(" ")).not.toContain("model=version=");
	});

	it("ERRORs with a redacted message when the libvmaf score pass fails", async () => {
		const t = setup({ ffmpegScoreExit: 1 });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(t.job.status).toBe("ERROR");
		expect(String(t.job.error)).toMatch(/libvmaf failed/);
	});

	it("never guesses the latest feeder for jobs missing an admission receipt", async () => {
		const t = setup({
			job: { params: { liveChannelId: CHANNEL_ID, windowSeconds: 120 } },
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/reference.*receipt/);
		expect(t.job.status).toBe("ERROR");
		expect(t.browser.getObject).not.toHaveBeenCalled();
		expect(t.results).toHaveLength(0);
	});
	it.each([
		"bytes:src/evil.mp4",
		"short",
	])("rejects a changed source transfer %# before decoding", async (bytes) => {
		const t = setup();
		t.getObject.mockResolvedValueOnce(Readable.from([Buffer.from(bytes)]));
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/source.*bytes/);
		expect(t.calls).toEqual([]);
		expect(t.results).toHaveLength(0);
	});
	it("ERRORs when the channel has no attached feeder session", async () => {
		const t = setup({ feeder: null });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/no attached feeder/);
		expect(t.job.status).toBe("ERROR");
	});

	it.each([
		undefined,
		"LIVE_LOWER_LATENCY",
	])("captures under the RUN's subtree for preset %s (ledger #155)", async (presetConfiguration) => {
		const t = setup({
			plan: livePlan(presetConfiguration),
			run: {
				id: "cafebabe-0000-4000-8000-000000000000",
				seq: 2,
				outputPrefix: "out/runs/2-cafebabe",
			},
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.job.status).toBe("FINISHED");
		// The listing went to the rebased prefix, not the plan's own path —
		// against the plan's paths a re-aired capture finds NOTHING (the
		// encoder wrote the run's subtree) and dies as "no segments" instead.
		const firstList = t.browser.listObjects as ReturnType<typeof vi.fn>;
		expect(firstList.mock.calls[0]?.[0]).toMatchObject({
			// Trailing slash since : the listing is scoped to a
			// DIRECTORY so a sibling rung whose prefix starts with this one
			// (`…/v1080p/`) cannot bleed into this rendition's window. Same
			// directory, same assertion intent — the rebased subtree, not the
			// plan's own path.
			prefix: "out/runs/2-cafebabe/v1080/",
		});
	});

	it("captures the PINNED run's subtree even after a re-air started a newer run (review-284 m4)", async () => {
		const pinned = {
			id: "cafebabe-0000-4000-8000-000000000000",
			seq: 2,
			outputPrefix: "out/runs/2-cafebabe",
		};
		const t = setup({
			runById: { [pinned.id]: pinned },
			// The LATEST run is already the NEXT airing — a latest-run read
			// here would list run 3's subtree and score the wrong content.
			run: {
				id: "dddddddd-0000-4000-8000-000000000000",
				seq: 3,
				outputPrefix: "out/runs/3-dddddddd",
			},
			segDir: "out/runs/2-cafebabe/v1080",
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.job.status).toBe("FINISHED");
		const firstList = t.browser.listObjects as ReturnType<typeof vi.fn>;
		expect(firstList.mock.calls[0]?.[0]).toMatchObject({
			// Trailing slash since : the listing is scoped to a
			// DIRECTORY so a sibling rung whose prefix starts with this one
			// (`…/v1080p/`) cannot bleed into this rendition's window. Same
			// directory, same assertion intent — the rebased subtree, not the
			// plan's own path.
			prefix: "out/runs/2-cafebabe/v1080/",
		});
	});

	it("ERRORs when the pinned run row is GONE — its segments went with it (review-284 m4)", async () => {
		const t = setup();
		t.liveChannelRun.findUnique.mockResolvedValue(null);
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/no longer exists/);
		expect(t.job.status).toBe("ERROR");
	});

	it("REFUSES a run prefix this build cannot re-derive — named error, never guessed paths (ledger #155)", async () => {
		const t = setup({
			run: {
				id: "cafebabe-0000-4000-8000-000000000000",
				seq: 2,
				outputPrefix: "elsewhere/runs/2-cafebabe",
			},
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/rebase derivation/);
		expect(t.job.status).toBe("ERROR");
	});

	it("skips a non-PENDING job (idempotent re-delivery)", async () => {
		const t = setup({ job: { status: "RUNNING" } });
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(res).toMatchObject({ status: "RUNNING", results: 0 });
		expect(t.results).toHaveLength(0);
	});

	it("does not leak storage secrets into a redacted error", async () => {
		// Force a failure AFTER credentials resolved (score pass) and assert the
		// error string carries no access-key material.
		const t = setup({ ffmpegScoreExit: 1 });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(String(t.job.error)).not.toMatch(/ak-|sk-/);
	});
});

/**
 * The live path applies `n_subsample` exactly as the VOD path does, so a live
 * report can be subsampled — and until this was added it rendered as full
 * precision, i.e. the opposite of what the QC screens now promise. The VOD half
 * shipped first and this was the same defect in the other path.
 */
describe("createLiveVmafProcessor — recording the subsample stride", () => {
	it("records the stride WITHOUT clobbering liveChannelId", async () => {
		/**
		 * The clobber matters more here than on the VOD side: `/api/live-channels/[id]`
		 * finds a channel's VMAF jobs with a JSON-path query on
		 * `params.liveChannelId`, so rebuilding `params` would silently empty that
		 * list rather than merely lose a badge.
		 */
		const t = setup({ subsample: 4 });
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.job.params).toMatchObject({
			subsample: 4,
			liveChannelId: CHANNEL_ID,
			windowSeconds: 120,
		});
	});

	it("writes nothing for a full-precision live run", async () => {
		for (const opts of [{}, { subsample: 1 }]) {
			const t = setup(opts);
			await t.processor.process({ vmafJobId: VMAF_JOB_ID });
			// Byte-identical to before the field existed: the stride key is absent, not 1.
			expect(t.job.params).not.toHaveProperty("subsample");
			expect(t.job.params).toMatchObject({ liveChannelId: CHANNEL_ID });
		}
	});
});

/**
 * The capture's OUTPUT-KIND gate.
 *
 * The predicate was `kind !== "S3"` while the message it threw said
 * "S3-family". Akamai Object Storage is `GENERIC_S3` with V4 signing (C10),
 * so a RUNNING AOS channel could not have its quality measured in-product at
 * all — even though the capture primitive lists through the provider-agnostic
 * `browser.listObjects` and explicitly handles stores that omit mtimes, and
 * even though the reference download in the same file already accepts the
 * family by asking the browser what it can do rather than the output what it
 * is.
 *
 * These arms drive the real processor, because the rule living in core and
 * being unit-tested there is not the same as this call site being pinned.
 */
describe("live VMAF capture accepts the S3 family, not just AWS", () => {
	it.each([
		1, 2,
	])("uses only a unique storage mirror of the MSL muxing (%i)", async (count) => {
		const plan = planWithOutput({
			kind: "AKAMAI_MSL",
			credentialId: OUT_CRED,
			streamFormat: "HLS",
		});
		const outputs = plan.outputs as Record<string, unknown>[];
		const deliveryMirrors = [];
		for (let i = 0; i < count; i++) {
			outputs.push({
				key: `storage-${i}`,
				kind: "GENERIC_S3",
				credentialId: OUT_CRED,
				bucket: `mirror-bucket-${i}`,
			});
			deliveryMirrors.push({ outputKey: `storage-${i}` });
		}
		plan.deliveryMirrors = deliveryMirrors;
		const t = setup({ plan });
		if (count === 1) {
			expect(
				await t.processor.process({ vmafJobId: VMAF_JOB_ID }),
			).toMatchObject({ status: "FINISHED", results: 1 });
			expect(t.browser.listObjects).toHaveBeenCalledWith(
				expect.objectContaining({
					bucket: "mirror-bucket-0",
					prefix: "out/v1080/",
				}),
			);
		} else {
			await expect(
				t.processor.process({ vmafJobId: VMAF_JOB_ID }),
			).rejects.toThrow(/AKAMAI_MSL.*INGEST target/s);
			expect(t.browser.listObjects).not.toHaveBeenCalled();
		}
	});
	function planWithOutput(patch: Record<string, unknown>) {
		const plan = livePlan();
		const outputs = plan.outputs as Record<string, unknown>[];
		outputs[0] = { key: outputs[0]?.key, name: "Out", ...patch };
		return plan;
	}

	it.each([
		"queued change",
		"resolution race",
		"missing version",
		"resolver error",
	])("refuses a redirected GENERIC_S3 output before listing (%s)", async (when) => {
		const t = setup({
			plan: planWithOutput({
				kind: "GENERIC_S3",
				credentialId: OUT_CRED,
				bucket: "out-bucket",
			}),
		});
		if (when === "queued change") {
			// Even a restored row with the old timestamp must fail the admission digest.
			Object.assign(t.fixture.output.config, { host: "origin-b.invalid" });
		} else {
			const resolve = t.resolveCredential.getMockImplementation();
			if (!resolve) throw Error("missing fixture resolver");
			t.resolveCredential.mockImplementation(async (id) => {
				const value = await resolve(id);
				if (id !== OUT_CRED) return value;
				if (when === "resolver error")
					throw Error("origin-b.invalid secret-material");
				if (when === "missing version")
					return { ...value, updatedAt: undefined };
				return {
					...value,
					config: { host: "origin-b.invalid" },
					secret: { token: "secret-material" },
				};
			});
		}
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(t.job.error).not.toMatch(/origin-.*invalid|secret-material/);
		expect(t.results).toHaveLength(0);
	});
	it.each([
		"before dequeue",
		"during source GET",
	])("withholds a pinned Generic S3 output if the account could have changed %s", async (when) => {
		const t = setup({
			plan: planWithOutput({
				kind: "GENERIC_S3",
				credentialId: OUT_CRED,
				bucket: "out-bucket",
			}),
		});
		const pinned = createHash("sha256")
			.update(
				JSON.stringify([
					"GENERIC_S3",
					OUT_CRED,
					"https://origin-a.invalid",
					true,
					"out-bucket",
				]),
			)
			.digest("hex");
		t.fixture.run.originObservation = {
			outputDestinations: { origin: pinned },
		};
		if (when === "before dequeue") t.fixture.output.updatedAt = new Date();
		else
			t.getObject.mockImplementationOnce(async ({ key }) => {
				t.fixture.output.updatedAt = new Date();
				return Readable.from([Buffer.from(`bytes:${key}`)]);
			});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/destination/);
		expect(t.resolveCredential).not.toHaveBeenCalledWith(OUT_CRED);
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(t.results).toHaveLength(0);
	});
	it.each([
		"before dequeue",
		"during source GET",
	])("retains a verified Azure output after a same-account credential rotation %s", async (when) => {
		const t = setup({
			plan: planWithOutput({
				kind: "AZURE",
				credentialId: OUT_CRED,
				container: "out-container",
			}),
		});
		const pinned = createHash("sha256")
			.update(
				JSON.stringify([
					"AZURE_BLOB",
					OUT_CRED,
					"https://originone.blob.core.windows.net",
					true,
					"out-container",
				]),
			)
			.digest("hex");
		t.fixture.run.originObservation = {
			outputDestinations: { origin: pinned },
		};
		if (when === "before dequeue") t.fixture.output.updatedAt = new Date();
		else
			t.getObject.mockImplementationOnce(async ({ key }) => {
				t.fixture.output.updatedAt = new Date();
				return Readable.from([Buffer.from(`bytes:${key}`)]);
			});
		expect(await t.processor.process({ vmafJobId: VMAF_JOB_ID })).toMatchObject(
			{ status: "FINISHED", results: 1 },
		);
		expect(JSON.stringify(t.job)).not.toContain("originone");
	});
	it("refuses account changes between the source and Azure output reads", async () => {
		const t = setup({
			plan: planWithOutput({
				kind: "AZURE",
				credentialId: OUT_CRED,
				container: "out-container",
			}),
		});
		t.getObject.mockImplementationOnce(async ({ key }) => {
			Object.assign(t.fixture.output.config, { accountName: "otheraccount" });
			t.fixture.output.updatedAt = new Date();
			return Readable.from([Buffer.from(`bytes:${key}`)]);
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(t.results).toHaveLength(0);
	});
	it("scores an Akamai Object Storage (GENERIC_S3) channel", async () => {
		const t = setup({
			plan: planWithOutput({
				kind: "GENERIC_S3",
				credentialId: OUT_CRED,
				bucket: "out-bucket",
			}),
		});
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(res).toMatchObject({ status: "FINISHED", results: 1 });
		expect(t.job.error).toBeNull();
	});

	/**
	 * AZURE, the kind I was least sure about — review finding A.
	 *
	 * It is the ONLY kind whose bucket comes from a different field
	 * (`io.container`, resolved by `vmafSourceFor`), which is precisely why the
	 * capture's `bucket:` argument had to stop reading `output.bucket`. Two
	 * mutations survived without this arm: making AZURE refuse in the core
	 * table, and passing a wrong bucket into the capture. It asserts the bucket
	 * that actually reached the listing rather than only that the job finished.
	 */
	it("captures an AZURE channel from its CONTAINER, not a bucket field", async () => {
		const t = setup({
			plan: planWithOutput({
				kind: "AZURE",
				credentialId: OUT_CRED,
				container: "out-container",
			}),
		});
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(res).toMatchObject({ status: "FINISHED", results: 1 });
		const firstList = t.browser.listObjects as ReturnType<typeof vi.fn>;
		expect(firstList.mock.calls[0]?.[0]).toMatchObject({
			bucket: "out-container",
		});
	});

	it("still refuses an MSL output, and names the kind and the reason", async () => {
		const t = setup({
			plan: planWithOutput({
				kind: "AKAMAI_MSL",
				credentialId: OUT_CRED,
				streamFormat: "HLS",
			}),
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/AKAMAI_MSL.*INGEST target with no readable origin/s);
	});
});

/**
 * HIGH-1: the live path built its libvmaf argv without
 * `scaleToReference`/`fpsConform`, so only the rendition that happened to match
 * the source geometry produced a score and 720/540/360p ERRORed on the
 * dimension mismatch. The VOD path has passed both since its first commit.
 */
describe("live libvmaf conforms the distorted side to the reference geometry (HIGH-1)", () => {
	/** A ladder rendition below the source's 1080p — the class that never scored. */
	function ladderPlan(): Record<string, unknown> {
		const plan = livePlan();
		(plan.renditions as Row[]).push({
			key: "v540",
			codec: "H264",
			ingestKey: "video",
			height: 540,
			bitrate: 1200000,
		});
		(plan.muxings as Row[]).push({
			key: "v540",
			kind: "FMP4",
			streamKey: "v540",
			segmentLength: 6,
			segmentNaming: "segment_%number%.m4s",
			initSegmentName: "init.mp4",
			destination: { outputKey: "origin", path: "out/v540" },
		});
		return plan;
	}

	function ladderSetup() {
		const t = setup({ plan: ladderPlan() });
		const list = t.browser.listObjects as ReturnType<typeof vi.fn>;
		list.mockImplementation(async ({ prefix }: { prefix: string }) => {
			const dir = prefix.includes("v540") ? "out/v540" : "out/v1080";
			return {
				prefixes: [],
				objects: [
					obj(`${dir}/init.mp4`, outputTime(t.fixture.job.createdAt, 60)),
					obj(`${dir}/segment_1.m4s`, outputTime(t.fixture.job.createdAt, 20)),
					obj(`${dir}/segment_2.m4s`, outputTime(t.fixture.job.createdAt, 10)),
				],
			};
		});
		return t;
	}

	it("does not read a switched endpoint between two renditions sharing a credential", async () => {
		const t = ladderSetup();
		const resolve = t.resolveCredential.getMockImplementation();
		if (!resolve) throw Error("missing fixture resolver");
		let outputReads = 0;
		t.resolveCredential.mockImplementation(async (id) => {
			const value = await resolve(id);
			return id === OUT_CRED && ++outputReads > 1
				? { ...value, config: { region: "us-west-2" } }
				: value;
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/v540/);
		expect(t.browser.listObjects).not.toHaveBeenCalledWith(
			expect.objectContaining({ prefix: "out/v540/" }),
		);
		expect(t.results).toHaveLength(1);
		expect(t.results[0]?.pooled).toMatchObject({
			live: {
				scoring: {
					status: "unavailable",
					included: 0,
					issues: expect.arrayContaining([
						"capture-incomplete",
						"capture-attempt-clock-unknown",
					]),
				},
			},
		});
	});

	/** The libvmaf pass for the rendition whose clip is named in the argv. */
	function scoreCall(calls: string[][], rendition: string): string | undefined {
		return calls
			.map((a) => a.join(" "))
			.find(
				(a) =>
					a.includes("libvmaf") &&
					a.includes("-filter_complex") &&
					a.includes(`cap-${rendition}.`),
			);
	}

	it("emits scale-to-reference + fps conform on the DISTORTED pad for a sub-source rendition", async () => {
		const t = ladderSetup();
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(res).toMatchObject({ status: "FINISHED", results: 2 });
		expect(
			t.vmafJob.update.mock.calls
				.map(([args]) => args.data)
				.filter((data) => "totalUnits" in data),
		).toEqual([
			{ totalUnits: 2, doneUnits: 0 },
			{ totalUnits: 2, doneUnits: 1 },
			{ totalUnits: 2, doneUnits: 2 },
		]);

		const score = scoreCall(t.calls, "v540");
		expect(score).toBeDefined();
		// The source ffprobe reported 1920×1080; the distorted 540p clip is scaled
		// UP to it, timed from its own first frame, and re-timed to the signature
		// fps the aligned reference was written at. The three nodes sit on [0:v]
		// — the distorted pad — before [dist].
		expect(score).toMatch(
			/\[0:v\]scale=1920:1080:flags=bicubic,setpts=PTS-STARTPTS,fps=30[^[]*\[dist\]/,
		);
	});

	it("scales to the SOURCE's real geometry — a 1280×720 source, not a hardcoded 1080p", async () => {
		// The conform must come from the probe, not from a constant: a 720p
		// feeder source with a 1080p-labelled ladder would otherwise be upscaled
		// to a reference that does not exist.
		const t = setup({ sourceSize: [1280, 720] });
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const score = scoreCall(t.calls, "v1080");
		expect(score).toContain("scale=1280:720:flags=bicubic");
	});

	it("fails the job when the reference source cannot be probed — never scores against an unknown geometry", async () => {
		const t = setup({ ffprobeExit: 1 });
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/ffprobe failed on the live reference source/);
		expect(t.job.status).toBe("ERROR");
	});
});

/**
 * HIGH-1, second half: live result rows wrote no `provenance` while VOD rows
 * carried both sides' identity + digest . A live score is
 * over a looping source that can be replaced under a running channel and over N
 * segments assembled at read time — the case where "which bytes" matters most.
 */
describe("live results record which bytes they scored (HIGH-1, ledger #199)", () => {
	type Provenance = {
		reference: { bucket: string; key: string; pinned: boolean; sha256: string };
		distorted: {
			bucket: string;
			keys: string[];
			segmentCount: number;
			container: string;
			pinned: boolean;
			sha256: string;
			bytes: number;
		};
	};

	it("names the feeder source and its digest as the reference side", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const prov = t.results[0]?.provenance as Provenance;
		expect(prov).toMatchObject({
			alignedReference: {
				sha256: createHash("sha256")
					.update("measured-aligned-clip")
					.digest("hex"),
			},
			rowEvidence: {
				version: 2,
				width: 1920,
				height: 1080,
				clock: { stride: 1, runs: [{ first: 0, count: 5 }] },
			},
		});
		expect(prov.reference).toMatchObject({
			bucket: "src-bucket",
			key: "src/loop.mp4",
			identity: {
				etag: '"A-etag"',
				versionId: "A-version",
				size: Buffer.byteLength("bytes:src/loop.mp4"),
			},
			pinned: true,
		});
		// The digest of the SOURCE'S OWN BYTES, not merely a well-formed hash: a
		// constant (or the digest of an empty stream) is also 64 hex chars, so a
		// shape assertion would accept a provenance that identifies nothing.
		expect(prov.reference.sha256).toBe(
			createHash("sha256")
				.update(Buffer.from("bytes:src/loop.mp4", "utf8"))
				.digest("hex"),
		);
	});

	it("names the captured segment keys, their count and the ASSEMBLED clip's digest as the distorted side", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const prov = t.results[0]?.provenance as Provenance;
		expect(prov.distorted).toMatchObject({
			bucket: "out-bucket",
			container: "FMP4",
			segmentCount: 2,
			pinned: true,
		});
		// Ordered as concatenated: the fMP4 init first, then the media fragments.
		expect(prov.distorted.keys).toEqual([
			"out/v1080/init.mp4",
			"out/v1080/segment_1.m4s",
			"out/v1080/segment_2.m4s",
		]);
		expect(prov.distorted.sha256).toMatch(/^[0-9a-f]{64}$/);
		// The digest is of the CLIP, not of one segment: the fake browser returns
		// `bytes:<key>` per object, so the clip is their concatenation.
		const expected = createHash("sha256")
			.update(
				Buffer.from(
					prov.distorted.keys.map((k) => `bytes:${k}`).join(""),
					"utf8",
				),
			)
			.digest("hex");
		expect(prov.distorted.sha256).toBe(expected);
		expect(prov.distorted.bytes).toBe(
			prov.distorted.keys.reduce((n, k) => n + `bytes:${k}`.length, 0),
		);
	});
});

describe("one rendition's failure leaves the others scored (ledger #213, review-331)", () => {
	it("scores v1080, names v720 as unscored with its reason, and ends ERROR with the scored row kept", async () => {
		// The first cut's cap THREW out of the whole job: every rendition after
		// the truncated one went unscored and the earlier rows sat under an
		// ERROR job, while the prose claimed "this rendition is not scored".
		const plan = livePlan();
		(plan.renditions as Row[]).push({
			key: "v720",
			codec: "H264",
			ingestKey: "video",
			height: 720,
			bitrate: 2500000,
		});
		(plan.muxings as Row[]).push({
			key: "v720",
			kind: "FMP4",
			streamKey: "v720",
			segmentLength: 6,
			segmentNaming: "segment_%number%.m4s",
			initSegmentName: "init.mp4",
			destination: { outputKey: "origin", path: "out/v720" },
		});
		const t = setup({ plan });
		const list = t.browser.listObjects as ReturnType<typeof vi.fn>;
		list.mockImplementation(async ({ prefix }: { prefix: string }) => {
			if (prefix.includes("v720")) {
				throw new Error(
					'live capture listing under "out/v720" was truncated at 200000 objects — the window would be a partial guess, so this rendition is not scored',
				);
			}
			return {
				prefixes: [],
				objects: [
					obj("out/v1080/init.mp4", outputTime(t.fixture.job.createdAt, 60)),
					obj(
						"out/v1080/segment_1.m4s",
						outputTime(t.fixture.job.createdAt, 20),
					),
					obj(
						"out/v1080/segment_2.m4s",
						outputTime(t.fixture.job.createdAt, 10),
					),
				],
			};
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/1 of 2 rendition\(s\) not scored \(1 scored and kept\)/);
		// The other rendition's row exists and names itself.
		expect(t.results).toHaveLength(1);
		expect(JSON.stringify(t.results[0])).toContain("v1080");
		expect(JSON.stringify(t.results[0])).not.toContain("v720");
		expect(t.job.status).toBe("ERROR");
		expect(String(t.job.error)).toMatch(/v720: .*truncated at 200000 objects/);
		expect(t.job).toMatchObject({ totalUnits: 2, doneUnits: 1 });
	});
});

/**
 * SHARED CAPTURE WINDOW.
 *
 * A live VMAF job used to re-read `deps.now` for the capture endpoint INSIDE
 * the per-rendition loop, so over a long multi-rendition download/score the
 * window drifted between renditions and the set was not compared over the same
 * wall-clock interval / the same scene. The job now seals ONE window and reads
 * every rendition over it. (The reference loop-boundary alignment recorded by
 * row 256 is a separate concern and is untouched here.)
 */
describe("windowFromNow — the job's single sealed window", () => {
	it("derives [now − windowSeconds, now] with a deterministic id", () => {
		const w = windowFromNow(VMAF_JOB_ID, "2026-06-18T12:00:00.000Z", 120);
		expect(w.to).toBe("2026-06-18T12:00:00.000Z");
		expect(w.from).toBe("2026-06-18T11:58:00.000Z");
		expect(w.captureWindowId).toMatch(/^[0-9a-f]{16}$/);
	});

	it("is stable for the same job + bounds and differs when the endpoint drifts", () => {
		const a = windowFromNow(VMAF_JOB_ID, "2026-06-18T12:00:00.000Z", 120);
		const b = windowFromNow(VMAF_JOB_ID, "2026-06-18T12:00:00.000Z", 120);
		const drifted = windowFromNow(VMAF_JOB_ID, "2026-06-18T12:00:05.000Z", 120);
		expect(b.captureWindowId).toBe(a.captureWindowId);
		// A 5s drift in the endpoint is a DIFFERENT comparable set.
		expect(drifted.captureWindowId).not.toBe(a.captureWindowId);
		expect(drifted.to).not.toBe(a.to);
	});
});

describe("captureWindowMismatches — the comparable-set seal (row #273)", () => {
	const w = (id: string, from: string, to: string): CaptureWindow => ({
		captureWindowId: id,
		from,
		to,
	});
	const jw = w(
		"abc0000000000000",
		"2026-06-18T11:58:00.000Z",
		"2026-06-18T12:00:00.000Z",
	);

	it("returns no mismatches when every rendition shares the job window", () => {
		expect(
			captureWindowMismatches(
				[
					{ renditionKey: "v1080", window: jw },
					{ renditionKey: "v720", window: { ...jw } },
					{ renditionKey: "v540", window: { ...jw } },
				],
				jw,
			),
		).toEqual([]);
	});

	it("names a rendition whose endpoint drifted (different `to`)", () => {
		const drift = w(
			"def0000000000000",
			"2026-06-18T11:58:05.000Z",
			"2026-06-18T12:00:05.000Z",
		);
		expect(
			captureWindowMismatches(
				[
					{ renditionKey: "v1080", window: jw },
					{ renditionKey: "v540", window: drift },
				],
				jw,
			),
		).toEqual(["v540"]);
	});

	it("names a rendition whose id drifted even when from/to coincide", () => {
		// The id is part of the identity — a set is not comparable unless all
		// three fields agree.
		expect(
			captureWindowMismatches(
				[
					{
						renditionKey: "v540",
						window: { ...jw, captureWindowId: "XXXXXXXXXXXXXXXX" },
					},
				],
				jw,
			),
		).toEqual(["v540"]);
	});
});

describe("live VMAF seals ONE capture window across all renditions (row #273)", () => {
	/** A 3-rung ladder (1080/720/540) with per-prefix segment listings. */
	function ladder3Plan(): Record<string, unknown> {
		const plan = livePlan();
		for (const [key, height, bitrate] of [
			["v720", 720, 2500000],
			["v540", 540, 1200000],
		] as const) {
			(plan.renditions as Row[]).push({
				key,
				codec: "H264",
				ingestKey: "video",
				height,
				bitrate,
			});
			(plan.muxings as Row[]).push({
				key,
				kind: "FMP4",
				streamKey: key,
				segmentLength: 6,
				segmentNaming: "segment_%number%.m4s",
				initSegmentName: "init.mp4",
				destination: { outputKey: "origin", path: `out/${key}` },
			});
		}
		return plan;
	}

	function ladder3Setup(nowValues: string[]) {
		const t = setup({ plan: ladder3Plan(), nowValues });
		const list = t.browser.listObjects as ReturnType<typeof vi.fn>;
		list.mockImplementation(async ({ prefix }: { prefix: string }) => {
			const dir = prefix.includes("v720")
				? "out/v720"
				: prefix.includes("v540")
					? "out/v540"
					: "out/v1080";
			return {
				prefixes: [],
				objects: [
					obj(`${dir}/init.mp4`, outputTime(t.fixture.job.createdAt, 60)),
					obj(`${dir}/segment_1.m4s`, outputTime(t.fixture.job.createdAt, 20)),
					obj(`${dir}/segment_2.m4s`, outputTime(t.fixture.job.createdAt, 10)),
				],
			};
		});
		return t;
	}

	it("uses admission for every rendition even if the worker clock is days later", async () => {
		// The clock ADVANCES between the ticks a per-target re-derivation would
		// read. The fixed job reads it once (the FIRST value) and every rendition
		// carries that one window; a drifting endpoint would give three windows.
		const ticks = [
			"2030-01-01T12:00:00.000Z",
			"2030-01-01T12:00:05.000Z",
			"2030-01-01T12:00:11.000Z",
			"2030-01-01T12:00:20.000Z",
		];
		const t = ladder3Setup([...ticks]);
		const res = await t.processor.process({ vmafJobId: VMAF_JOB_ID });

		expect(res).toMatchObject({ status: "FINISHED", results: 3 });
		expect(t.job.status).toBe("FINISHED");
		// Determined ONCE: the clock was read a single time for the whole job.
		expect(t.nowFn).toHaveBeenCalledTimes(1);

		const expected = windowFromNow(
			VMAF_JOB_ID,
			t.fixture.job.createdAt.toISOString(),
			120,
		);
		expect(t.results).toHaveLength(3);
		for (const r of t.results) {
			const live = (r.pooled as Row).live as Row;
			// All results use the interval sealed by admission.
			expect(live.captureWindow as CaptureWindow).toEqual(expected);
			// And its provenance records the SAME window, so the set is auditable.
			expect((r.provenance as Row).captureWindow as CaptureWindow).toEqual(
				expected,
			);
		}
		expect(expected.to).toBe(t.fixture.job.createdAt.toISOString());
	});
});

describe("live VMAF records the window tuple on both the result and its provenance (row #273)", () => {
	it("stamps captureWindow on pooled.live AND provenance, identical, from the original request", async () => {
		const t = setup({ now: "2030-01-01T12:00:00.000Z" });
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });

		const expected = windowFromNow(
			VMAF_JOB_ID,
			t.fixture.job.createdAt.toISOString(),
			120,
		);
		const live = (t.results[0]?.pooled as Row).live as Row;
		const prov = t.results[0]?.provenance as Row;
		// Result metadata carries the concrete window (not merely a shape): the
		// endpoint is admission and `from` trails it by windowSeconds.
		expect(live.captureWindow as CaptureWindow).toEqual(expected);
		expect((live.captureWindow as CaptureWindow).to).toBe(
			t.fixture.job.createdAt.toISOString(),
		);
		expect((live.captureWindow as CaptureWindow).from).toBe(
			outputTime(t.fixture.job.createdAt, 120),
		);
		// Provenance carries the SAME tuple — dropping it here leaves the row
		// unable to say which window it scored.
		expect(prov.captureWindow as CaptureWindow).toEqual(
			live.captureWindow as CaptureWindow,
		);
	});
});

describe("row #256 follow-up: the normalized loop is the reference", () => {
	const hdSizePin =
		resolveAvcHardware().encoder === "h264_vaapi"
			? "scale=1920:1080,format=nv12,hwupload"
			: "-s 1920x1080";
	const SOURCE_SHA = createHash("sha256")
		.update(Buffer.from("bytes:src/loop.mp4", "utf8"))
		.digest("hex");
	const PROFILE: Row = {
		version: 1,
		mode: "normalized",
		fps: 30,
		frames: 8,
		loopSeconds: 8 / 30,
		audioEndSec: 8 / 30,
		sourceSha256: SOURCE_SHA,
		normalizer: {
			version: 2,
			encoder: resolveAvcHardware().encoder,
			loopSha256: "c".repeat(64),
		},
		normalise: {
			width: 1920,
			height: 1080,
			frameRate: 30,
			profile: "main",
			sampleRate: 48000,
			channels: 2,
		},
		recordedAt: "2026-06-18T11:00:00.000Z",
	};
	const pushOf = (calls: string[][]) =>
		calls.find((a) => a.join(" ").includes("-f mpegts"))?.join(" ") ?? "";
	const normalizeOf = (calls: string[][]) =>
		calls
			.find(
				(a) =>
					a.join(" ").includes("-vf fps=") && a.join(" ").includes("loop.mp4"),
			)
			?.join(" ");

	it.each([
		"legacy acquisition",
		"other listener",
		"rewritten same-size seal",
		"superseded ingest",
		"retargeted run and feeder",
	])("rejects a matching spool with no verified push (%s) before touching storage", async (when) => {
		const t = setup({ loopProfile: PROFILE, spoolLoop: true });
		if (when === "legacy acquisition")
			delete (t.fixture.attempt.codecDecision as Row).liveVmafPushV1;
		if (when === "other listener")
			t.fixture.feeder.target = {
				url: "rtmp://203.0.113.19/live",
				streamKey: "other-secret",
			};
		if (when === "superseded ingest") t.fixture.run.encoderIp = "203.0.113.19";
		if (when === "retargeted run and feeder") {
			t.fixture.run.encoderIp = "203.0.113.19";
			t.fixture.feeder.target = {
				url: "rtmp://203.0.113.19/live",
				streamKey: t.fixture.run.streamKey,
			};
		}
		if (when === "rewritten same-size seal")
			t.fixture.feeder.sourceVersionId = "other-version";
		// An admission built from the changed rows must still fail the actual push evidence.
		t.fixture.job.params.liveSource = t.fixture.receipt();
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/reference cannot be verified/);
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(t.results).toHaveLength(0);
		expect(t.calls).toEqual([]);
		expect(JSON.stringify(t.job)).not.toMatch(/203\.0\.113|other-secret/);
	});
	it("reads the feeder's own loop from the spool when this process has it: no source download, the push ignores the edit list, the timeline is the profile's", async () => {
		const t = setup({ loopProfile: PROFILE, spoolLoop: true });
		const outcome = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(outcome.status).toBe("FINISHED");
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live).toMatchObject({
			referenceSource: "spool-loop",
			timeline: { source: "feeder-profile", frames: 8, holes: [] },
			masked: { frames: 0, share: 0 },
		});
		const push = pushOf(t.calls);
		expect(push).toContain("-ignore_editlist 1 -stream_loop");
		expect(push).toContain("loop.mp4");
		expect(push).not.toContain("source.mp4");
		expect(normalizeOf(t.calls)).toBeUndefined();
		const sourceReads = (
			t.browser.getObject as ReturnType<typeof vi.fn>
		).mock.calls
			.map((c) => (c[0] as { key: string }).key)
			.filter((k) => k === "src/loop.mp4");
		expect(sourceReads).toEqual([]);
		const prov = t.results[0]?.provenance as Row;
		expect(prov.reference).toBeNull();
		expect(prov.referenceSource).toBe("spool-loop");
	});

	it("rebuilds the loop from the source with the profile's pins when the spool has no copy", async () => {
		const t = setup({ loopProfile: PROFILE });
		const outcome = await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(outcome.status).toBe("FINISHED");
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live).toMatchObject({
			referenceSource: "renormalized-source",
			timeline: { source: "feeder-profile", frames: 8 },
		});
		const norm = normalizeOf(t.calls) ?? "";
		expect(norm).toContain("-vf fps=30,setpts=N/FRAME_RATE/TB");
		expect(norm).toContain(hdSizePin);
		expect(norm).toContain("-profile:v main");
		expect(norm).toContain("-ar 48000");
		expect(norm).toContain("-ac 2");
		expect(norm).toMatch(/source\.mp4 .*loop\.mp4/);
		expect(pushOf(t.calls)).toContain("-ignore_editlist 1 -stream_loop");
		const prov = t.results[0]?.provenance as Row;
		expect((prov.reference as Row).sha256).toBe(SOURCE_SHA);
		expect(prov.referenceSource).toBe("renormalized-source");
	});

	it.each([
		true,
		false,
	])("refuses an unverifiable legacy loop, even from a spool (%s)", async (spoolLoop) => {
		const t = setup({
			loopProfile: { ...PROFILE, normalizer: { version: 1 } },
			spoolLoop,
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/reference cannot be verified/);
		expect(t.calls).toEqual([]);
		expect(t.browser.getObject).not.toHaveBeenCalled();
	});
	it("refuses a rebuild with a different hardware backend", async () => {
		const encoder =
			resolveAvcHardware().encoder === "h264_vaapi"
				? "h264_nvenc"
				: "h264_vaapi";
		const t = setup({
			loopProfile: {
				...PROFILE,
				normalizer: { ...(PROFILE.normalizer as Row), encoder },
			},
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/different normalizer/);
		expect(normalizeOf(t.calls)).toBeUndefined();
	});

	it.each([
		true,
		false,
	])("rejects changed loop bytes even with matching frame count (spooled %s)", async (spoolLoop) => {
		const t = setup({
			spoolLoop,
			loopProfile: {
				...PROFILE,
				normalizer: {
					...(PROFILE.normalizer as Row),
					loopSha256: "d".repeat(64),
				},
			},
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/loop bytes differ/);
		expect(pushOf(t.calls)).toBe("");
	});

	it("refuses to rebuild from a source whose bytes are not the ones the feeder normalized", async () => {
		const t = setup({
			loopProfile: { ...PROFILE, sourceSha256: "f".repeat(64) },
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/reference cannot be verified/);
		expect(t.results).toHaveLength(0);
		expect(normalizeOf(t.calls)).toBeUndefined();
	});

	it("fails closed when the reference loop does not reproduce the profile's frame count", async () => {
		const t = setup({
			loopProfile: PROFILE,
			spoolLoop: true,
			loopProbeFrames: 9,
		});
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(/has 9 frames but the feeder pushed 8 \(spool-loop\)/);
		expect(t.results).toHaveLength(0);
		expect(pushOf(t.calls)).toBe("");
	});

	it("rebuilds an SRT push without the RTMP stereo pin when the profile carries no channel count", async () => {
		const { channels: _omit, ...pins } = PROFILE.normalise as Record<
			string,
			unknown
		>;
		const t = setup({
			plan: {
				...livePlan(),
				liveInput: { key: "main", kind: "SRT", mode: "LISTENER", port: 2088 },
			},
			loopProfile: { ...PROFILE, normalise: pins },
			feeder: {
				id: FEEDER_ID,
				liveChannelId: CHANNEL_ID,
				status: "PUSHING",
				protocol: "SRT_CALLER",
				sourceCredentialId: SRC_CRED,
				sourceBucket: "src-bucket",
				sourceKey: "src/loop.mp4",
				loopBoundaries: [],
				loopProfile: { ...PROFILE, normalise: pins },
				createdAt: new Date(),
			},
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const norm = normalizeOf(t.calls) ?? "";
		expect(norm).toContain(hdSizePin);
		expect(norm).not.toContain("-ac 2");
	});

	it("says so when the reproduced push measures a period other than the profile's (the profile is used)", async () => {
		// a 9-frame ring repeated 16× (144 ≥ 2·(8 + 60)) against a profile of 8
		const ring = [10, 80, 30, 60, 20, 70, 40, 50, 90];
		const t = setup({
			loopProfile: PROFILE,
			spoolLoop: true,
			pushedSig: Array.from({ length: 16 }, () => ring).flat(),
		});
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live.timeline).toMatchObject({ frames: 8 });
		expect(String(live.warning)).toContain(
			"measured a 9-frame period but the feeder's loop profile says 8",
		);
	});

	it("a session without a profile keeps the raw-source reproduction (no edit-list flag)", async () => {
		const t = setup();
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		const live = (t.results[0]?.pooled as Row).live as Row;
		expect(live.referenceSource).toBe("raw-source");
		expect(live.timeline).toMatchObject({ source: "container-probe" });
		expect(pushOf(t.calls)).not.toContain("-ignore_editlist");
		expect(pushOf(t.calls)).toContain("source.mp4");
	});
});

it("aborts live VMAF child work when reset removes the owning measurement", async () => {
	const t = setup();
	let started!: () => void;
	const didStart = new Promise<void>((resolve) => {
		started = resolve;
	});
	let aborted = false;
	vi.mocked(t.runner.run).mockImplementationOnce(
		async (_bin, _argv, options) => {
			started();
			return new Promise((resolve) => {
				options?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						resolve({ code: null, stdout: "", stderr: "" });
					},
					{ once: true },
				);
			});
		},
	);
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	await didStart;
	t.vmafJob.findUnique.mockResolvedValue(null);
	await expect(pending).resolves.toMatchObject({
		status: "MISSING",
		results: 0,
	});
	expect(aborted).toBe(true);
	expect(t.results).toEqual([]);
	expect(t.vmafJob.update).not.toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({ status: "ERROR" }),
		}),
	);
});

it("live reset cadence detects deletion within one hundred milliseconds", async () => {
	vi.useFakeTimers();
	const t = setup();
	let started!: () => void;
	const didStart = new Promise<void>((resolve) => {
		started = resolve;
	});
	let aborted = false;
	vi.mocked(t.runner.run).mockImplementationOnce(
		async (_bin, _argv, options) => {
			started();
			return new Promise((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						resolve({ code: null, stdout: "", stderr: "" });
					},
					{ once: true },
				),
			);
		},
	);
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	pending.catch(() => {});
	try {
		await didStart;
		t.vmafJob.findUnique.mockResolvedValue(null);
		await vi.advanceTimersByTimeAsync(99);
		expect(aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(aborted).toBe(true);
		await expect(pending).resolves.toMatchObject({
			status: "MISSING",
			results: 0,
		});
		expect(t.results).toEqual([]);
	} finally {
		t.vmafJob.findUnique.mockResolvedValue(null);
		await vi.advanceTimersByTimeAsync(2_000);
		await pending.catch(() => {});
		vi.useRealTimers();
	}
});

function preparationDeferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
it("waits for shared host capacity before Live storage, FFmpeg and capture-window I/O", async () => {
	const cpu = createResourceAdmission({
		capacityBytes: 4,
		availableBytes: () => 4,
	});
	const entered = preparationDeferred(),
		release = preparationDeferred();
	const holder = cpu.run(1, new AbortController().signal, async () => {
		entered.resolve();
		await release.promise;
	});
	await entered.promise;
	const execute = async <T>(
		plan: LocalResourcePlan,
		signal: AbortSignal,
		work: (signal: AbortSignal, assert: () => Promise<void>) => Promise<T>,
	) =>
		cpu.run(plan.exclusive ? 4 : 1, signal, () =>
			work(signal, async () => signal.throwIfAborted()),
		);
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
		execute,
	});
	const resolver = vi.fn(async () => {
		throw new Error("Borrowed Live work must not acquire a second lease");
	});
	const t = setup({
		localResources: resources,
		resolveLocalResources: resolver,
	});
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	try {
		await vi.waitFor(() =>
			expect(
				resources.begin(new AbortController().signal).report().queued,
			).toBeGreaterThan(0),
		);
		expect(t.browser.getObject).not.toHaveBeenCalled();
		expect(t.runner.run).not.toHaveBeenCalled();
		expect(t.nowFn).not.toHaveBeenCalled();
		t.vmafJob.findUnique.mockResolvedValue(null);
		expect(await pending).toMatchObject({ status: "MISSING" });
		expect(resolver).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		await holder;
		await pending.catch(() => {});
	}
});

it("holds the exclusive Live lease until aborted preparation children and files have drained", async () => {
	const lease = new AbortController();
	const entered = preparationDeferred(),
		aborted = preparationDeferred(),
		release = preparationDeferred();
	const events: string[] = [];
	let jobDir = "";
	const execute = async <T>(
		_plan: LocalResourcePlan,
		_signal: AbortSignal,
		work: (signal: AbortSignal, assert: () => Promise<void>) => Promise<T>,
	) => {
		events.push("lease");
		try {
			return await work(lease.signal, async () =>
				lease.signal.throwIfAborted(),
			);
		} finally {
			expect(existsSync(jobDir)).toBe(false);
			events.push("released");
		}
	};
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
		execute,
	});
	const t = setup({ localResources: resources });
	jobDir = join(workDir, VMAF_JOB_ID);
	const original = vi.mocked(t.runner.run).getMockImplementation();
	if (!original) throw new Error("Missing runner");
	vi.mocked(t.runner.run).mockImplementation(async (bin, args, options) => {
		if (args.join(" ").includes("signalstats")) {
			expect(options?.abortKillAfterMs).toBe(250);
			events.push("prep");
			entered.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener(
					"abort",
					() => {
						events.push("abort");
						aborted.resolve();
						resolve();
					},
					{ once: true },
				),
			);
			await release.promise;
			events.push("drained");
			return { code: null, stdout: "", stderr: "" };
		}
		return original(bin, args, options);
	});
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	const rejected = expect(pending).rejects.toThrow("preparation lease lost");
	try {
		await entered.promise;
		lease.abort(new Error("preparation lease lost"));
		await aborted.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(events).not.toContain("released");
	} finally {
		release.resolve();
		await rejected;
	}
	expect(events.indexOf("drained")).toBeLessThan(events.indexOf("released"));
	expect(t.results).toEqual([]);
	expect(resources.begin(new AbortController().signal).report()).toMatchObject({
		active: 0,
		queued: 0,
	});
});

it.each([
	"active",
	"headers",
] as const)("closes an aborted Live download (%s) before returning its shared lease", async (stage) => {
	const lease = new AbortController();
	const entered = preparationDeferred(),
		destroyed = preparationDeferred(),
		headers = preparationDeferred(),
		release = preparationDeferred();
	const events: string[] = [];
	const execute = async <T>(
		_plan: LocalResourcePlan,
		_signal: AbortSignal,
		work: (signal: AbortSignal, assert: () => Promise<void>) => Promise<T>,
	) => {
		try {
			return await work(lease.signal, async () =>
				lease.signal.throwIfAborted(),
			);
		} finally {
			events.push("released");
		}
	};
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
		execute,
	});
	const t = setup({ localResources: resources });
	const getObject = t.browser.getObject;
	if (!getObject) throw new Error("Missing storage fixture");
	vi.mocked(getObject).mockImplementationOnce(async () => {
		const stream = new Readable({
			read() {
				entered.resolve();
			},
			destroy(error, done) {
				events.push("destroy");
				destroyed.resolve();
				release.promise.then(() => {
					events.push("closed");
					done(error);
				});
			},
		});
		if (stage === "headers") {
			entered.resolve();
			await headers.promise;
		}
		return stream;
	});
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	const rejected = expect(pending).rejects.toThrow("download lease lost");
	try {
		await entered.promise;
		lease.abort(new Error("download lease lost"));
		headers.resolve();
		await destroyed.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(events).not.toContain("released");
		expect(t.runner.run).not.toHaveBeenCalled();
	} finally {
		headers.resolve();
		release.resolve();
		await rejected;
	}
	expect(events.indexOf("closed")).toBeLessThan(events.indexOf("released"));
	expect(t.results).toEqual([]);
});
it("waits before Live reference I/O without shifting the admitted capture window", async () => {
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
	});
	const holder = preparationDeferred(),
		entered = preparationDeferred(),
		blocker = resources.begin(new AbortController().signal);
	const blocking = blocker.prepared("other-job", async () => {
		entered.resolve();
		await holder.promise;
	});
	await entered.promise;
	const t = setup({ localResources: resources });
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	try {
		await vi.waitFor(() =>
			expect(
				blocker.report().queued > 0 ||
					(vi.mocked(t.browser.getObject)?.mock.calls.length ?? 0) > 0,
			).toBe(true),
		);
		expect(t.browser.getObject).not.toHaveBeenCalled();
		expect(t.runner.run).not.toHaveBeenCalled();
		expect(t.nowFn).not.toHaveBeenCalled();
		t.nowFn.mockReturnValue(outputTime(t.fixture.job.createdAt, -30));
	} finally {
		holder.resolve();
		await blocking;
	}
	expect(await pending).toMatchObject({ status: "FINISHED" });
	expect(
		(t.results[0]?.pooled as { live: { captureWindow: CaptureWindow } }).live
			.captureWindow.to,
	).toBe(t.fixture.job.createdAt.toISOString());
	expect(t.nowFn).toHaveBeenCalledTimes(1);
	expect(blocker.report().queued).toBe(0);
});

it("cancels queued Live preparation without starting storage or FFmpeg", async () => {
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
	});
	const holder = preparationDeferred(),
		entered = preparationDeferred(),
		blocker = resources.begin(new AbortController().signal);
	const blocking = blocker.prepared("other-job", async () => {
		entered.resolve();
		await holder.promise;
	});
	await entered.promise;
	const t = setup({ localResources: resources });
	const pending = t.processor.process({ vmafJobId: VMAF_JOB_ID });
	try {
		await vi.waitFor(() =>
			expect(
				blocker.report().queued > 0 ||
					(vi.mocked(t.browser.getObject)?.mock.calls.length ?? 0) > 0,
			).toBe(true),
		);
		expect(t.browser.getObject).not.toHaveBeenCalled();
		t.vmafJob.findUnique.mockResolvedValue(null);
		expect(await pending).toMatchObject({ status: "MISSING" });
		expect(t.runner.run).not.toHaveBeenCalled();
		expect(blocker.report().queued).toBe(0);
	} finally {
		holder.resolve();
		await blocking;
		await pending.catch(() => {});
	}
});

it("rejects Live result publication when execution authority is lost", async () => {
	const authority = vi.fn(async () => {
		throw new Error("Reservation lost before publication");
	});
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
		execute: async (_plan, signal, work) => work(signal, authority),
	});
	const t = setup({
		localResources: resources,
		resolveLocalResources: async (request) => {
			expect(request.options.scoring).toBeUndefined();
			return {
				threads: 1,
				concurrency: 1,
				estimatedBytes: 1024,
				exclusive: false,
				manualFallback: false,
			};
		},
	});
	await expect(t.processor.process({ vmafJobId: VMAF_JOB_ID })).rejects.toThrow(
		"Reservation lost before publication",
	);
	expect(t.results).toHaveLength(0);
	expect(authority).toHaveBeenCalled();
	expect(resources.begin(new AbortController().signal).report().queued).toBe(0);
});

it("preserves a distinct execution lease signal through the Live row-liveness wrapper", async () => {
	const lease = new AbortController();
	const resources = createLocalVmafResources({
		readResources: () => ({
			cpuCapacity: 4,
			budgetBytes: 4 * 1024 ** 3,
			reserveBytes: 0,
		}),
		execute: async (_plan, _signal, work) => work(lease.signal, async () => {}),
	});
	const t = setup({ localResources: resources });
	const ordinary = vi.mocked(t.runner.run).getMockImplementation();
	if (!ordinary) throw new Error("Missing runner fixture");
	vi.mocked(t.runner.run).mockImplementation(async (bin, argv, options) => {
		if (argv.join(" ").includes("libvmaf")) {
			lease.abort(new Error("Lease execution lost"));
			expect(options?.signal?.aborted).toBe(true);
			options?.signal?.throwIfAborted();
		}
		return ordinary(bin, argv, options);
	});
	await expect(t.processor.process({ vmafJobId: VMAF_JOB_ID })).rejects.toThrow(
		"Lease execution lost",
	);
	expect(t.results).toHaveLength(0);
	expect(resources.begin(new AbortController().signal).report().queued).toBe(0);
});

describe("picture sizes that libvmaf cannot score with a VMAF v1 model", () => {
	const v1 = "vmaf_v1.0.16_3d0h";
	const withV1 = (sourceSize: [number, number]) =>
		setup({
			sourceSize,
			job: { model: v1 },
			resolveModelPath: () => `/opt/vmaf/model/${v1}.json`,
		});
	const scoringRuns = (t: ReturnType<typeof setup>) =>
		vi
			.mocked(t.runner.run)
			.mock.calls.filter(
				([, argv]) =>
					argv.includes("-filter_complex") &&
					argv.join(" ").includes("libvmaf"),
			);

	it("refuses a source that is too small in every chroma layout before it captures anything", async () => {
		const t = withV1([200, 200]);
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(
			`VMAF model "${v1}" cannot score pictures of 200x200: it needs chroma planes of at least 80 samples in width and in height, and at least 216 pixels in width or in height. The two pictures are compared at the size of the reference. Use a model of the vmaf_v0.6.1 family, which scores smaller pictures, or a larger reference.`,
		);
		expect(t.job.status).toBe("ERROR");
		expect(String(t.job.error)).toContain("cannot score pictures of 200x200");
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(scoringRuns(t)).toHaveLength(0);
		expect(t.results).toHaveLength(0);
	});

	// A source whose sides differ, so that the size that the check is given
	// cannot be the wrong way round.
	it("names the width and the height of the source in that order", async () => {
		const t = withV1([200, 120]);
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow(
			`VMAF model "${v1}" cannot score pictures of 200x120: it needs chroma planes of at least 80 samples in width and in height, and at least 216 pixels in width or in height.`,
		);
		expect(t.browser.listObjects).not.toHaveBeenCalled();
		expect(scoringRuns(t)).toHaveLength(0);
	});

	it("scores the same source with a model that has no such limit", async () => {
		const t = setup({ sourceSize: [200, 200] });
		await t.processor.process({ vmafJobId: VMAF_JOB_ID });
		expect(t.job.status).toBe("FINISHED");
		expect(scoringRuns(t).length).toBeGreaterThan(0);
	});

	it("starts libvmaf for a source that only some chroma layouts can score, and names the limit when libvmaf meets it", async () => {
		// 256x144 is enough with 4:4:4 chroma and too small with 4:2:0. The
		// aligned reference's layout is not known before the run.
		const t = withV1([256, 144]);
		const raw = vi.mocked(t.runner.run).getMockImplementation();
		if (!raw) throw new Error("Missing runner fixture");
		vi.mocked(t.runner.run).mockImplementation(async (bin, argv, options) =>
			argv.includes("-filter_complex") && argv.join(" ").includes("libvmaf")
				? {
						code: null,
						stdout: "",
						stderr:
							"libvmaf ERROR SpEED: image too small, operating width or height is 0\n",
					}
				: raw(bin, argv, options),
		);
		await expect(
			t.processor.process({ vmafJobId: VMAF_JOB_ID }),
		).rejects.toThrow();
		expect(t.job.status).toBe("ERROR");
		expect(String(t.job.error)).toContain(
			`VMAF model "${v1}" cannot score pictures of 256x144: libvmaf reports that they are too small for its SpEED feature. The two pictures are compared at the size of the reference. Use a model of the vmaf_v0.6.1 family, which scores smaller pictures, or a larger reference.`,
		);
		expect(String(t.job.error)).not.toContain("libvmaf failed");
		expect(scoringRuns(t).length).toBeGreaterThan(0);
	});
});

it("CPU-only fails a saved Live measurement without claiming compute or overwriting a terminal result", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const t = setup();
	expect(await t.processor.process({ vmafJobId: VMAF_JOB_ID })).toMatchObject({
		status: "ERROR",
		results: 0,
	});
	expect(t.job).toMatchObject({ status: "ERROR", error: "LOCAL_GPU_DISABLED" });
	expect(t.vmafJob.update).not.toHaveBeenCalled();
	expect(t.results).toHaveLength(0);
	Object.assign(t.job, { status: "FINISHED", error: null });
	expect(await t.processor.process({ vmafJobId: VMAF_JOB_ID })).toMatchObject({
		status: "FINISHED",
	});
	expect(t.job.error).toBeNull();
});
