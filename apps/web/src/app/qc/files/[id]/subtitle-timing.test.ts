import { expect, it } from "vitest";
import { subtitleActive, subtitleTiming } from "./subtitle-timing";

it("marks both sides even when a long cue spans several disjoint cues", () => {
	const cues = [
		{ from: 0, to: 100 },
		{ from: 10, to: 20 },
		{ from: 30, to: 40 },
		{ from: 99, to: 110 },
		{ from: 110, to: 120 },
	] as const;
	expect(subtitleTiming(cues, 110)).toEqual([
		{ overlap: true, overrun: false },
		{ overlap: true, overrun: false },
		{ overlap: true, overrun: false },
		{ overlap: true, overrun: false },
		{ overlap: false, overrun: true },
	]);
});

it("distinguishes duplicate occurrences, touching edges and unknown duration", () => {
	const same = { from: 1, to: 3 };
	expect(subtitleTiming([], null)).toEqual([]);
	expect(subtitleTiming([same], null)).toEqual([
		{ overlap: false, overrun: null },
	]);
	expect(subtitleTiming([same, same, { from: 3, to: 4 }], null)).toEqual([
		{ overlap: true, overrun: null },
		{ overlap: true, overrun: null },
		{ overlap: false, overrun: null },
	]);
});

it("keeps one-millisecond boundaries exact at the integer limit", () => {
	const end = Number.MAX_SAFE_INTEGER;
	const cues = [
		{ from: end - 2, to: end - 1 },
		{ from: end - 1, to: end },
	];
	expect(subtitleTiming(cues, end - 1)).toEqual([
		{ overlap: false, overrun: false },
		{ overlap: false, overrun: true },
	]);
});

it("rejects malformed cues, decreasing starts and invalid known durations", () => {
	const valid = { from: 1, to: 4 };
	for (const bad of [
		{ from: -1, to: 1 },
		{ from: 2, to: 2 },
		{ from: 3, to: 2 },
		{ from: NaN, to: 2 },
		{ from: 1.5, to: 2 },
		{ from: 1, to: 2 ** 53 },
	])
		expect(subtitleTiming([bad], null)).toBeNull();
	expect(subtitleTiming([valid, { from: 0, to: 1 }], null)).toBeNull();
	for (const duration of [-1, 0, 1.5, NaN, Infinity, 2 ** 53]) {
		expect(subtitleTiming([valid], duration)).toBeNull();
	}
});

it("selects an active cue from its inclusive start to its exclusive end", () => {
	const cue = { from: 8, to: 12 };
	expect(subtitleActive(cue, 7.99)).toBe(false);
	expect(subtitleActive(cue, 8)).toBe(true);
	expect(subtitleActive(cue, 11.99)).toBe(true);
	expect(subtitleActive(cue, 12)).toBe(false);
	expect(subtitleActive(cue, NaN)).toBe(false);
	expect(subtitleActive({ from: -1, to: 1 }, 0)).toBe(false);
	expect(subtitleActive({ from: 1, to: 1.5 }, 1)).toBe(false);
});
