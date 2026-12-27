import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeProcessRunner } from "../feeder/process-runner";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";
import { liveSignatureFilter } from "./live-reference";
import { parseSignalstats } from "./signatures";

function hasMediaTools() {
	try {
		for (const tool of ["ffmpeg", "ffprobe"])
			execFileSync("which", [tool], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe.skipIf(!hasMediaTools())(
	"measured segment intervals with ffprobe",
	() => {
		it("keeps exactly the complete 25 fps pictures and 30 fps slots inside both cuts", async () => {
			const t = fixture("TS", "HLS", ["a"]);

			const path = join(t.jobDir, "s0.ts");
			execFileSync("ffmpeg", [
				"-v",
				"error",
				"-nostdin",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=160x96:rate=25:duration=3",
				"-vf",
				"drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='eq(n,1)+eq(n,3)+eq(n,71)+eq(n,73)'",
				"-c:v",
				"libx264",
				"-threads",
				"2",
				"-pix_fmt",
				"yuv420p",
				path,
			]);
			t.data.delete("out/a/s1.ts");
			t.data.delete("out/a/s2.ts");
			t.data.set("out/a/s0.ts", readFileSync(path));
			t.listedTimes.set("out/a/s0.ts", new Date(NOW - 200).toISOString());
			// The first cut crosses pictures 3 and 71. Moving it outward
			// admits the complete pictures 1 and 73, which FFmpeg rounds
			// into slots 1 and 88. Do not round these pictures away twice.
			for (const [cutMs, start, end] of [
				[125, 5, 85],
				[30, 1, 89],
			] as const) {
				const epoch = NOW - 3000 + cutMs;
				t.data.set(
					"out/video_500000.m3u8",
					Buffer.from(
						`#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${new Date(epoch).toISOString()}\n#EXTINF:3,\na/s0.ts\n`,
					),
				);
				t.deps.probe = {
					runner: createNodeProcessRunner(),
					ffprobePath: "ffprobe",
					signatureFps: 30,
				};
				const clip = clipOf(
					await t.capture({
						runStartedAt: NOW - 50000,
						connectedAt: epoch + cutMs,
					}),
					"a",
				);
				const stats = parseSignalstats(
					execFileSync(
						"ffmpeg",
						[
							"-v",
							"error",
							"-nostdin",
							"-i",
							clip.clipPath,
							"-vf",
							liveSignatureFilter(30),
							"-an",
							"-f",
							"null",
							"-",
						],
						{ encoding: "utf8" },
					),
					{ live: true },
				);
				expect(stats).toHaveLength(90);
				expect(
					stats.flatMap(({ yavg }, i) => (Number(yavg) < 75 ? [i] : [])),
				).toEqual([1, 4, 85, 88]);
				expect(liveAlignmentGrid(clip, 30, 90).activeRange).toEqual({
					start,
					end,
				});
				const mask = liveCaptureMask(clip.selection, 30, 90);
				expect(mask.reasons).toContain("capture-frame-rate-conversion");
				expect(mask.include).toEqual(
					stats.map((_, i) => i >= start && i < end),
				);
			}
		}, 15000);
		it.each([
			"FMP4",
			"TS",
		] as const)("masks a two-second publication delay and detects replayed bytes in %s", async (kind) => {
			const t = fixture(kind);
			const { jobDir } = t;
			const fmp4 = kind === "FMP4";
			const ext = fmp4 ? "m4s" : "ts";
			execFileSync("ffmpeg", [
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc=size=320x180:rate=25",
				"-t",
				"5",
				"-c:v",
				"libx264",
				"-g",
				"25",
				"-keyint_min",
				"25",
				"-pix_fmt",
				"yuv420p",
				"-f",
				"hls",
				"-hls_time",
				"1",
				"-hls_playlist_type",
				"vod",
				"-hls_segment_type",
				fmp4 ? "fmp4" : "mpegts",
				"-hls_segment_filename",
				join(jobDir, `s%d.${ext}`),
				join(jobDir, "video.m3u8"),
			]);
			for (const [i, key] of ["a", "b"].entries()) {
				const playlist = readFileSync(join(jobDir, "video.m3u8"), "utf8")
					.replaceAll('URI="init.mp4"', `URI="${key}/init.mp4"`)
					.replace(/^s(\d+)\./gm, `${key}/s$1.`);
				t.data.set(`out/video_${(i + 1) * 500000}.m3u8`, Buffer.from(playlist));
				if (fmp4)
					t.data.set(
						`out/${key}/init.mp4`,
						readFileSync(join(jobDir, "init.mp4")),
					);
				for (let j = 0; j < 5; j++) {
					const name = `s${j}.${ext}`;
					const path = `out/${key}/${name}`;
					t.data.set(path, readFileSync(join(jobDir, name)));
					const delta = j - i * 2;
					t.listedTimes.set(
						path,
						new Date(NOW + (delta < 0 ? -11 : delta - 2) * 1000).toISOString(),
					);
				}
			}
			t.deps.probe = {
				runner: createNodeProcessRunner(),
				ffprobePath: "ffprobe",
			};
			const set = await t.capture();
			const a = clipOf(set, "a");
			const b = clipOf(set, "b");
			expect(a.selection.timing?.commonDurationSec).toBeCloseTo(1, 5);
			expect(a.selection.timing?.retainedShare).toBeCloseTo(1 / 3);
			expect(b.selection.timing?.ptsStartSec).toBeCloseTo(
				(a.selection.timing?.ptsStartSec ?? 0) + 2,
				5,
			);
			expect(liveCaptureMask(a.selection, 25, 75).include).toEqual(
				Array.from({ length: 75 }, (_, i) => i >= 50),
			);
			expect(liveCaptureMask(b.selection, 25, 75).include).toEqual(
				Array.from({ length: 75 }, (_, i) => i < 25),
			);
			expect(b.selection.timing.decodedFrames).toBe(75);
			expect(liveCaptureMask(b.selection, 25, 75).reasons).not.toContain(
				"capture-frame-rate-conversion",
			);
			expect(liveCaptureMask(b.selection, 15, 45).reasons).toContain(
				"capture-frame-rate-conversion",
			);
			t.data.set(`out/b/s4.${ext}`, readFileSync(join(jobDir, `s0.${ext}`)));
			const replayed = await t.capture();
			expect(
				liveCaptureMask(clipOf(replayed, "a").selection, 25, 75).comparable,
			).toBe(false);
		}, 15000);
	},
);
