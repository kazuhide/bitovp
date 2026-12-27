import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVmafCommand, parseVmafJson, scoreLiveFrames } from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { alignWithFallback, LOW_CONFIDENCE_THRESHOLD } from "./live-processor";
import {
	liveSignatureFilter,
	referenceJoinArgs,
	referenceList,
	referencePieceArgs,
} from "./live-reference";
import { buildSignatureCommand, parseSignalstats } from "./signatures";

let dir = "";
const run = (bin: string, args: string[]) =>
	execFileSync(bin, args, {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30000,
	});
const ff = (...args: string[]) =>
	run("ffmpeg", ["-v", "error", "-nostdin", "-y", ...args]);
const stamps = (file: string): number[] =>
	JSON.parse(
		run("ffprobe", [
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_entries",
			"frame=pts_time",
			"-of",
			"json",
			file,
		]),
	).frames.map((frame: { pts_time: string }) => Number(frame.pts_time));
const crc = (file: string) =>
	ff(
		"-i",
		file,
		"-map",
		"0:v",
		"-fps_mode",
		"passthrough",
		"-f",
		"framecrc",
		"-",
	)
		.trim()
		.split("\n")
		.filter((s) => !s.startsWith("#"))
		.map((s) => s.split(",").at(-1)?.trim());
const signature = (file: string, fps: number) =>
	parseSignalstats(
		ff("-i", file, "-vf", liveSignatureFilter(fps), "-an", "-f", "null", "-"),
		{ live: true },
	);
function toolsAvailable() {
	try {
		execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
		return execFileSync("ffmpeg", ["-hide_banner", "-filters"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).includes("libvmaf");
	} catch {
		return false;
	}
}
function fixture(rate: string, frames: number, name: string, filter?: string) {
	ff(
		"-f",
		"lavfi",
		"-i",
		`testsrc2=size=320x180:rate=${rate}`,
		...(filter ? ["-vf", filter] : []),
		"-frames:v",
		String(frames),
		"-pix_fmt",
		"yuv420p",
		"-c:v",
		"ffv1",
		"-threads",
		"2",
		name,
	);
}

describe.skipIf(!toolsAvailable())(
	"Live VMAF timing and one-frame defects",
	() => {
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "bitovp-accuracy-"));
		});
		afterEach(() => {
			rmSync(dir, { force: true, recursive: true });
		});

		it("preserves exact pictures and cadence across repeated cuts, including a single-frame tail", () => {
			for (const [rate, fps] of [
				["24", 24],
				["25", 25],
				["30000/1001", 30000 / 1001],
				["30", 30],
				["50", 50],
				["60000/1001", 60000 / 1001],
			] as const) {
				fixture(rate, 150, "ring.nut");
				const frames = crc("ring.nut");
				const expected: (string | undefined)[] = [];
				const entries = [
					[114, 1],
					[10, 19],
					[48, 61],
					[0, 24],
					[10, 19],
					[10, 19],
					[100, 1],
					[0, 13],
				] as const;
				const pieces = entries.map(([from, count], i) => {
					const path = `cut-${i}.nut`;
					run("ffmpeg", [
						"-y",
						...referencePieceArgs("ring.nut", from, count, path, fps),
					]);
					expected.push(...frames.slice(from, from + count));
					return { path, frames: count };
				});
				writeFileSync(join(dir, "list.txt"), referenceList(pieces, fps));
				run("ffmpeg", ["-y", ...referenceJoinArgs("list.txt", "result.nut")]);
				expect(crc("result.nut"), rate).toEqual(expected);
				const pts = stamps("result.nut");
				expect(pts).toHaveLength(expected.length);
				expect(
					Math.max(...pts.map((s, i) => Math.abs(s * fps - i))),
					rate,
				).toBeLessThan(0.001);
			}
		}, 120000);

		it("aligns 8-bit and 10-bit pictures at a fractional rate without losing the low bits", () => {
			const fps = 30000 / 1001;
			fixture("30000/1001", 180, "push.nut");
			const raw = ff(
				"-copyts",
				"-itsoffset",
				"4320000",
				...buildSignatureCommand("push.nut", { fps, live: true }),
			);
			expect(Number(/pts:(\d+)/.exec(raw)?.[1])).toBeGreaterThan(1e8);
			const source = parseSignalstats(raw, { live: true });
			expect(source).toHaveLength(180);
			for (const format of ["yuv420p10le", "yuv422p10le"]) {
				ff(
					"-i",
					"push.nut",
					"-vf",
					`format=${format},lutyuv=y=val+1`,
					"-c:v",
					"ffv1",
					"-threads",
					"2",
					"output.nut",
				);
				const output = signature("output.nut", fps);
				expect(output).toHaveLength(source.length);
				for (const [i, frame] of output.entries()) {
					expect(frame.yavg).toBeCloseTo(Number(source[i]?.yavg) + 1, 2);
					expect(frame.ydif).toBeCloseTo(Number(source[i]?.ydif), 2);
				}
				const { alignment } = alignWithFallback(source, output, {
					segmentFrames: 60,
					mask: Array(source.length).fill(false),
					includeThreshold: LOW_CONFIDENCE_THRESHOLD,
				});
				expect(alignment.includedFrames).toBe(source.length);
				expect(alignment.segments.map((s) => s.offset)).toEqual([0, 0, 0]);
			}
		}, 30000);

		it("rebases the signature grid to the first video frame despite early audio and missing video slots", () => {
			const fps = 30000 / 1001;
			ff(
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=3",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=160x96:rate=30000/1001:duration=2",
				"-vf",
				"select='not(eq(n,14)+eq(n,41))',settb=1/1000,setpts=PTS+17",
				"-fps_mode",
				"passthrough",
				"-enc_time_base:v",
				"1/1000",
				"-c:v",
				"ffv1",
				"-c:a",
				"pcm_s16le",
				"lead.mkv",
			);
			const times = stamps("lead.mkv");
			expect(times[0]).toBeGreaterThan(0);
			expect(
				times.some((t, i) => i > 0 && (t - (times[i - 1] ?? 0)) * fps > 1.5),
			).toBe(true);
			const signal = signature("lead.mkv", fps);
			const expected = parseSignalstats(
				ff(
					"-i",
					"lead.mkv",
					"-vf",
					"setpts=PTS-STARTPTS,fps=30000/1001,signalstats,metadata=print:file=-",
					"-an",
					"-f",
					"null",
					"-",
				),
			);
			expect(signal).toHaveLength(60);
			// FFmpeg prints six significant digits. Converting 8-bit samples to
			// the common 10-bit grid multiplies both statistics by exactly four.
			expect(signal).toHaveLength(expected.length);
			for (const [i, frame] of signal.entries()) {
				expect(frame.yavg).toBeCloseTo(Number(expected[i]?.yavg) * 4, 2);
				expect(frame.ydif).toBeCloseTo(Number(expected[i]?.ydif) * 4, 2);
			}
			expect(signal[14]?.yavg).toBe(signal[13]?.yavg);
			expect(signal[41]?.yavg).toBe(signal[40]?.yavg);
		}, 30000);

		it.each([
			"white",
			"black",
		])("keeps a %s first frame at the true 59.94 fps phase through two AVC encodes and one-second alignment", (color) => {
			const fps = 60000 / 1001;
			const n = 240;
			const phase = 17;
			ff(
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=640x360:rate=60000/1001",
				"-frames:v",
				String(2 * n),
				"-pix_fmt",
				"yuv420p",
				"-c:v",
				"libx264",
				"-threads",
				"2",
				"-crf",
				"17",
				"source.mp4",
			);
			const source = parseSignalstats(
				ff(...buildSignatureCommand("source.mp4", { fps, live: true })),
				{ live: true },
			);
			expect(source).toHaveLength(2 * n);
			// Cut the reference from the known source position, independent of
			// the offset selected by the aligner.
			ff(...referencePieceArgs("source.mp4", phase, n, "reference.nut", fps));
			ff(
				"-i",
				"source.mp4",
				"-vf",
				[
					`trim=start_frame=${phase}:end_frame=${phase + n}`,
					"setpts=PTS-STARTPTS",
					`drawbox=x=0:y=0:w=iw:h=ih:color=${color}:t=fill:enable='eq(n,0)'`,
				].join(","),
				"-c:v",
				"libx264",
				"-preset",
				"fast",
				"-threads",
				"2",
				"-crf",
				"23",
				"-pix_fmt",
				"yuv420p",
				"output.mp4",
			);
			const output = signature("output.mp4", fps);
			expect(output).toHaveLength(n);
			const { alignment } = alignWithFallback(source, output, {
				segmentFrames: Math.round(fps),
				mask: Array(source.length).fill(false),
				includeThreshold: LOW_CONFIDENCE_THRESHOLD,
			});
			const logPath = join(dir, "score.json");
			ff(
				...buildVmafCommand({
					referencePath: "reference.nut",
					distortedPath: "output.mp4",
					model: "vmaf_v0.6.1",
					logPath,
					scaleToReference: { width: 640, height: 360 },
					fpsConform: fps,
					threads: 2,
					subsample: 1,
				}),
			);
			const { frames, inferredFrameNumbers } = parseVmafJson(
				JSON.parse(readFileSync(logPath, "utf8")),
				{ livePositions: true },
			);
			expect(inferredFrameNumbers).toBeFalsy();
			expect(frames.map((f) => f.frameNum)).toEqual(
				Array.from({ length: n }, (_, i) => i),
			);
			expect(frames[0]?.vmaf).toBeLessThan(10);
			const recovered = alignment.segments.flatMap(
				(s) => s.isolatedFrame ?? [],
			);
			const result = scoreLiveFrames({
				frames,
				stride: 1,
				masked: Array<boolean>(n).fill(false),
				aligned: alignment.segments.flatMap((s) =>
					Array<boolean>(s.frameEnd - s.frameStart).fill(s.included),
				),
				window: {
					comparable: true,
					disjoint: false,
					include: Array<boolean>(n).fill(true),
					commonSeconds: n / fps,
					reasons: [],
				},
				cautions: recovered.length ? ["isolated-frame-alignment"] : [],
			});
			expect(result.scoring.included).toBe(n);
			expect(result.pooled?.worstFrame.frameNum).toBe(0);
			expect(result.pooled?.min).toBe(frames[0]?.vmaf);
			expect(alignment.segments.map((s) => s.offset)).toEqual([
				phase,
				phase,
				phase,
				phase,
			]);
			expect(recovered).toEqual([0]);
			expect(result.scoring.status).toBe("reference");
		}, 120000);

		it("keeps the exact isolated defect after alignment and distinguishes skipped samples", () => {
			for (const [rate, fps, n] of [
				["30000/1001", 30000 / 1001, 120],
				["60000/1001", 60000 / 1001, 240],
			] as const) {
				fixture(rate, 2 * n, "long.nut");
				fixture(rate, n, "reference.nut");
				const ring = signature("long.nut", fps);
				const original = crc("reference.nut");
				for (const parity of [0, 1]) {
					const at = n / 2 + parity;
					fixture(
						rate,
						n,
						"output.nut",
						"drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n," +
							at +
							")'",
					);
					expect(
						crc("output.nut").flatMap((hash, i) =>
							hash !== original[i] ? [i] : [],
						),
					).toEqual([at]);
					const clip = signature("output.nut", fps);
					const alignment = (seconds: number) =>
						alignWithFallback(ring, clip, {
							segmentFrames: Math.round(seconds * fps),
							mask: Array(ring.length).fill(false),
							includeThreshold: LOW_CONFIDENCE_THRESHOLD,
						}).alignment;
					const trials = [1, 2, 4].map(alignment);
					for (const a of trials) {
						expect(a.segments.every((s) => s.included && s.offset === 0)).toBe(
							true,
						);
						expect(a.segments.flatMap((s) => s.isolatedFrame ?? [])).toEqual([
							at,
						]);
					}
					const scope = {
						masked: Array<boolean>(n).fill(false),
						window: {
							comparable: true,
							disjoint: false,
							include: Array<boolean>(n).fill(true),
							commonSeconds: n / fps,
							reasons: [],
						},
					};
					for (const stride of [1, 2]) {
						const logPath = join(dir, "score.json");
						ff(
							...buildVmafCommand({
								referencePath: "reference.nut",
								distortedPath: "output.nut",
								model: "vmaf_v0.6.1",
								logPath,
								scaleToReference: { width: 320, height: 180 },
								fpsConform: fps,
								threads: 2,
								subsample: stride,
							}),
						);
						const { frames } = parseVmafJson(
							JSON.parse(readFileSync(logPath, "utf8")),
						);
						const full = scoreLiveFrames({
							...scope,
							frames,
							stride,
							aligned: Array<boolean>(n).fill(true),
						});
						expect(full.scoring.included).toBe(n / stride);
						const detected = stride === 1 || parity === 0;
						expect(frames.some((f) => f.frameNum === at)).toBe(detected);
						if (detected) {
							expect(full.pooled?.worstFrame.frameNum).toBe(at);
							expect(full.pooled?.min).toBeLessThan(10);
						} else expect(full.pooled?.min).toBeGreaterThan(80);
						for (const a of trials) {
							const result = scoreLiveFrames({
								...scope,
								frames,
								stride,
								aligned: a.segments.flatMap((s) =>
									Array<boolean>(s.frameEnd - s.frameStart).fill(s.included),
								),
								cautions: ["isolated-frame-alignment"],
							});
							expect(result.scoring.status).toBe("reference");
							expect(result.scoring.included).toBe(n / stride);
							expect(result.pooled).toEqual(full.pooled);
						}
					}
				}
			}
		}, 120000);
	},
);
