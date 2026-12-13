import { expect, it } from "vitest";
import { avDelta, previewLuma, readingFlags } from "./review-measures";

const policy = { minMs: 1000, maxCps: 20, maxLine: 10, maxLines: 2 };
const metrics = { durationMs: 1000, characters: 20, longestLine: 10, lines: 2 };
const clear = { short: false, fast: false, wide: false, tall: false };

it("allows exact limits and distinguishes reading speed from display time", () => {
	expect(readingFlags(metrics, policy)).toEqual(clear);
	expect(readingFlags({ ...metrics, durationMs: 999 }, policy)).toEqual({
		...clear,
		short: true,
		fast: true,
	});
	expect(readingFlags({ ...metrics, characters: 21 }, policy)).toEqual({
		...clear,
		fast: true,
	});
	expect(
		readingFlags({ ...metrics, longestLine: 11, lines: 3 }, policy),
	).toEqual({
		...clear,
		wide: true,
		tall: true,
	});
	expect(
		readingFlags({ ...metrics, durationMs: Number.MAX_SAFE_INTEGER }, policy),
	).toEqual(clear);
});

it("rejects inconsistent counts, unsupported limits and noninteger fields", () => {
	for (const bad of [
		{ durationMs: 0 },
		{ durationMs: 2 ** 53 },
		{ characters: 4097 },
		{ characters: -1 },
		{ characters: NaN },
		{ longestLine: 21 },
		{ longestLine: -1 },
		{ lines: 0 },
		{ lines: 4097 },
		{ lines: 1.5 },
	])
		expect(readingFlags({ ...metrics, ...bad }, policy)).toBeNull();
	for (const [name, high] of Object.entries({
		minMs: 10000,
		maxCps: 100,
		maxLine: 120,
		maxLines: 10,
	})) {
		for (const bad of [0, 1.5, high + 1, Infinity])
			expect(readingFlags(metrics, { ...policy, [name]: bad })).toBeNull();
	}
});

const video = { startMs: -30, durationMs: 1000 };
const audio = { startMs: 20, durationMs: 900 };

it("reports signed audio minus video offsets at both ends", () => {
	expect(avDelta(video, audio)).toEqual({ startMs: 50, endMs: -50 });
	expect(avDelta(audio, video)).toEqual({ startMs: -50, endMs: 50 });
	expect(avDelta(video, video)).toEqual({ startMs: 0, endMs: 0 });
	expect(
		avDelta(
			{ startMs: -1e12, durationMs: 1 },
			{ startMs: 1e12, durationMs: 1e12 },
		),
	).toEqual({ startMs: 2e12, endMs: 3e12 - 1 });
});

it("keeps usable starts when either duration is unavailable", () => {
	for (const durationMs of [null, 0, -1, 0.5, Infinity, NaN, 1e12 + 1]) {
		expect(avDelta(video, { ...audio, durationMs })).toEqual({
			startMs: 50,
			endMs: null,
		});
		expect(avDelta({ ...video, durationMs }, audio)).toEqual({
			startMs: 50,
			endMs: null,
		});
	}
	for (const startMs of [-1e12 - 1, 1e12 + 1, NaN, Infinity, 0.5]) {
		expect(avDelta({ ...video, startMs }, audio)).toBeNull();
		expect(avDelta(video, { ...audio, startMs })).toBeNull();
	}
});

it("preserves neutral grays and rounds preview values up at half codes", () => {
	for (let code = 0; code <= 255; code++)
		expect(previewLuma(code, code, code)).toBe(code);
	expect(previewLuma(255, 0, 0)).toBe(54);
	expect(previewLuma(0, 255, 0)).toBe(182);
	expect(previewLuma(0, 0, 255)).toBe(18);
	expect(previewLuma(0, 5, 179)).toBe(16); // 16.4998
	expect(previewLuma(0, 14, 76)).toBe(16); // 15.5
	expect(previewLuma(0, 24, 157)).toBe(29); // 28.5002
});

it("rejects invalid preview channels instead of clamping", () => {
	for (const value of [-1, 256, 1.5, NaN, Infinity]) {
		expect(previewLuma(value, 0, 0)).toBeNull();
		expect(previewLuma(0, value, 0)).toBeNull();
		expect(previewLuma(0, 0, value)).toBeNull();
	}
});
