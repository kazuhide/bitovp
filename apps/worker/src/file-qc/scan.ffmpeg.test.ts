import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { qcProfileRulesSchema } from "@bitovp/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNodeProcessRunner } from "../feeder/process-runner";
import type { ProcessRunner } from "../feeder/supervisor";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { ffmpegVersion } from "./ffmpeg-version";
import { type FileQcGraphRules, fileQcFilterNames } from "./filter-graph";
import { readFileQcMediaInfoRange } from "./mediainfo-range";
import { scanFileQcSignals } from "./scan";
import { inspectFileQcStructure, normalizeFileQcStructure } from "./structure";
import { captureFileQcThumbnails, fileQcEvidenceDirectory } from "./thumbnails";
import { compareFileQcVideoTimelines } from "./timeline";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const mediaInfo =
	process.env.MEDIAINFO_PATH ?? "/usr/local/bin/bitovp-file-qc-mediainfo";

function present(binary: string, versionArg: string) {
	try {
		execFileSync(binary, [versionArg], { stdio: "ignore", timeout: 3_000 });
		return true;
	} catch {
		return false;
	}
}

const haveTools =
	present(ffmpeg, "-version") &&
	present(ffprobe, "-version") &&
	present(mediaInfo, "--Version");
const lavfi = (source: string) => ["-f", "lavfi", "-i", source];

function fixtureBox(bytes: Buffer, path: string[], occurrence = 0): Buffer {
	let box = bytes;
	for (const [depth, type] of path.entries()) {
		let found: Buffer | undefined;
		let remaining = depth === path.length - 1 ? occurrence : 0;
		for (let offset = 0; offset + 8 <= box.length; ) {
			const size = box.readUInt32BE(offset);
			expect(size).toBeGreaterThanOrEqual(8);
			expect(offset + size).toBeLessThanOrEqual(box.length);
			if (
				box.toString("ascii", offset + 4, offset + 8) === type &&
				remaining-- === 0
			) {
				found = box.subarray(offset + 8, offset + size);
				break;
			}
			offset += size;
		}
		if (!found) throw new Error(`Missing fixture box ${type}`);
		box = found;
	}
	return box;
}

function setSingleVideoEdit(
	bytes: Buffer,
	originalEndMs: number,
	endMs: number,
) {
	const edit = fixtureBox(bytes, ["moov", "trak", "edts", "elst"]);
	const movie = fixtureBox(bytes, ["moov", "mvhd"]);
	const track = fixtureBox(bytes, ["moov", "trak", "tkhd"]);
	expect(edit.readUInt32BE(0)).toBe(0);
	expect(edit.readUInt32BE(4)).toBe(1);
	expect(edit.readUInt32BE(8)).toBe(originalEndMs);
	expect(edit.readInt32BE(12)).toBe(0);
	expect(edit.readUInt32BE(16)).toBe(1 << 16);
	expect(movie[0]).toBe(0);
	expect(track[0]).toBe(0);
	expect(movie.readUInt32BE(12)).toBe(1_000);
	expect(movie.readUInt32BE(16)).toBe(originalEndMs);
	expect(track.readUInt32BE(20)).toBe(originalEndMs);
	edit.writeUInt32BE(endMs, 8);
	movie.writeUInt32BE(endMs, 16);
	track.writeUInt32BE(endMs, 20);
}

describe.skipIf(!haveTools)("File QC with real FFmpeg and MediaInfo", () => {
	let version: string;
	beforeAll(async () => {
		version = await ffmpegVersion(ffmpeg);
	});
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "file-qc media:"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	function media(name: string, args: string[]) {
		const file = join(root, name);
		execFileSync(
			ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-filter_threads",
				"1",
				"-filter_complex_threads",
				"1",
				...args,
				"-threads",
				"1",
				file,
			],
			{ stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 },
		);
		return file;
	}

	async function inspect(file: string, rules?: FileQcGraphRules) {
		const structure = await inspectFileQcStructure(file);
		const { analysis, exitCode } = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: file,
			scratchDir: root,
			structure,
			rules,
		});
		expect(
			exitCode,
			JSON.stringify({
				decode: analysis.decodeErrors.evidence.slice(0, 3),
				process: analysis.processErrors.evidence.slice(0, 3),
			}),
		).toBe(0);
		expect(analysis.completed).toBe(true);
		expect(analysis.progress.ended).toBe(true);
		expect(analysis.decodeErrors.count).toBe(0);
		expect(analysis.processErrors.count).toBe(0);
		expect(await readdir(root)).toEqual([file.slice(root.length + 1)]);
		return { structure, analysis };
	}

	it("keeps v2 signal data identical during native 10-bit video and stereo shadow measurement", async () => {
		const inputPath = media("dual.mov", [
			...lavfi("color=black:s=96x64:d=4:r=24"),
			...lavfi("anullsrc=r=48000:cl=stereo:d=4"),
			"-c:v",
			"v210",
			"-pix_fmt",
			"yuv422p10le",
			"-c:a",
			"pcm_s24le",
		]);
		const structure = await inspectFileQcStructure(inputPath);
		const native = createNodeProcessRunner();
		const stderr: Uint8Array[] = [],
			stdout: Uint8Array[] = [],
			clock: Uint8Array[] = [];
		const capture: ProcessRunner = {
			...native,
			async run(bin, args, o) {
				const out = o?.extraOutput;
				if (!out) throw Error("Missing presentation clock");
				return native.run(bin, args, {
					...o,
					onStderrChunk: (b) => {
						stderr.push(b);
						o?.onStderrChunk?.(b);
					},
					onStdoutChunk: (b) => {
						stdout.push(b);
						o?.onStdoutChunk?.(b);
					},
					extraOutput: {
						...out,
						onChunk: (b) => {
							clock.push(b);
							out.onChunk(b);
						},
					},
				});
			},
		};
		// Replay the actual process with the same addresses and throughput but
		// without the private branch. Rebind only the per-scan filter nonce.
		const replay: ProcessRunner = {
			...native,
			async run(_bin, args, o) {
				const nonce = /idet@v0_([0-9a-f]{32})/u.exec(args.join(" "))?.[1];
				if (!nonce) throw Error("Missing filter nonce");
				const lines = Buffer.concat(stderr).toString().split("\n");
				const publicLines = lines.filter(
					(line) => !/^\[(?:videoqc@v9|audioqc@a9\d{3}|tpad@v9)_/u.test(line),
				);
				expect(publicLines.length).toBeLessThan(lines.length);
				o?.onStderrChunk?.(
					Buffer.from(
						publicLines
							.join("\n")
							.replaceAll(/_([0-9a-f]{32})(?= @ 0x)/gu, `_${nonce}`),
					),
				);
				o?.onStdoutChunk?.(Buffer.concat(stdout));
				o?.extraOutput?.onChunk(Buffer.concat(clock));
				o?.extraOutput?.onEnd();
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		const run = (shadow: boolean, supervisedRunner?: ProcessRunner) =>
			scanFileQcSignals({
				supervisedRunner,
				inputPath,
				structure,
				scratchDir: root,
				ffmpegVersion: version,
				captureTimeline: true,
				rules: {
					shadow,
					loudness: true,
					loudnessTimeSeries: true,
					stereoPhase: true,
					captureScene: true,
					captureAudioClock: true,
				},
			});
		const baseline = await run(false),
			observed = await run(true, capture);
		expect(baseline.exitCode).toBe(0);
		expect(observed.exitCode).toBe(0);
		expect(baseline.buildShadow).toBeUndefined();
		expect(observed.timeline).toStrictEqual(baseline.timeline);
		// Native process addresses and execution speed are transient diagnostics.
		const canonical = (v: unknown) =>
			JSON.stringify(v, (k, x) =>
				k === "speed" || k === "pointer" ? undefined : x,
			);
		expect(canonical(observed.analysis)).toEqual(canonical(baseline.analysis));
		const profile = qcProfileRulesSchema.parse({
			formatVersion: 1,
			standardProfile: "STANDARD_FULL_GUARD",
		});
		const report = (scan: typeof baseline) =>
			evaluateFileQcSignals({
				structure,
				analysis: scan.analysis,
				observedVideoTimeline: scan.timeline,
				profile,
				artifactConstraints: [],
				direction: "INTAKE",
				requiresSignals: true,
				signal: new AbortController().signal,
			});
		const reference = await report(baseline),
			measured = await report(observed);
		expect(reference.findings.length).toBeGreaterThan(0);
		expect(canonical(measured)).toBe(canonical(reference));
		const exact = await run(false, replay);
		expect(JSON.stringify(await report(exact))).toBe(JSON.stringify(measured));
		const failed = await run(true, {
			...replay,
			async run(_bin, _args, o) {
				o?.extraOutput?.onEnd();
				return { code: null, stdout: "", stderr: "" };
			},
		});
		expect((await report(failed)).findings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					ruleId: "MEDIA_SIGNAL_SCAN_INCOMPLETE",
					severity: "FATAL",
				}),
			]),
		);
		expect((await failed.buildShadow?.())?.overallStatus).toBe(
			"INVALID_OR_INCOMPLETE",
		);
		const draft = await observed.buildShadow?.();
		expect(draft?.payloads[0]?.eventsJson).toContainEqual(
			expect.objectContaining({
				kind: "aqc_low",
				rms_in: null,
				isNegInf: true,
			}),
		);
		expect(draft).toMatchObject({
			overallStatus: "COMPLETE",
			receiptsJson: {
				streams: [
					{
						detector: "AUDIOQC",
						status: "COMPLETE",
						observedCount: 2,
						shortTerm: {
							status: "MEASURED",
							maxShortTermCentiLufs: -17228,
							firstMaxWindowIndex: 30,
							windowEndSample: 144000,
						},
						allDigitalZero: "TRUE",
					},
					{
						detector: "VIDEOQC",
						status: "COMPLETE",
						observedCount: 1,
						init: { depth: "10" },
						done: { frames: "96" },
					},
				],
			},
			reconciliationJson: {
				streams: [
					{
						tier: "T2",
						componentCounts: { matched: 1 },
						novelObservations: { mute: 1 },
					},
					{ tier: "T1", componentCounts: { matched: 1 } },
				],
			},
		});
	});

	type Vp9Clock = {
		fps: number;
		frames: number;
		blackAt: number;
		blackUntil?: number;
	};

	function vp9AtClock(
		ivf: Buffer,
		{ fps, frames, blackAt, blackUntil = frames }: Vp9Clock,
	) {
		const header = Buffer.from(ivf.subarray(0, 32));
		const pictures: Buffer[] = [];
		for (let offset = header.length; offset < ivf.length; ) {
			const bytes = ivf.readUInt32LE(offset);
			const next = offset + 12 + bytes;
			pictures.push(ivf.subarray(offset, next));
			offset = next;
		}
		expect(pictures).toHaveLength(6);
		header.writeUInt32LE(fps, 16);
		header.writeUInt32LE(frames, 24);
		return Buffer.concat([
			header,
			...Array.from({ length: frames }, (_, index) => {
				const sample = pictures[index >= blackAt && index < blackUntil ? 3 : 0];
				if (!sample) throw new Error("Missing synthetic VP9 frame");
				const packet = Buffer.from(sample);
				packet.writeBigUInt64LE(BigInt(index), 4);
				return packet;
			}),
		]);
	}

	async function vp9Mp4(
		movFlags: string,
		{
			clock,
			videoDelaySeconds,
			audioInputs,
		}: {
			clock?: Vp9Clock;
			videoDelaySeconds?: number;
			audioInputs?: readonly string[][];
		} = {},
	) {
		const source = join(root, "generated.ivf");
		// Six VP9 keyframes from 16×16 white and black lavfi
		// colors at 4 fps. The fixture needs no VP9 encoder in the Worker image.
		const ivf = Buffer.from(
			"REtJRgAAIABWUDkwEAAQAAQAAAABAAAABgAAAAAAAAAcAAAAAAAAAAAAAACCSYNCAADwAPYAOCQc" +
				"GFAAADBgAAAQv//8lNAAHAAAAAEAAAAAAAAAgkmDQgAA8AD2ADgkHBhQAAAwYAAAEL///JTQABwA" +
				"AAACAAAAAAAAAIJJg0IAAPAA9gA4JBwYUAAAMGAAABC///yU0AAcAAAAAwAAAAAAAACCSYNCAADw" +
				"APYAOCQcGFAAADBgAAAQv//869gAHAAAAAQAAAAAAAAAgkmDQgAA8AD2ADgkHBhQAAAwYAAAEL//" +
				"/OvYABwAAAAFAAAAAAAAAIJJg0IAAPAA9gA4JBwYUAAAMGAAABC///zr2AA=",
			"base64",
		);
		await writeFile(source, clock ? vp9AtClock(ivf, clock) : ivf);
		const audio =
			audioInputs ??
			(videoDelaySeconds === undefined
				? []
				: [lavfi("sine=frequency=440:sample_rate=48000:duration=2.5")]);
		const file = media("vp9.mp4", [
			...(videoDelaySeconds === undefined
				? []
				: ["-itsoffset", String(videoDelaySeconds)]),
			"-f",
			"ivf",
			"-i",
			source,
			...audio.flat(),
			...(audio.length > 0
				? [
						"-map",
						"0:v",
						...audio.flatMap((_, index) => ["-map", `${index + 1}:a`]),
						"-c:a",
						"aac",
					]
				: []),
			"-c:v",
			"copy",
			"-movflags",
			movFlags,
			// The edit-list fixtures read and write movie ticks as milliseconds.
			// FFmpeg 9.1 otherwise derives this clock from the input tracks.
			"-movie_timescale",
			"1000",
			...(clock ? ["-video_track_timescale", "12288"] : []),
		]);
		await rm(source);

		return file;
	}

	it.each([
		{ name: "regular MP4", movFlags: "+faststart" },
		{ name: "fragmented MP4", movFlags: "+delay_moov+frag_keyframe" },
	])("keeps declared duration after the VP9 parser in $name", async ({
		movFlags,
	}) => {
		const file = await vp9Mp4(movFlags);
		const { structure, analysis } = await inspect(file);
		expect(structure.video[0]?.codec).toBe("vp9");
		expect(analysis.video[0]?.black).toEqual([{ startMs: 750, endMs: 1500 }]);
		expect(analysis.durationMs).toBe(1500);
	});

	it("keeps the decoded terminal interval when fragmented VP9 video starts after audio", async () => {
		const file = await vp9Mp4("+delay_moov+frag_keyframe", {
			videoDelaySeconds: 1,
		});
		const bytes = await readFile(file);
		const movie = fixtureBox(bytes, ["moov", "mvhd"]);
		const edit = fixtureBox(bytes, ["moov", "trak", "edts", "elst"]);
		expect(movie[0]).toBe(0);
		expect(movie.readUInt32BE(12)).toBe(1_000);
		expect(edit.readUInt32BE(0)).toBe(0);
		expect(edit.readUInt32BE(4)).toBe(2);
		expect([
			edit.readUInt32BE(8),
			edit.readInt32BE(12),
			edit.readUInt32BE(16),
		]).toEqual([1_000, -1, 1 << 16]);
		expect([
			edit.readUInt32BE(20),
			edit.readInt32BE(24),
			edit.readUInt32BE(28),
		]).toEqual([0, 0, 1 << 16]);

		const { structure, analysis } = await inspect(file);
		expect(structure.video[0]).toMatchObject({ codec: "vp9", startMs: 1_000 });
		expect(analysis.video[0]?.black).toEqual([
			{ startMs: 1_750, endMs: 2_500 },
		]);
	});

	it("keeps the exact sample end when the regular MP4 edit extends slightly past it", async () => {
		const file = await vp9Mp4("+faststart", {
			clock: { fps: 24, frames: 37, blackAt: 24 },
		});
		const bytes = await readFile(file);
		const edit = fixtureBox(bytes, ["moov", "trak", "edts", "elst"]);
		expect(edit.readUInt32BE(8)).toBe(1542);
		const { analysis } = await inspect(file, { minimumBlackMs: 500 });
		expect(analysis.video[0]?.black).toEqual([{ startMs: 1000, endMs: 1542 }]);
	});

	it("withholds a fragmented MP4 terminal measurement when an edit sets a finite presentation end", async () => {
		const file = await vp9Mp4("+delay_moov+frag_keyframe", {
			clock: { fps: 4, frames: 8, blackAt: 3, blackUntil: 6 },
			videoDelaySeconds: 0,
		});
		const bytes = await readFile(file);
		// The first white frame after the black is beyond the authored endpoint.
		setSingleVideoEdit(bytes, 0, 1375);
		const edited = join(root, "edited-presentation.mp4");
		await writeFile(edited, bytes);
		const structure = await inspectFileQcStructure(edited);
		for (const signalScan of ["FULL", "TARGETED"] as const) {
			const { analysis, exitCode } = await scanFileQcSignals({
				ffmpegVersion: version,
				inputPath: edited,
				scratchDir: root,
				structure,
				rules: {
					signalScan,
					minimumBlackMs: 700,
					loudnessTimeSeries: true,
				},
			});
			expect(exitCode).toBe(0);
			expect(
				analysis,
				JSON.stringify({
					decode: analysis.decodeErrors.evidence,
					process: analysis.processErrors.evidence,
				}),
			).toMatchObject({
				completed: false,
				video: [{ black: [] }],
				decodeErrors: { count: 0 },
			});
			expect(analysis.processErrors.evidence).toContainEqual(
				expect.objectContaining({
					message: "File QC video presentation unverified: stream=0",
				}),
			);
			expect(analysis.audio[0]?.observedEndMs).toBeGreaterThan(2000);
			expect(analysis.audio[0]?.loudness).toEqual(
				expect.objectContaining({ integratedCentiLufs: expect.any(Number) }),
			);
			expect(analysis.audio[0]?.loudnessSamples.length).toBeGreaterThan(0);
		}
	});

	it.each([
		"FULL",
		"TARGETED",
	] as const)("withholds only AAC affected by a finite fragmented MP4 presentation edit in %s", async (signalScan) => {
		const file = await vp9Mp4("+delay_moov+frag_keyframe", {
			audioInputs: [
				lavfi(
					"sine=frequency=440:sample_rate=48000:duration=2.5,volume='if(lt(t,1.2),0.05,1)':eval=frame",
				),
				[
					"-itsoffset",
					"0.5",
					...lavfi("sine=frequency=880:sample_rate=44100:duration=2.5"),
				],
			],
		});
		const bytes = await readFile(file);
		const movie = fixtureBox(bytes, ["moov", "mvhd"]);
		const audio = fixtureBox(bytes, ["moov", "trak"], 1);
		const audioHeader = fixtureBox(audio, ["tkhd"]);
		const priming = fixtureBox(audio, ["edts", "elst"]);
		const delayed = fixtureBox(bytes, ["moov", "trak"], 2);
		const delayEdit = fixtureBox(delayed, ["edts", "elst"]);
		expect(movie[0]).toBe(0);
		expect(movie.readUInt32BE(12)).toBe(1_000);
		expect(fixtureBox(audio, ["mdia", "hdlr"]).toString("ascii", 8, 12)).toBe(
			"soun",
		);
		expect(fixtureBox(audio, ["mdia", "mdhd"]).readUInt32BE(12)).toBe(48_000);
		expect(fixtureBox(delayed, ["mdia", "mdhd"]).readUInt32BE(12)).toBe(44_100);
		expect([
			priming.readUInt32BE(0),
			priming.readUInt32BE(4),
			priming.readUInt32BE(8),
			priming.readInt32BE(12),
			priming.readUInt32BE(16),
		]).toEqual([0, 1, 0, 1_024, 1 << 16]);
		expect([
			delayEdit.readUInt32BE(4),
			delayEdit.readUInt32BE(8),
			delayEdit.readInt32BE(12),
			delayEdit.readUInt32BE(16),
			delayEdit.readUInt32BE(20),
			delayEdit.readInt32BE(24),
			delayEdit.readUInt32BE(28),
		]).toEqual([2, 476, -1, 1 << 16, 0, 0, 1 << 16]);

		const rules = {
			signalScan,
			loudness: true,
			loudnessTimeSeries: true,
			minimumFreezeMs: 400,
		};
		const { analysis: original } = await inspect(file, rules);
		if (signalScan === "FULL") {
			expect(original.video[0]?.black.at(-1)).toEqual({
				startMs: 750,
				endMs: 1_500,
			});
			expect(original.video[0]?.freeze.at(-1)?.endMs).toBe(1_500);
		}
		const [primedTrack, delayedTrack] = original.audio;
		expect(primedTrack?.loudness?.integratedCentiLufs).toBeGreaterThan(-3_500);
		expect(delayedTrack?.loudness?.integratedCentiLufs).toEqual(
			expect.any(Number),
		);
		expect(delayedTrack?.loudnessSamples.length).toBeGreaterThan(0);

		// Preserve the priming edit, declare a 1 s presentation and leave the
		// louder tail in valid fragments so the decoder can expose the mismatch.
		expect(audioHeader[0]).toBe(0);
		expect(audioHeader.readUInt32BE(20)).toBe(0);
		priming.writeUInt32BE(1_000, 8);
		audioHeader.writeUInt32BE(1_000, 20);
		const edited = join(root, "edited-aac-presentation.mp4");
		await writeFile(edited, bytes);
		const structure = await inspectFileQcStructure(edited);
		const { analysis, exitCode } = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: edited,
			scratchDir: root,
			structure,
			rules,
		});
		expect(exitCode, signalScan).toBe(0);
		expect(
			{
				completed: analysis.completed,
				loudness: analysis.audio[0]?.loudness,
			},
			signalScan,
		).toEqual({ completed: false, loudness: null });
		expect(analysis.decodeErrors.count).toBe(0);
		expect(analysis.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "File QC audio presentation unverified: stream=1",
			}),
		);
		expect(analysis.audio[0]).toMatchObject({
			track: { stream: 1 },
			silence: [],
			channels: [],
			overall: null,
			loudnessSamples: [],
			phaseSamples: [],
		});
		expect(analysis.audio[0]?.observedEndMs).toBeUndefined();
		expect(analysis.audio[1]).toMatchObject({
			track: { stream: 2 },
			loudness: delayedTrack?.loudness,
			loudnessSamples: delayedTrack?.loudnessSamples,
			observedEndMs: delayedTrack?.observedEndMs,
		});
		if (signalScan === "FULL") {
			expect(analysis.video[0]).toMatchObject({
				black: original.video[0]?.black,
				freeze: original.video[0]?.freeze,
				openFreezeAtMs: null,
			});
		}
	});

	it("captures a one-frame difference in the same FFmpeg scan", async () => {
		const input = lavfi("testsrc2=s=64x64:r=30000/1001:d=2.1");
		const original = media("reference.mov", [
			...input,
			"-frames:v",
			"60",
			"-c:v",
			"mpeg4",
		]);
		const trimmed = media("trimmed.mov", [
			...input,
			"-vf",
			"trim=start_frame=1:end_frame=60,setpts=PTS-STARTPTS",
			"-c:v",
			"mpeg4",
		]);

		async function capture(path: string) {
			const structure = await inspectFileQcStructure(path);
			const result = await scanFileQcSignals({
				ffmpegVersion: version,
				inputPath: path,
				scratchDir: root,
				structure,
				captureTimeline: true,
			});
			expect(result.exitCode).toBe(0);
			expect(result.timeline).not.toBeNull();
			return result.timeline;
		}

		const expected = await capture(original);
		const output = await capture(trimmed);
		expect(expected?.frameCount).toBe(60);
		expect(output?.frameCount).toBe(59);
		expect(
			compareFileQcVideoTimelines({
				expected,
				output,
				// This fixture deliberately rebases a trim of exactly one frame.
				outputToExpectedOffsetSeconds: { num: 1001, den: 30000 },
			}),
		).toMatchObject({
			status: "DIFFERENT",
			frameDelta: -1,
			missingPosition: "LEADING",
		});
		expect((await readdir(root)).sort()).toEqual([
			"reference.mov",
			"trimmed.mov",
		]);
	});

	it("checks real container tracks, timecode and rational timing before the scan", async () => {
		const file = media("master.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=1.6"),
			...lavfi("sine=frequency=440:sample_rate=48000:duration=1.6"),
			"-map",
			"0:v",
			"-map",
			"1:a",
			"-c:v",
			"mpeg4",
			"-c:a",
			"pcm_s16le",
			"-timecode",
			"01:00:00:00",
		]);
		const { structure, analysis } = await inspect(file);
		expect(structure.tools.ffprobeVersion).toEqual(expect.any(String));
		expect(structure.tools.mediaInfoVersion).toEqual(expect.any(String));
		expect(structure.video[0]).toMatchObject({
			index: 0,
			width: 160,
			height: 96,
			frameRate: { num: 25, den: 1 },
			standardFrameRate: true,
			declaredFrameCount: 40,
		});
		expect(structure.audio[0]).toMatchObject({
			index: 1,
			channels: 1,
			sampleRate: 48_000,
			isDolbyE: false,
		});
		expect(structure.timecode.mediaInfoTracks).toContainEqual(
			expect.objectContaining({ first: "01:00:00:00" }),
		);
		expect(
			analysis.video[0]?.idet.some(
				({ counts }) =>
					counts.tff + counts.bff + counts.progressive + counts.undetermined >
					0,
			),
		).toBe(true);
		expect(JSON.stringify(structure)).not.toContain(root);
	});

	it("keeps source sample durations for strict MOV inspection with reordered VFR frames", () => {
		const file = media("reordered-vfr.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=0.4"),
			"-vf",
			"setpts='if(gte(N,4),N+2,N)'",
			"-fps_mode",
			"passthrough",
			"-c:v",
			"mpeg4",
			"-bf",
			"2",
			"-g",
			"12",
			"-video_track_timescale",
			"1000",
			"-use_editlist",
			"0",
		]);
		const packets = (options: string[]) =>
			JSON.parse(
				execFileSync(
					ffprobe,
					[
						"-v",
						"error",
						...options,
						"-show_entries",
						"packet=pts,dts,duration",
						"-of",
						"json",
						file,
					],
					{ encoding: "utf8", timeout: 15_000 },
				),
			).packets as { pts: number; dts: number; duration: number }[];
		const playback = packets([]);
		const strict = packets(["-err_detect", "explode"]);
		expect(strict).toHaveLength(10);
		// FFmpeg 9.1 derives playback durations from the next presentation
		// timestamp. The source's 120 ms decode interval belongs to DTS 160.
		expect(playback[4]).toEqual({ pts: 360, dts: 160, duration: 40 });
		expect(strict[4]).toEqual({ pts: 360, dts: 160, duration: 120 });
		expect(
			strict.slice(0, -1).map(({ dts, duration }) => dts + duration),
		).toEqual(strict.slice(1).map(({ dts }) => dts));
	});

	it("keeps the presentation end of MOV frames decoded out of order", async () => {
		const file = media("presentation-order.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			...lavfi("color=black:s=160x96:r=25:d=0.56"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map",
			"[v]",
			"-c:v",
			"libx264",
			"-crf",
			"14",
			"-bf",
			"3",
			"-x264-params",
			"b-adapt=0:scenecut=0",
		]);
		const ctts = fixtureBox(await readFile(file), [
			"moov",
			"trak",
			"mdia",
			"minf",
			"stbl",
			"ctts",
		]);
		const packets = execFileSync(
			ffprobe,
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"packet=pts",
				"-of",
				"csv=p=0",
				file,
			],
			{ encoding: "utf8", timeout: 15_000 },
		)
			.trim()
			.split("\n")
			.map(Number);
		expect(ctts.readUInt32BE(4)).toBeGreaterThan(1);
		expect(packets).toHaveLength(39);
		expect(
			packets.some((pts, index) => {
				const previous = packets[index - 1];
				return previous !== undefined && pts < previous;
			}),
		).toBe(true);
		const { analysis } = await inspect(file, { minimumBlackMs: 500 });
		expect(analysis.video[0]?.black).toEqual([{ startMs: 1000, endMs: 1560 }]);
	});

	it.each([
		1000, 25,
	])("withholds a partial MOV edit end with a %i Hz video clock", async (timeScale) => {
		const aligned = media("frame-aligned-edit.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			...lavfi("color=black:s=160x96:r=25:d=0.52"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map",
			"[v]",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-g",
			"1",
			"-movie_timescale",
			"1000",
			"-video_track_timescale",
			String(timeScale),
			"-use_editlist",
			"1",
		]);
		const exact = await inspect(aligned, { minimumBlackMs: 500 });
		expect(exact.analysis).toMatchObject({
			completed: true,
			video: [{ black: [{ startMs: 1_000, endMs: 1_520 }] }],
		});

		const bytes = await readFile(aligned);
		// Author a shorter, unit-rate presentation without altering the samples.
		const presentationEndMs = 1495;
		setSingleVideoEdit(bytes, 1520, presentationEndMs);
		const clipped = join(root, "partial-terminal-edit.mov");
		await writeFile(clipped, bytes);

		const probe = JSON.parse(
			execFileSync(
				ffprobe,
				[
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=time_base,duration_ts:packet=pts,duration",
					"-of",
					"json",
					clipped,
				],
				{ encoding: "utf8", timeout: 15_000 },
			),
		);
		expect(probe.streams).toEqual([
			{
				time_base: `1/${timeScale}`,
				duration_ts: Math.round((presentationEndMs * timeScale) / 1000),
			},
		]);
		expect(probe.packets).toHaveLength(timeScale === 25 ? 37 : 38);
		expect(probe.packets.at(-1)).toEqual(
			timeScale === 25 ? { pts: 36, duration: 1 } : { pts: 1480, duration: 40 },
		);
		const structure = await inspectFileQcStructure(clipped, {
			ffprobePath: ffprobe,
			mediaInfoPath: mediaInfo,
		});
		const { analysis } = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: clipped,
			scratchDir: root,
			structure,
			ffmpegPath: ffmpeg,
			rules: { minimumBlackMs: 500 },
		});
		expect(analysis).toMatchObject({
			completed: false,
			video: [{ black: [] }],
			decodeErrors: { count: 0 },
		});
		expect(analysis.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "Decoded video frame end is unavailable",
			}),
		);
	});

	it("uses bounded fragment defaults for the last MP4 frame", async () => {
		const file = media("fragmented.mp4", [
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			...lavfi("color=black:s=160x96:r=25:d=0.64"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map",
			"[v]",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-g",
			"25",
			"-movflags",
			"+empty_moov+default_base_moof+frag_keyframe+global_sidx",
		]);
		const bytes = await readFile(file);
		const tfhd = fixtureBox(bytes, ["moof", "traf", "tfhd"]);
		expect(tfhd.readUIntBE(1, 3) & 8).toBe(8);
		expect(fixtureBox(bytes, ["sidx"]).length).toBeGreaterThanOrEqual(24);
		const { analysis } = await inspect(file, { minimumBlackMs: 500 });
		expect(analysis.video[0]?.black).toEqual([{ startMs: 1000, endMs: 1640 }]);
	});

	it("returns the same raw and normalized MediaInfo over local and range input", async () => {
		const file = media("range-master.mov", [
			...lavfi("testsrc2=s=320x180:r=30000/1001:d=3.003"),
			...lavfi("sine=frequency=440:sample_rate=48000:duration=3.003"),
			"-map",
			"0:v",
			"-map",
			"1:a",
			"-c:v",
			"prores_ks",
			"-profile:v",
			"2",
			"-pix_fmt",
			"yuv422p10le",
			"-c:a",
			"pcm_s24le",
			"-ac",
			"2",
			"-timecode",
			"01:00:00;00",
		]);
		const childOptions = {
			encoding: "utf8" as const,
			maxBuffer: 4 * 1024 ** 2,
			timeout: 10_000,
		};
		const ff = JSON.parse(
			execFileSync(
				ffprobe,
				[
					"-v",
					"error",
					"-of",
					"json",
					"-show_program_version",
					"-show_format",
					"-show_streams",
					"-show_chapters",
					file,
				],
				childOptions,
			),
		);
		const local = JSON.parse(
			execFileSync(mediaInfo, ["--Output=JSON", "--Full", file], childOptions),
		);
		const handle = await open(file, "r");
		try {
			const { size } = await handle.stat();
			const offsets: number[] = [];
			const range = await readFileQcMediaInfoRange({
				size,
				mediaInfoPath: mediaInfo,
				async readChunk(offset, length, signal) {
					signal.throwIfAborted();
					offsets.push(offset);
					const bytes = Buffer.alloc(length);
					const { bytesRead } = await handle.read(bytes, 0, length, offset);
					return bytes.subarray(0, bytesRead);
				},
			});
			expect(range.requests).toBe(offsets.length);
			expect(range.bytesRead).toBeLessThan(size);
			expect(offsets).toContain(0);
			expect(
				offsets.some(
					(offset, index) => index > 0 && offset < (offsets[index - 1] ?? 0),
				),
			).toBe(true);
			expect(range.mediaInfo).toEqual(local);
			const normalized = normalizeFileQcStructure(ff, range.mediaInfo);
			expect(normalized).toEqual(normalizeFileQcStructure(ff, local));
			expect(normalized.audio[0]).toMatchObject({
				sampleRate: 48_000,
				bitDepth: 24,
				channels: 2,
			});
			expect(normalized.timecode.mediaInfoTracks).toContainEqual(
				expect.objectContaining({ first: "01:00:00;00" }),
			);
		} finally {
			await handle.close();
		}
	});

	it("withholds JSON when the confined launcher receives a malformed range reply", async () => {
		const child = spawn(
			mediaInfo,
			["--Output=JSON", "--Full", "--RangeBytes", "20"],
			{
				stdio: ["pipe", "pipe", "ignore"],
				signal: AbortSignal.timeout(5_000),
				killSignal: "SIGKILL",
			},
		);
		child.on("error", () => {});
		const closed = new Promise<number | null>((resolve) =>
			child.once("close", resolve),
		);
		let output = "";
		let replied = false;
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (!replied && output.includes("\n")) {
				replied = true;
				child.stdin.end("D 21\n");
			}
		});
		expect(await closed).toBe(1);
		expect(output).toBe("R 0 20\n");
	});

	it("measures active-picture bounds at native luma depth and exact rational intervals", async () => {
		const { activeArea } = fileQcFilterNames(version);
		const observation = new RegExp(
			`^\\[${activeArea}@v0 @ 0x[0-9a-f]+\\] (.*)$`,
			"iu",
		);
		function observations(format: string, frame: Buffer, flip = false) {
			// Frames one tick short of a second do not trigger another observation.
			const result = spawnSync(
				ffmpeg,
				[
					"-nostdin",
					"-nostats",
					"-hide_banner",
					"-f",
					"rawvideo",
					"-pix_fmt",
					format,
					"-s",
					"32x24",
					"-framerate",
					"10",
					"-i",
					"pipe:0",
					"-vf",
					`${flip ? "vflip," : ""}settb=1/1001,setpts=N*500,${activeArea}@v0`,
					"-fps_mode",
					"passthrough",
					"-f",
					"null",
					"-",
				],
				{
					input: Buffer.concat(Array<Buffer>(5).fill(frame)),
					encoding: "utf8",
					timeout: 5000,
				},
			);
			expect(result.status, result.stderr).toBe(0);
			return result.stderr.split("\n").flatMap((line) => {
				const row = observation.exec(line);
				return row ? [row[1]] : [];
			});
		}
		for (const [format, depth] of [
			["gray", 8],
			["gray10le", 10],
			["yuv422p10le", 10],
			["gray16be", 16],
		] as const) {
			const bytes = depth === 8 ? 1 : 2;
			const frame = Buffer.alloc(
				32 * 24 * bytes * (format === "yuv422p10le" ? 2 : 1),
			);
			const cutoff = Math.floor((24 * (2 ** depth - 1)) / 255);
			for (let y = 0; y < 24; y++) {
				for (let x = 0; x < 32; x++) {
					// A single hot pixel and one isolated bright scan line are noise.
					const visible =
						(x >= 6 && x < 26 && y >= 4 && y < 18) ||
						(x === 0 && y === 0) ||
						y === 22;
					const value = cutoff + Number(visible);
					const offset = bytes * (y * 32 + x);
					if (format === "gray16be") frame.writeUInt16BE(value, offset);
					else frame.writeUIntLE(value, offset, bytes);
				}
			}
			const flipped = depth === 8;
			const row = ` tb=1/1001 size=32x24 active=20:14:6:${flipped ? "6" : "4"}`;
			expect(observations(format, frame, flipped)).toEqual([
				`pts:0${row}`,
				`pts:1500${row}`,
			]);
		}
		expect(observations("gray", Buffer.alloc(32 * 24))).toEqual(
			Array(2).fill("active=unknown reason=signal"),
		);
		expect(observations("rgb24", Buffer.alloc(32 * 24 * 3, 255))).toEqual(
			Array(2).fill("active=unknown reason=format"),
		);

		// Exercise the complete graph. idet needs a conversion for RGB, but the
		// active-area tap must still see the original decoded format.
		const rgbFile = media("rgb.mov", [
			...lavfi("testsrc=s=160x96:r=25:d=2"),
			"-c:v",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
		]);
		const { structure, analysis } = await inspect(rgbFile);
		expect(structure.video[0]?.pixelFormat).toBe("rgb24");
		expect(analysis.video[0]?.idet.length).toBeGreaterThan(0);
		expect(analysis.video[0]).toMatchObject({
			cropSamples: [],
			activeArea: {
				version: 1,
				observations: 2,
				unknown: { signal: 0, format: 2, clock: 0 },
			},
		});
		await rm(rgbFile);

		// A display matrix changes presentation, never the decoded coordinates.
		// Unequal margins also expose a flip or a displaced origin.
		const landscape = media("landscape.mov", [
			...lavfi("color=white:s=120x64:r=25:d=2,pad=160:96:10:20"),
			"-c:v",
			"ffv1",
		]);
		const rotated = media("rotated.mov", [
			"-display_rotation",
			"90",
			"-i",
			landscape,
			"-c",
			"copy",
		]);
		await rm(landscape);
		const rotation = execFileSync(
			ffprobe,
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream_side_data=rotation",
				"-of",
				"default=nw=1:nk=1",
				rotated,
			],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(rotation.trim()).toBe("90");
		const scan = await inspect(rotated);
		expect(scan.structure.video[0]).toMatchObject({ width: 160, height: 96 });
		expect(scan.analysis.video[0]?.cropSamples).toEqual([
			{ atMs: 0, x: 10, y: 20, width: 120, height: 64 },
			{ atMs: 1000, x: 10, y: 20, width: 120, height: 64 },
		]);
	});

	it("detects black and trailing freeze while sampling crop changes at one hertz", async () => {
		const file = media("bars-and-freeze.mkv", [
			...lavfi("color=c=black:s=160x96:r=25:d=1"),
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			...lavfi("testsrc2=s=160x64:r=25:d=2,pad=160:96:0:16"),
			...lavfi("color=c=white:s=160x96:r=25:d=2"),
			"-filter_complex",
			"[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
			"-map",
			"[v]",
			"-c:v",
			"ffv1",
		]);
		const { analysis } = await inspect(file, { minimumFreezeMs: 700 });
		const video = analysis.video[0];
		expect(video?.black).toContainEqual({ startMs: 0, endMs: 1000 });
		expect(video?.freeze.at(-1)).toMatchObject({ startMs: 4000, endMs: 6000 });
		expect(video?.cropSamples).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ atMs: 1000, width: 160, height: 96 }),
				expect.objectContaining({ atMs: 2000, width: 160, height: 64, y: 16 }),
			]),
		);
		expect(video?.cropSamples).toHaveLength(5);
		expect(video?.activeArea).toEqual({
			version: 1,
			observations: 6,
			unknown: { signal: 1, format: 0, clock: 0 },
		});
		const orgId = "00000000-0000-4000-8000-000000000001";
		const jobId = "00000000-0000-4000-8000-000000000002";
		const leaseToken = "00000000-0000-4000-8000-000000000003";
		const directory = fileQcEvidenceDirectory(root, orgId, jobId, leaseToken);
		const findings: import("@bitovp/db").FileQcFindingData[] = [
			{
				ruleId: "VIDEO_BLACK",
				category: "VIDEO_DEFECT",
				severity: "ERROR",
				message: "Black interval",
				startSec: 0,
				endSec: 1,
				measured: {},
			},
		];
		await captureFileQcThumbnails({
			findings,
			directory,
			leaseToken,
			path: file,
			videoStreamIndex: 0,
			ffmpegPath: ffmpeg,
			signal: new AbortController().signal,
		});
		const finding = findings[0];
		expect(finding?.evidenceThumbnailKey).toBe(
			`${leaseToken}/${finding?.id}.jpg`,
		);
		expect(
			Array.from(
				(await readFile(join(directory, `${finding?.id}.jpg`))).subarray(0, 2),
			),
		).toEqual([255, 216]);
	});

	it("retains all loudness windows when a strong tone falls to digital silence", async () => {
		// Subtracting the last high-energy sample can leave a finite negative
		// rolling sum even though every cached sample power is nonnegative.
		const file = media("tone-and-silence.mov", [
			...lavfi("aevalsrc='if(lt(t,2),0.92*sin(2*PI*500*t),0)':s=48000:d=6"),
			"-c:a",
			"pcm_s16le",
		]);
		const plain = await inspect(file);
		const { analysis } = await inspect(file, { loudnessTimeSeries: true });
		const track = analysis.audio[0];
		expect(track?.silence.at(-1)?.startMs).toBeCloseTo(2000, -1);
		expect(track?.silence.at(-1)?.endMs).toBe(6000);
		expect(track?.loudness).toEqual(plain.analysis.audio[0]?.loudness);
		expect(track?.loudness?.integratedCentiLufs).toBeGreaterThan(-1000);
		expect(track?.loudnessSamples.map(({ atMs }) => atMs)).toEqual([
			900, 1900, 2900, 3900, 4900, 5900,
		]);
		const last = track?.loudnessSamples.at(-1);
		expect(last?.momentaryCentiLufs).toBeLessThan(-7000);
		expect(last?.shortTermCentiLufs).toBeLessThan(-7000);
	});

	it("measures original PCM, silence and loudness independently on two audio tracks", async () => {
		const file = media("two-track.mov", [
			...lavfi(
				"aevalsrc=if(gte(mod(t\\,0.02)\\,0.01)\\,0.999999\\,-1)|0:s=48000:d=4",
			),
			...lavfi("aevalsrc=if(lt(t\\,2)\\,0.03*sin(2*PI*440*t)\\,0):s=48000:d=4"),
			"-map",
			"0:a",
			"-map",
			"1:a",
			"-c:a",
			"pcm_s24le",
		]);
		const { structure, analysis } = await inspect(file, {
			minimumSilenceMs: 800,
			loudnessTimeSeries: true,
		});
		expect(
			structure.audio.map(({ index, bitDepth }) => [index, bitDepth]),
		).toEqual([
			[0, 24],
			[1, 24],
		]);
		const [strong, quiet] = analysis.audio;
		expect(strong?.track.stream).toBe(0);
		expect(strong?.channels[0]?.stats.peakCentiDb).toBeGreaterThanOrEqual(-5);
		expect(strong?.channels[0]?.stats.bitDepth).toContain(24);
		expect(strong?.channels[1]?.stats.rmsIsNegativeInfinity).toBe(true);
		expect(strong?.silence).toEqual([]);
		expect(quiet?.track.stream).toBe(1);
		expect(quiet?.silence.at(-1)?.startMs).toBeCloseTo(2000, -1);
		expect(quiet?.silence.at(-1)?.endMs).toBe(4000);
		expect(quiet?.loudness?.integratedCentiLufs).toBeLessThan(-2400);
		expect(strong?.loudness?.integratedCentiLufs).toBeGreaterThan(-1000);
		expect(quiet?.loudnessSamples.map(({ atMs }) => atMs)).toEqual([
			900, 1900, 2900, 3900,
		]);
		expect(strong?.loudnessSamples.map(({ atMs }) => atMs)).toEqual([
			900, 1900, 2900, 3900,
		]);
		await rm(file);

		const partialWindows = media("partial-loudness-windows.mov", [
			...lavfi(
				"aevalsrc='if(gt(t,1.020),0.98,0.01)*sin(2*PI*1000*t)':s=48000:d=1.055",
			),
			...lavfi("aevalsrc=0.8*sin(2*PI*1000*t):s=44100:d=0.050"),
			"-map",
			"0:a",
			"-map",
			"1:a",
			"-c:a",
			"pcm_s24le",
		]);
		const plain = await inspect(partialWindows);
		const withSeries = await inspect(partialWindows, {
			loudnessTimeSeries: true,
		});
		expect(withSeries.analysis.audio.map(({ loudness }) => loudness)).toEqual(
			plain.analysis.audio.map(({ loudness }) => loudness),
		);
		const [tail, short] = withSeries.analysis.audio;
		expect(tail?.loudness?.truePeakCentiDbTp).toBeGreaterThan(-100);
		expect(tail?.loudnessSamples.map(({ atMs }) => atMs)).toEqual([900, 1000]);
		expect(short?.loudness?.truePeakCentiDbTp).toBeGreaterThan(-300);
		expect(short?.loudnessSamples).toEqual([]);
	});

	it("applies black and freeze thresholds through the end of the last frame", async () => {
		for (const [milliseconds, minimumMs, reported] of [
			[480, 500, false],
			[520, 500, true],
			[1000, 1000, true],
		] as const) {
			const file = media("black-tail.mkv", [
				...lavfi("testsrc2=s=160x96:r=25:d=1"),
				...lavfi(`color=black:s=160x96:r=25:d=${milliseconds / 1000}`),
				"-filter_complex",
				"[0:v][1:v]concat=n=2:v=1:a=0[v]",
				"-map",
				"[v]",
				"-c:v",
				"ffv1",
			]);
			const { analysis } = await inspect(file, {
				minimumBlackMs: minimumMs,
				minimumFreezeMs: minimumMs,
			});
			const measured = reported
				? [{ startMs: 1000, endMs: 1000 + milliseconds }]
				: [];
			expect(analysis.video[0]?.black).toEqual(measured);
			expect(analysis.video[0]?.freeze).toEqual(measured);
			await rm(file);
		}
	});

	it("uses one-tick final frames to resolve VFR tail thresholds", async () => {
		for (const fixture of [
			{
				name: "tail.mkv",
				codec: "ffv1",
				timeBase: "1/1000",
				timestampFilter: "",
				outputArgs: [],
				lastPts: 1_480,
				startPts: 1_000,
				streamDurationMs: null,
				intervals: [],
			},
			{
				name: "tail.mov",
				codec: "mpeg4",
				timeBase: "1/10000",
				timestampFilter:
					",settb=1/10000,setpts='if(eq(N,37),14999,if(gte(N,25),PTS+4,PTS))'",
				outputArgs: ["-video_track_timescale", "10000"],
				lastPts: 14_999,
				startPts: 10_004,
				streamDurationMs: 1_500,
				intervals: [],
			},
			{
				name: "positive-tail.mkv",
				codec: "ffv1",
				timeBase: "1/1000",
				timestampFilter: ",settb=1/1000,setpts='if(eq(N,37),1500,PTS)'",
				outputArgs: [],
				lastPts: 1_500,
				startPts: 1_000,
				streamDurationMs: null,
				intervals: [{ startMs: 1_000, endMs: 1_501 }],
			},
		]) {
			const file = media(fixture.name, [
				...lavfi("testsrc2=s=64x64:r=25:d=1"),
				...lavfi("color=black:s=64x64:r=25:d=0.52"),
				...lavfi("sine=frequency=440:duration=3"),
				"-filter_complex",
				`[0:v][1:v]concat=n=2:v=1:a=0${fixture.timestampFilter}[v]`,
				"-map",
				"[v]",
				"-map",
				"2:a",
				"-fps_mode:v",
				"passthrough",
				"-enc_time_base:v",
				fixture.timeBase,
				"-c:v",
				fixture.codec,
				"-bsf:v",
				"setts=duration='if(eq(N,37),1,DURATION)'",
				...fixture.outputArgs,
				"-c:a",
				"pcm_s16le",
			]);
			// Confirm the actual packet durations independently of the filter's EOF.
			const packets = execFileSync(
				ffprobe,
				[
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"packet=pts,duration",
					"-of",
					"csv=p=0",
					file,
				],
				{ encoding: "utf8", timeout: 15_000 },
			)
				.trim()
				.split("\n");
			expect(packets).toHaveLength(38);
			expect(packets[25]?.split(",")[0]).toBe(String(fixture.startPts));
			expect(packets.at(-1)).toBe(`${fixture.lastPts},1`);
			const { analysis, structure } = await inspect(file, {
				minimumBlackMs: 500,
				minimumFreezeMs: 500,
			});
			expect(structure.video[0]?.durationMs).toBe(fixture.streamDurationMs);
			expect(structure.container.durationMs).toBe(3_000);
			expect(analysis.video[0]).toMatchObject({
				black: fixture.intervals,
				freeze: fixture.intervals,
				openFreezeAtMs: null,
			});
			await rm(file);
		}
	});

	it("distinguishes 499.6, 500 and 501 ms on a shifted 90 kHz clock", async () => {
		const start = 90005;
		for (const tail of [true, false]) {
			for (const span of [44964, 45000, 45090]) {
				const end = start + span;
				const boundaryFrame = tail ? 37 : 38;
				const boundaryPts = tail ? end - 1 : end;
				const sources = tail
					? "[0:v][1:v]concat=n=2"
					: "[0:v][1:v][2:v]concat=n=3";
				const file = media(`threshold-${boundaryFrame}-${span}.mov`, [
					...lavfi("testsrc2=s=64x64:r=25:d=1"),
					...lavfi("color=black:s=64x64:r=25:d=0.52"),
					...(tail ? [] : lavfi("testsrc2=s=64x64:r=25:d=0.4")),
					"-filter_complex",
					`${sources}:v=1:a=0,settb=1/90000,setpts='if(eq(N,${boundaryFrame}),${boundaryPts},if(gte(N,25),PTS+5,PTS))'[v]`,
					"-map",
					"[v]",
					"-fps_mode:v",
					"passthrough",
					"-enc_time_base:v",
					"1/90000",
					"-video_track_timescale",
					"90000",
					"-c:v",
					"libx264",
					"-preset",
					"ultrafast",
					"-qp",
					"0",
					"-bf",
					"0",
					...(tail
						? ["-bsf:v", "setts=duration='if(eq(N,37),1,DURATION)'"]
						: []),
				]);
				const packets = execFileSync(
					ffprobe,
					[
						"-v",
						"error",
						"-select_streams",
						"v:0",
						"-show_entries",
						"packet=pts,duration",
						"-of",
						"csv=p=0",
						file,
					],
					{ encoding: "utf8", timeout: 15_000 },
				)
					.trim()
					.split("\n");
				expect(packets[25]?.split(",")[0]).toBe(String(start));
				expect(packets[boundaryFrame]?.split(",")[0]).toBe(String(boundaryPts));
				if (tail) expect(packets.at(-1)).toBe(`${boundaryPts},1`);

				const { analysis } = await inspect(file, {
					minimumBlackMs: 500,
					minimumFreezeMs: 500,
				});
				const expected =
					span < 45000 ? [] : [{ startMs: 1000, endMs: Math.round(end / 90) }];
				expect(analysis.video[0]).toMatchObject({
					black: expected,
					freeze: expected,
					openFreezeAtMs: null,
				});
				await rm(file);
			}
		}
	}, 30_000);

	it("uses the declared frame-wrapped MXF edit rate for the decoded video end", async () => {
		const file = media("frame-wrapped.mxf", [
			...lavfi("testsrc2=s=160x96:r=25:d=1.6"),
			"-an",
			"-c:v",
			"mpeg2video",
			"-pix_fmt",
			"yuv422p",
			"-b:v",
			"5M",
		]);
		const { analysis } = await inspect(file);
		expect(analysis.video[0]).toMatchObject({ stream: 0, black: [] });
	});

	it.each([
		["frame-wrapped OP1a", "mxf"],
		["indexed clip-wrapped OP-Atom", "mxf_opatom"],
	])("measures the last edit unit in a %s DNxHD MXF", async (_, format) => {
		const file = media(`${format}.mxf`, [
			...lavfi("color=c=black:s=1920x1080:r=25:d=0.64"),
			"-an",
			"-c:v",
			"dnxhd",
			"-pix_fmt",
			"yuv422p",
			"-b:v",
			"120M",
			"-f",
			format,
		]);
		const { structure, analysis } = await inspect(file);
		expect(structure.video[0]).toMatchObject({
			codec: "dnxhd",
			nominalFrameRate: { num: 25, den: 1 },
		});
		expect(analysis.video[0]?.black).toEqual([{ startMs: 0, endMs: 640 }]);
	});

	it.each([
		"fragment index",
		"sample timing repair",
	])("requires a source-supplied video packet duration with %s", async (source) => {
		const fragmented = source === "fragment index";
		const file = media("source-timing.mp4", [
			...lavfi("testsrc2=s=64x64:r=25:d=1"),
			...lavfi("color=black:s=64x64:r=25:d=0.52"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map",
			"[v]",
			"-enc_time_base:v",
			"1/1000",
			// Preserve source PTS across FFmpeg muxer default changes.
			"-fps_mode:v",
			"passthrough",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-bsf:v",
			"setts=duration='if(eq(N,37),45,DURATION)'",
			"-video_track_timescale",
			"1000",
			...(fragmented
				? [
						"-movflags",
						"+empty_moov+global_sidx+frag_keyframe+default_base_moof",
					]
				: []),
		]);
		const { analysis } = await inspect(file);
		expect(analysis.video[0]?.black).toEqual([
			{ startMs: 1_000, endMs: 1_525 },
		]);
		const modified = await readFile(file);
		if (fragmented) {
			const trun = fixtureBox(modified, ["moof", "traf", "trun"]);
			expect(trun.readUInt32BE(0)).toBe(0x305);
			expect(trun.readUInt32BE(4)).toBe(38);
			const lastDuration = 16 + (38 - 1) * 8;
			expect(trun.readUInt32BE(lastDuration)).toBe(45);
			// The segment index still carries the original segment extent.
			trun.writeUInt32BE(0, lastDuration);
		} else {
			const stts = fixtureBox(modified, [
				"moov",
				"trak",
				"mdia",
				"minf",
				"stbl",
				"stts",
			]);
			expect(stts.readUInt32BE(4)).toBe(2);
			expect(stts.readUInt32BE(stts.length - 4)).toBe(45);
			stts.writeUInt32BE(0xffff_ffff, stts.length - 4);
		}
		const changed = join(root, "changed-timing.mp4");
		await writeFile(changed, modified);
		const result = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: changed,
			scratchDir: root,
			structure: await inspectFileQcStructure(changed),
		});
		expect(result.exitCode).toBe(0);
		expect(result.analysis).toMatchObject({
			completed: false,
			video: [{ black: [] }],
		});
		expect(result.analysis.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "Decoded video frame end is unavailable",
			}),
		);
	});

	it.each([
		["2500/1249", 499_600_000, 499],
		["2", 500_000_000, 500],
	] as const)("counts only complete Matroska ticks for strict video at %s fps", async (rate, ns, ticks) => {
		const file = media("one-black-frame.mkv", [
			...lavfi(`color=black:s=160x96:r=${rate}`),
			"-frames:v",
			"1",
			"-c:v",
			"ffv1",
		]);
		// Matroska DefaultDuration is in nanoseconds. Only the second
		// fixture meets the 500 ms black threshold on the 1 ms track clock.
		const bytes = await readFile(file);
		const offset = bytes.indexOf(Buffer.from("23e38384", "hex"));
		expect(offset).toBeGreaterThan(0);
		expect(bytes.readUInt32BE(offset + 4)).toBe(ns);
		const probe = (options: string[]) =>
			JSON.parse(
				execFileSync(
					ffprobe,
					[
						"-v",
						"error",
						...options,
						"-show_entries",
						"stream=time_base:packet=pts,duration",
						"-of",
						"json",
						file,
					],
					{ encoding: "utf8", timeout: 15_000 },
				),
			);
		expect(probe([]).packets).toEqual([{ pts: 0, duration: 500 }]);
		expect(probe(["-err_detect", "explode"])).toMatchObject({
			streams: [{ time_base: "1/1000" }],
			packets: [{ pts: 0, duration: ticks }],
		});
	});

	it("rejects a VFR end inferred from the nominal rate when the last packet has no duration", async () => {
		const file = media("without-final-duration.mkv", [
			...lavfi("testsrc2=s=64x64:r=25:d=6"),
			...lavfi("color=black:s=64x64:r=25:d=0.52"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0,settb=1/1000,setpts='if(between(N,155,161),PTS+1,PTS)':strip_fps=1[v]",
			"-map",
			"[v]",
			"-fps_mode:v",
			"passthrough",
			"-enc_time_base:v",
			"1/1000",
			"-c:v",
			"ffv1",
		]);
		const lastPacket = (flags: string[]) =>
			execFileSync(
				ffprobe,
				[
					"-v",
					"error",
					...flags,
					"-select_streams",
					"v:0",
					"-show_entries",
					"packet=pts,duration",
					"-of",
					"csv=p=0",
					file,
				],
				{ encoding: "utf8", timeout: 15_000 },
			)
				.trim()
				.split("\n")
				.at(-1);
		expect(lastPacket([])).toBe("6480,40");
		expect(lastPacket(["-fflags", "+nofillin"])).toBe("6480,N/A");
		const { analysis, exitCode } = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: file,
			scratchDir: root,
			structure: await inspectFileQcStructure(file),
			rules: { minimumBlackMs: 500, minimumFreezeMs: 500 },
		});
		expect(exitCode).toBe(0);
		expect(analysis).toMatchObject({
			completed: false,
			video: [{ black: [], freeze: [] }],
		});
		expect(analysis.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "Decoded video frame end is unavailable",
			}),
		);
	});

	it("keeps every loudness summary when sixteen audio tracks end together", async () => {
		const tracks = Array.from({ length: 16 }, (_, index) => index);
		const file = media("synchronous-audio.mov", [
			...lavfi("aevalsrc=0.8*sin(2*PI*1000*t):s=48000:d=1.055"),
			...tracks.flatMap((index) => [
				"-map",
				"0:a",
				`-filter:a:${index}`,
				`volume=${-30 + 2 * index}dB`,
			]),
			"-c:a",
			"pcm_s24le",
		]);
		const plain = await inspect(file);
		const withSeries = await inspect(file, { loudnessTimeSeries: true });
		const measurements = withSeries.analysis.audio.map(
			({ track, loudness }) => {
				expect(loudness?.truePeakCentiDbTp).toBeCloseTo(
					-3_190 + 200 * track.stream,
					-1,
				);
				return loudness;
			},
		);
		expect(measurements).toHaveLength(tracks.length);
		expect(measurements).toEqual(
			plain.analysis.audio.map(({ loudness }) => loudness),
		);
		expect(
			withSeries.analysis.audio.every(
				({ loudnessSamples }) => loudnessSamples.length === 2,
			),
		).toBe(true);
	});

	it("bounds a delayed video freeze and a shorter audio track by their own EOF", async () => {
		const file = media("different-ends.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=2"),
			...lavfi("color=white:s=160x96:r=25:d=3"),
			"-itsoffset",
			"0.4",
			...lavfi("aevalsrc=if(lt(t\\,1)\\,0.3*sin(2*PI*440*t)\\,0):s=44100:d=7"),
			...lavfi("sine=frequency=880:sample_rate=48000:duration=9"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS+1/TB[v]",
			"-map",
			"[v]",
			"-map",
			"2:a",
			"-map",
			"3:a",
			"-fps_mode:v",
			"passthrough",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-c:a",
			"pcm_s16le",
		]);
		const { structure, analysis } = await inspect(file, {
			captureAudioClock: true,
			minimumFreezeMs: 3000,
			minimumSilenceMs: 500,
		});
		expect(structure.video[0]).toMatchObject({
			startMs: 1000,
			durationMs: 5000,
		});
		expect(analysis.video[0]?.freeze.at(-1)).toEqual({
			startMs: 3000,
			endMs: 6000,
		});
		expect(analysis.audio[0]?.silence.at(-1)).toEqual({
			startMs: 1400,
			endMs: 7400,
		});
		expect(analysis.audio.map(({ observedClock }) => observedClock)).toEqual([
			{ firstPts: 17_640, endPts: 326_340, sampleRate: 44_100 },
			{ firstPts: 0, endPts: 432_000, sampleRate: 48_000 },
		]);
		expect(analysis.durationMs).toBe(9000);
	});

	it("uses the end of the last variable-duration video frame for tail findings", async () => {
		const file = media("variable-tail.mov", [
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			...lavfi("color=black:s=160x96:r=25:d=0.52"),
			...lavfi("sine=frequency=440:sample_rate=48000:duration=3"),
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0[v]",
			"-map",
			"[v]",
			"-map",
			"2:a",
			"-fps_mode:v",
			"passthrough",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-enc_time_base:v",
			"1/1000",
			"-bsf:v",
			"setts=duration='if(eq(N,37),1,DURATION)'",
			"-video_track_timescale",
			"1000",
			"-c:a",
			"pcm_s16le",
		]);
		const { structure, analysis } = await inspect(file, {
			minimumBlackMs: 500,
			minimumFreezeMs: 500,
		});
		expect(structure.video[0]).toMatchObject({ startMs: 0, durationMs: 1481 });
		expect(analysis.durationMs).toBe(3000);
		expect(analysis.video[0]).toMatchObject({ black: [], freeze: [] });
		const belowThreshold = await inspect(file, {
			minimumBlackMs: 480,
			minimumFreezeMs: 480,
		});
		const tail = [{ startMs: 1000, endMs: 1481 }];
		expect(belowThreshold.analysis.video[0]).toMatchObject({
			black: tail,
			freeze: tail,
		});
	});

	it("retains the low bits of 64-bit integer PCM on the native astats tap", async () => {
		const file = join(root, "wide-pcm.wav");
		const sampleRate = 48000;
		const samples = sampleRate / 4;
		const bytes = Buffer.alloc(44 + samples * 8);
		bytes.write("RIFF", 0);
		bytes.writeUInt32LE(bytes.length - 8, 4);
		bytes.write("WAVEfmt ", 8);
		bytes.writeUInt32LE(16, 16);
		bytes.writeUInt16LE(1, 20);
		bytes.writeUInt16LE(1, 22);
		bytes.writeUInt32LE(sampleRate, 24);
		bytes.writeUInt32LE(sampleRate * 8, 28);
		bytes.writeUInt16LE(8, 32);
		bytes.writeUInt16LE(64, 34);
		bytes.write("data", 36);
		bytes.writeUInt32LE(samples * 8, 40);
		for (let index = 0; index < samples; index++) {
			const amplitude = (1n << 60n) - 1n - BigInt(index % 7);
			bytes.writeBigInt64LE(
				index % 2 === 0 ? amplitude : -amplitude,
				44 + index * 8,
			);
		}
		await writeFile(file, bytes);
		const { structure, analysis } = await inspect(file, { loudness: false });
		expect(structure.audio[0]).toMatchObject({
			codec: "pcm_s64le",
			bitDepth: 64,
		});
		expect(analysis.audio[0]?.overall?.bitDepth?.at(-1)).toBe(64);
		expect(analysis.audio[0]?.overall?.sampleCount).toBe(samples);
	});

	it("marks a real midstream format change incomplete even if FFmpeg exits successfully", async () => {
		const first = media("first.ts", [
			...lavfi("testsrc2=s=160x96:r=25:d=1"),
			"-c:v",
			"libx264",
			"-f",
			"mpegts",
		]);
		const second = media("second.ts", [
			...lavfi("testsrc2=s=320x192:r=25:d=1"),
			"-c:v",
			"libx264",
			"-f",
			"mpegts",
		]);
		const transport = join(root, "format-change.ts");
		await writeFile(
			transport,
			Buffer.concat(await Promise.all([readFile(first), readFile(second)])),
		);
		const file = media("format-change.mkv", ["-i", transport, "-c", "copy"]);
		const structure = await inspectFileQcStructure(file);
		const { analysis, exitCode } = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: file,
			scratchDir: root,
			structure,
		});
		expect(exitCode).toBe(0);
		expect(analysis.completed).toBe(false);
		expect(analysis.processErrors.evidence).toContainEqual(
			expect.objectContaining({
				message: "FFmpeg reconfigured the File QC filter graph",
			}),
		);
	});

	it("measures two L/R tracks independently and withholds phase for FC+LFE", async () => {
		const stereo = media("stereo-tracks.mov", [
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|-0.5*sin(2*PI*440*t):s=44100:d=3.2:c=stereo",
			),
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|0.5*sin(2*PI*440*t):s=48000:d=3.2:c=stereo",
			),
			"-map",
			"0:a",
			"-map",
			"1:a",
			"-c:a",
			"pcm_s24le",
		]);
		const { structure, analysis } = await inspect(stereo, {
			stereoPhase: true,
		});
		expect(analysis.completed).toBe(true);
		expect(structure.audio).toMatchObject([
			{ channelLayout: "stereo", sampleRate: 44_100 },
			{ channelLayout: "stereo", sampleRate: 48_000 },
		]);
		expect(analysis.audio).toMatchObject([
			{ observedEndMs: 3_200, overall: { sampleCount: 141_120 } },
			{ observedEndMs: 3_200, overall: { sampleCount: 153_600 } },
		]);
		for (const [ordinal, sign] of [-1, 1].entries()) {
			const samples = analysis.audio[ordinal]?.phaseSamples;
			expect(samples?.map(({ atMs }) => atMs)).toEqual([0, 1000, 2000, 3000]);
			for (const { correlationMilli } of samples?.slice(1) ?? []) {
				expect(correlationMilli * sign).toBeGreaterThanOrEqual(998);
			}
		}
		await rm(stereo);

		const short = media("terminal-phase-window.mov", [
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|0.5*sin(2*PI*440*t):s=44100:d=2:c=stereo",
			),
			"-af",
			"atrim=end_sample=44101",
			"-c:a",
			"pcm_s24le",
		]);
		const shortTrack = await inspect(short, { stereoPhase: true });
		expect(shortTrack.analysis.completed).toBe(true);
		expect(
			shortTrack.analysis.audio[0]?.phaseSamples.map(({ atMs }) => atMs),
		).toEqual([0, 1000]);

		await rm(short);
		const thirdFile = media("center-and-lfe.wav", [
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|0.5*sin(2*PI*80*t):s=44100:d=3.2:c=FC+LFE",
			),
			"-c:a",
			"pcm_s24le",
		]);
		const third = await inspect(thirdFile, { stereoPhase: true });
		expect(third.structure.audio[0]).toMatchObject({
			channels: 2,
			channelLayout: "2 channels (FC+LFE)",
		});
		expect(third.analysis.audio[0]?.phaseSamples).toEqual([]);
		expect(third.analysis.audio[0]?.overall?.sampleCount).toBe(141_120);
	});
});
