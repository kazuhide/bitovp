import { describe, expect, it } from "vitest";
import { alignWithFallback, LOW_CONFIDENCE_THRESHOLD } from "./live-processor";
import type { FrameStats } from "./signatures";

// Known ground truth, independent of codecs and input media. Three full
// wraps ensure that the last piece of one play cannot bias the next.
const rates = [24, 25, 30000 / 1001, 30, 50, 60000 / 1001];
function pattern(frames: number): FrameStats[] {
	let seed = 871;
	return Array.from({ length: frames }, () => {
		seed = (seed * 16807) % 2147483647;
		return { yavg: 16 + (seed % 220) };
	});
}
function align(src: FrameStats[], dist: FrameStats[], segmentFrames: number) {
	return alignWithFallback(src, dist, {
		segmentFrames,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	}).alignment;
}
describe.each(rates)("Live signature controls at %d fps", (fps) => {
	const n = Math.round(fps);
	const src = pattern(4 * n);
	function capture(offset: number) {
		return Array.from(
			{ length: src.length * 3 },
			(_, i) => src[(i + offset) % src.length] as FrameStats,
		);
	}
	it("recovers an injected one-frame shift on every segment across three plays", () => {
		for (const offset of [0, 1]) {
			const result = align(src, capture(offset), n);
			expect(result.includedSegments).toBe(12);
			expect(result.segments.every((s) => s.offset === offset)).toBe(true);
			expect(result.drift.detected).toBe(false);
		}
	});
	it("abstains for solid black, a frozen segment, and indistinguishable source phases", () => {
		const black = src.map(() => ({ yavg: 16 }));
		expect(align(black, black, n).includedSegments).toBe(0);
		const freeze = capture(0).fill({ yavg: 60 }, n, 2 * n);
		const result = align(src, freeze, n);
		expect(result.includedSegments).toBe(11);
		expect(result.segments[1]?.included).toBe(false);
		expect(align([...src, ...src], capture(0), n).includedSegments).toBe(0);
	});
	it("does not assert a majority when the source shifts halfway through", () => {
		const mid = (src.length * 3) / 2;
		const switched = [...capture(0).slice(0, mid), ...capture(n).slice(mid)];
		const result = align(src, switched, n);
		expect(result.agreeingSegments * 2).toBeLessThanOrEqual(
			result.includedSegments,
		);
		expect(result.drift.detected).toBe(true);
	});
});
