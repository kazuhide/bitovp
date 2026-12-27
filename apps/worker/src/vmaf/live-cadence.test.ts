import { scoreLiveFrames } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { liveCaptureMask } from "./live-capture";
import { clipOf, fixture } from "./live-capture-set.fixture";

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
