import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeProcessRunner } from "../feeder/process-runner";
import { liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";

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
