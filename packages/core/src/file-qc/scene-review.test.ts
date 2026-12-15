import fc from "fast-check";
import { expect, it } from "vitest";
import {
	coversFileQcScene,
	intakeBlackReview,
	sceneOverlap,
} from "./scene-review";

it("conserves every measured millisecond in both directions and merges only full containment", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 0, max: 10000000 }), {
				minLength: 4,
				maxLength: 4,
			}),
			(xs) => {
				const [aStart = 0, aEnd = 0, bStart = 0, bEnd = 0] = xs;
				const result = sceneOverlap({ aStart, aEnd, bStart, bEnd });
				if (aStart >= aEnd || bStart >= bEnd) {
					expect(result).toBeNull();
					return;
				}
				expect(result?.onlyA).toBe(aEnd - aStart - (result?.common ?? -1));
				expect(result?.onlyB).toBe(bEnd - bStart - (result?.common ?? -1));
				expect(
					coversFileQcScene(
						{ startMs: aStart, endMs: aEnd },
						{ startMs: bStart, endMs: bEnd },
					),
				).toBe(aStart <= bStart && bEnd <= aEnd);
			},
		),
		{ numRuns: 2000, seed: 3901 },
	);
});
const audio = {
	observedEndMs: 16000,
	openSilenceAtMs: null,
	silence: [],
	loudnessSamples: [1, 2, 3, 4, 5, 6, 7].map((i) => ({
		atMs: i * 1000,
		momentaryCentiLufs: -2500,
	})),
};
const sample = {
	durationMs: 16000,
	window: { startMs: 1000, endMs: 6000 },
	cleanScan: true,
	audio: [audio],
};
it("requires complete coverage with sound and never treats programme edges, silence or an unmeasured track as a transition", () => {
	expect(intakeBlackReview(sample)).toBe(true);
	for (const evidence of [
		{ durationMs: null },
		{ cleanScan: false },
		{ durationMs: 6000 },
		{ window: { startMs: 0, endMs: 5000 } },
		{ window: { startMs: 1000, endMs: 6001 } },
		{ audio: [] },
		{ audio: [{ ...audio, observedEndMs: 5999 }] },
		{ audio: [audio, { ...audio, loudnessSamples: [] }] },
		{ audio: [{ ...audio, loudnessSamples: audio.loudnessSamples.slice(3) }] },
		{ audio: [{ ...audio, openSilenceAtMs: 5000 }] },
	]) {
		expect(intakeBlackReview({ ...sample, ...evidence })).toBe(false);
	}
});
it("even a single millisecond of overlapping detected silence retains the original severity", () => {
	fc.assert(
		fc.property(fc.integer({ min: 1000, max: 5999 }), (ms) => {
			expect(
				intakeBlackReview({
					...sample,
					audio: [
						audio,
						{ ...audio, silence: [{ startMs: ms, endMs: ms + 1 }] },
					],
				}),
			).toBe(false);
		}),
	);
});
