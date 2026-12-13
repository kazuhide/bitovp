import { expect, it } from "vitest";
import { fileQcComparisonBoundary } from "../file-qc-shared";
import { reviewFrameIndex, stepReviewFrame } from "./review-frames";

const grid = { num: 1, den: 25, count: 5 };
const range = { startSeconds: 0.02, endSeconds: 0.13 };
const ntsc = { num: 1001, den: 30_000, count: 100 };

it("does not expose the first excluded frame when extending a 2.56 s finding", () => {
	const window = {
		startSeconds: 0,
		endSeconds: fileQcComparisonBoundary(2.56, 2),
	};
	const cfr = { ...grid, count: 200 };
	expect(stepReviewFrame(cfr, window, 4.5, 1)).toEqual({
		index: 113,
		seconds: 4.54,
	});
	expect(stepReviewFrame(cfr, window, 4.54, 1)).toBeNull();
});

it("steps from the containing frame to the center of the visible part of its neighbor", () => {
	expect(stepReviewFrame(grid, range, 0.04, -1)).toEqual({
		index: 0,
		seconds: 0.03,
	});
	expect(stepReviewFrame(grid, range, 0.079, 1)).toEqual({
		index: 2,
		seconds: 0.1,
	});
	expect(stepReviewFrame(grid, range, 0.08, 1)).toEqual({
		index: 3,
		seconds: 0.125,
	});
	expect(stepReviewFrame(grid, range, 0.02, -1)).toBeNull();
	expect(stepReviewFrame(grid, range, 0.125, 1)).toBeNull();
	expect(stepReviewFrame(grid, range, 0.019999, 1)).toBeNull();
	expect(stepReviewFrame(grid, range, 0.13, -1)).toBeNull();
});

it("requires a representable microsecond within the half-open overlap", () => {
	const tiny = { startSeconds: 0.039999, endSeconds: 0.0400001 };
	expect(stepReviewFrame(grid, tiny, 0.039999, 1)).toEqual({
		index: 1,
		seconds: 0.04,
	});
	expect(stepReviewFrame(grid, tiny, 0.04, -1)).toEqual({
		index: 0,
		seconds: 0.039999,
	});
	expect(
		stepReviewFrame(grid, { ...tiny, startSeconds: 0.0399991 }, 0.04, -1),
	).toBeNull();
	expect(
		stepReviewFrame(grid, { ...tiny, endSeconds: 0.04 }, 0.039999, 1),
	).toBeNull();
	expect(
		stepReviewFrame(grid, { ...tiny, startSeconds: 0.0399991 }, 0.0399991, 1),
	).toBeNull();
});

it("handles fractional frame boundaries and integer ticks that round in binary", () => {
	for (const [seconds, expected] of [
		[0.033366, 0],
		[1001 / 30_000, 1],
		[0.033367, 1],
		[0.066733, 1],
		[2002 / 30_000, 2],
		[0.066734, 2],
		[1.000999, 29],
		[1.001, 30],
	] as const) {
		expect(reviewFrameIndex(ntsc, seconds)).toBe(expected);
	}
	const clip = { startSeconds: 0, endSeconds: 1 };
	expect(stepReviewFrame(ntsc, clip, 0, 1)).toEqual({
		index: 1,
		seconds: 0.05005,
	});
	expect(stepReviewFrame(ntsc, clip, 1001 / 30_000, 1)).toEqual({
		index: 2,
		seconds: 0.083417,
	});
	// 0.0079 * 1_000_000 is slightly above 7900. Its exclusive end stays at tick 7900.
	expect(
		stepReviewFrame(
			{ num: 79, den: 10_000, count: 3 },
			{ ...clip, endSeconds: 0.0079 },
			0,
			1,
		),
	).toBeNull();
});

it("preserves boundary identity when the clock multiplies a rounded period", () => {
	const at24 = { num: 1, den: 24, count: 500 };
	const at30 = { ...ntsc, count: 500 };
	for (const [source, index] of [
		[at24, 275],
		[at30, 138],
	] as const) {
		const startSeconds = index * (source.num / source.den);
		const clip = { startSeconds, endSeconds: startSeconds + 1 };
		expect(reviewFrameIndex(source, startSeconds)).toBe(index);
		expect(stepReviewFrame(source, clip, startSeconds, 1)?.index).toBe(
			index + 1,
		);
		expect(stepReviewFrame(source, clip, startSeconds, -1)).toBeNull();
	}
});

it("never extends observation to a rounded-up file duration", () => {
	const clip = { startSeconds: 0, endSeconds: 3.337 };
	expect(reviewFrameIndex(ntsc, 3.336666)).toBe(99);
	expect(reviewFrameIndex(ntsc, 3.336667)).toBeNull();
	expect(stepReviewFrame(ntsc, clip, 3.336666, 1)).toBeNull();
	expect(stepReviewFrame(ntsc, clip, 3.336667, -1)).toBeNull();
});

it("keeps absolute frame identity after four hours and with large rational components", () => {
	const long = { ...ntsc, count: 500_000 };
	const clip = { startSeconds: 0, endSeconds: 15_000 };
	const step = stepReviewFrame(long, clip, 14414.4, 1);
	expect(step).toEqual({ index: 432_001, seconds: 14414.45005 });
	expect(stepReviewFrame(long, clip, step?.seconds ?? NaN, -1)).toEqual({
		index: 432_000,
		seconds: 14414.416683,
	});
	const scale = 300_000_000_000_000;
	const large = { num: scale, den: scale * 25, count: Number.MAX_SAFE_INTEGER };
	expect(stepReviewFrame(large, range, 0.08, -1)).toEqual({
		index: 1,
		seconds: 0.06,
	});
});

it("rejects invalid clocks, out-of-domain rates and missing observations", () => {
	for (const invalid of [0, -1, 0.5, NaN, Infinity, 2 ** 53]) {
		for (const key of ["num", "den", "count"]) {
			const bad = { ...grid, [key]: invalid };
			expect(reviewFrameIndex(bad, 0)).toBeNull();
			expect(stepReviewFrame(bad, range, 0.04, 1)).toBeNull();
		}
	}
	for (const value of [-0.0000001, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
		expect(reviewFrameIndex(grid, value)).toBeNull();
		expect(stepReviewFrame(grid, range, value, 1)).toBeNull();
		expect(
			stepReviewFrame(grid, { ...range, startSeconds: value }, 0.04, 1),
		).toBeNull();
		expect(
			stepReviewFrame(grid, { ...range, endSeconds: value }, 0.04, 1),
		).toBeNull();
	}
	expect(reviewFrameIndex({ ...grid, num: 26 }, 0)).toBeNull();
	expect(reviewFrameIndex({ ...grid, den: 241 }, 0)).toBeNull();
	expect(reviewFrameIndex({ ...grid, den: 1 }, 1)).toBe(1);
	expect(reviewFrameIndex({ ...grid, den: 240 }, 0.005)).toBe(1);
	expect(stepReviewFrame(grid, range, 0.04, 0 as 1)).toBeNull();
});
