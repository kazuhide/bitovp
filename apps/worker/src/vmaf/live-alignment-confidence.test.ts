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
it("does not let an isolated luma retry overrule a complete motion match", () => {
	const n = 30;
	const correct = Array.from({ length: n }, (_, i) => ({
		yavg: 500,
		ydif:
			i === 12 ? 218 : i === 13 ? 436 : Math.round(20 + 15 * Math.sin(i * i)),
	}));
	const decoy = correct.map((_, i) => ({
		yavg: 500 + Math.sin(i * i + 2 * i) / 10,
		ydif: 1,
	}));
	const observed = decoy.map(({ yavg }, i) => ({
		yavg: i === 12 ? 64 : yavg,
		ydif: i === 12 ? 436 : Number(correct[i]?.ydif),
	}));
	const src = [...correct, ...decoy];
	const {
		alignment: r,
		signatureMode,
		signatureConflict,
	} = alignWithFallback(src, observed, {
		segmentFrames: n,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(signatureConflict).toBe(true);
	expect(signatureMode).toBe("luma");
	expect(r.segments[0]).toMatchObject({ included: false });
	expect(r.includedFrames).toBe(0);
	expect(r.segments[0]?.isolatedFrame).toBeUndefined();
});

it("withholds a checkerboard phase conflict without losing independently aligned neighbours", () => {
	function checkerboard(brighter: number[], black: boolean) {
		let inverted = false;
		const pictures = Array.from({ length: 30 }, (_, i) => {
			if ([2, 9, 14, 15, 22, 27].includes(i)) inverted = !inverted;
			const lift = Number(brighter.includes(i));
			const a = 72 + lift,
				b = 184 + lift;
			return black && i === 14
				? ([16, 16] as const)
				: inverted
					? ([b, a] as const)
					: ([a, b] as const);
		});
		return pictures.map(([a, b], i) => {
			const [x, y] = pictures[i - 1] ?? [a, b];
			return {
				yavg: 2 * (a + b),
				ydif: 2 * (Math.abs(a - x) + Math.abs(b - y)),
			};
		});
	}
	const src = checkerboard([3, 7, 20, 26], false);
	const observed = checkerboard([1, 5, 18, 24], true);
	const single = alignWithFallback(src, observed, {
		segmentFrames: 30,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(single.signatureConflict).toBe(true);
	expect(single.alignment.includedFrames).toBe(0);
	const r = align(src, [...src, ...observed, ...src], 30);
	expect(r.segments.map((s) => s.included)).toEqual([true, false, true]);
	expect(r.includedFrames).toBe(60);
	expect(r.offset).toBe(0);
});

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
