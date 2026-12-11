import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileQcGraphRules } from "./filter-graph";
import { scanFileQcSignals } from "./scan";
import { inspectFileQcStructure } from "./structure";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const mediaInfo = process.env.MEDIAINFO_PATH ?? "mediainfo";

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

describe.skipIf(!haveTools)("File QC with real FFmpeg and MediaInfo", () => {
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
			inputPath: file,
			scratchDir: root,
			structure,
			rules,
		});
		expect(exitCode).toBe(0);
		expect(analysis.completed).toBe(true);
		expect(analysis.progress.ended).toBe(true);
		expect(analysis.decodeErrors.count).toBe(0);
		expect(analysis.processErrors.count).toBe(0);
		expect(await readdir(root)).toEqual([file.slice(root.length + 1)]);
		return { structure, analysis };
	}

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
		expect(video?.cropSamples.length).toBeLessThanOrEqual(6);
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
		expect(quiet?.loudnessSamples.length).toBeGreaterThan(0);
		expect(quiet?.loudnessSamples.length).toBeLessThanOrEqual(5);
	});

	it("keeps opposite and duplicated stereo signals distinct at 44.1 kHz", async () => {
		const file = media("stereo.wav", [
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|-0.5*sin(2*PI*440*t):s=44100:d=3.2",
			),
			"-c:a",
			"pcm_s16le",
		]);
		const first = await inspect(file, { stereoPhase: true });
		const inverted = first.analysis.audio[0]?.phaseSamples;
		expect(inverted?.map(({ atMs }) => atMs)).toEqual([0, 1000, 2000, 3000]);
		for (const sample of inverted?.slice(1) ?? []) {
			expect(sample.correlationMilli).toBeLessThanOrEqual(-998);
		}
		const secondFile = media("duplicate.mov", [
			...lavfi(
				"aevalsrc=0.5*sin(2*PI*440*t)|0.5*sin(2*PI*440*t):s=44100:d=3.2",
			),
			"-c:a",
			"pcm_s16le",
		]);
		await rm(file);
		const second = await inspect(secondFile, { stereoPhase: true });
		const duplicate = second.analysis.audio[0]?.phaseSamples;
		expect(duplicate?.map(({ atMs }) => atMs)).toEqual([0, 1000, 2000, 3000]);
		for (const sample of duplicate?.slice(1) ?? []) {
			expect(sample.correlationMilli).toBeGreaterThanOrEqual(998);
		}
	});
});
