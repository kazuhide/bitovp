import { scoreLiveFrames } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";

async function result(durationMs: number[], fps: number) {
	const t = fixture("FMP4", "HLS", ["a"]);
	const frames: { pts_time: string; duration_time: string; pkt_pos: string }[] =
		[];
	for (let i = 0; i < 3; i++) {
		let ms = i * 1000;
		for (const duration of durationMs) {
			frames.push({
				pts_time: String(5 + ms / 1000),
				duration_time: String(duration / 1000),
				pkt_pos: String((i + 1) * 10),
			});
			ms += duration;
		}
	}
	t.deps.probe = {
		ffprobePath: "ffprobe",
		signatureFps: fps,
		runner: {
			run: async () => ({
				code: 0,
				stderr: "",
				stdout: JSON.stringify({ frames }),
			}),
		},
	};
	const clip = clipOf(await t.capture(), "a");
	const scope = liveCaptureMask(clip.selection, fps, 3 * fps);
	expect(scope.include.every(Boolean)).toBe(true);
	expect(clip.selection.timing.decodedFrames).toBe(frames.length);
	const { scoring } = scoreLiveFrames({
		frames: Array.from({ length: 3 * fps }, (_, frameNum) => ({
			frameNum,
			vmaf: 94,
		})),
		stride: 1,
		aligned: Array(3 * fps).fill(true),
		masked: Array(3 * fps).fill(false),
		window: { ...scope, commonSeconds: 3 },
	});
	return scoring;
}

describe("Live cadence before the fps filter", () => {
	it("excludes partial original pictures from alignment and scoring at both ends after 25 to 30 fps conversion", async () => {
		const t = fixture("FMP4", "HLS", ["a"]);
		const key = "out/video_500000.m3u8";
		const epoch = NOW - 2875;
		for (let i = 0; i < 3; i++)
			t.listedTimes.set(
				`out/a/s${i}.m4s`,
				new Date(NOW - 1650 + 750 * i).toISOString(),
			);
		const playlist = t.data.get(key)?.toString() ?? "";
		t.data.set(
			key,
			Buffer.from(
				playlist.replace(
					"#EXTINF:",
					`#EXT-X-PROGRAM-DATE-TIME:${new Date(epoch).toISOString()}\n#EXTINF:`,
				),
			),
		);
		const frames = Array.from({ length: 75 }, (_, i) => ({
			pts_time: String(15 + i / 25),
			duration_time: "0.04",
			pkt_pos: String(10 * (1 + Math.floor(i / 25))),
		}));
		t.deps.probe = {
			ffprobePath: "ffprobe",
			signatureFps: 30,
			runner: {
				run: async () => ({
					code: 0,
					stderr: "",
					stdout: JSON.stringify({ frames }),
				}),
			},
		};
		const clip = clipOf(
			await t.capture({ runStartedAt: NOW - 50000, connectedAt: epoch + 125 }),
			"a",
		);
		// Original picture [120 ms,160 ms) appears at 4/30. The picture
		// [2840 ms,2880 ms) at 85/30 crosses the upper cut at 2875 ms.
		expect(liveAlignmentGrid(clip, 30, 90).activeRange).toEqual({
			start: 5,
			end: 85,
		});
		expect(liveCaptureMask(clip.selection, 30, 90).include).toEqual(
			Array.from({ length: 90 }, (_, i) => i >= 5 && i < 85),
		);
	});
	it.each([
		[[250, 250, 250, 250], 2],
		[[500, 500], 4],
		// Four decoded pictures, four slots. Slot zero is occupied twice,
		// slot one is skipped. Counting only the totals cannot detect this.
		[[80, 420, 250, 250], 4],
	] as const)("withholds ranking on a converted grid (%j ms per frame at %i fps)", async (durations, fps) => {
		const s = await result([...durations], fps);
		expect(s).toMatchObject({
			included: 3 * fps,
			status: "reference",
			missing: 0,
			sampledOut: 0,
		});
		expect(s.issues).toContain("capture-frame-rate-conversion");
	});
	it("accepts a nonzero origin and small timestamp jitter without conversion", async () => {
		const s = await result([249, 251, 251, 249], 4);
		expect(s).toMatchObject({ included: 12, status: "comparable", issues: [] });
	});
});
