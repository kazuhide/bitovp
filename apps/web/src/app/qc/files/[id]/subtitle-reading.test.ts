import { expect, it, vi } from "vitest";
import {
	applyReading,
	measureReading,
	measureTrack,
	readingExample,
	readingValue,
} from "./subtitle-reading";
import type { CheckedCue, SubtitleTrack } from "./subtitle-track";

const cue: CheckedCue = {
	number: 1,
	from: 100,
	to: 1100,
	overlap: false,
	overrun: false,
	text: "123456789012",
};
const sample: SubtitleTrack = {
	cues: [cue],
	name: "sample.vtt",
	format: "WebVTT",
	durationMs: 2000,
	digest: null,
	flagged: [],
};
const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

it.each([
	["日　 本\t語。", 4, 4, 1],
	["🇯🇵👩🏽‍💻\ne\u0301", 3, 2, 2],
	["<i>ok</i>\n2\n3", 11, 9, 3],
	["abc\n口。", 5, 3, 2],
] as const)("counts displayed graphemes in %s", (text, characters, longestLine, lines) => {
	expect(measureReading({ ...cue, text }, segments)).toEqual({
		durationMs: 1000,
		characters,
		longestLine,
		lines,
	});
});

it("keeps exact boundaries and displays a fractional excess even if it rounds down", () => {
	const base = measureReading(cue, segments);
	const values = applyReading(sample, [base], readingExample);
	expect(values?.reading?.flagged).toBe(0);
	expect(values?.flagged).toEqual([]);
	const at999 = { ...cue, to: 1099 };
	const checked = applyReading(
		{ ...sample, cues: [at999] },
		[{ ...base, durationMs: 999 }],
		readingExample,
	);
	const m = checked?.flagged[0]?.reading;
	if (!m) throw new Error("Missing speed flag");
	expect(m.issues).toEqual(["short", "fast"]);
	expect(readingValue(m, "fast", readingExample)).toBe(">12");
	expect(checked?.reading?.flagged).toBe(1);
	expect(sample.cues[0]?.reading).toBeUndefined();
});

it("deduplicates timing and reading flags without losing any reason or assuming a duration", () => {
	const row = {
		...cue,
		overrun: null,
		overlap: true,
		text: "A very long line with many nonspace characters\nSecond\nThird",
		to: 600,
	};
	const track = { ...sample, cues: [row], durationMs: null, flagged: [row] };
	const result = applyReading(
		track,
		[measureReading(row, segments)],
		readingExample,
	);
	expect(result?.flagged).toHaveLength(1);
	expect(result?.reading?.counts).toEqual({
		short: 1,
		fast: 1,
		wide: 1,
		tall: 1,
	});
	expect(result?.flagged[0]?.overrun).toBeNull();
	expect(result?.flagged[0]?.overlap).toBe(true);
	expect(applyReading(track, [], readingExample)).toBeNull();
	expect(
		applyReading(track, [measureReading(cue, segments)], readingExample),
	).toBeNull();
});

it("cancels a large read before reaching the last cue", async () => {
	const ctrl = new AbortController();
	const finalText = vi.fn(() => cue.text);
	const end = {
		...cue,
		get text() {
			return finalText();
		},
	};
	const result = measureTrack(
		[...Array.from({ length: 1000 }, () => cue), end],
		ctrl.signal,
	);
	ctrl.abort();
	expect(await result).toBeNull();
	expect(finalText).not.toHaveBeenCalled();
});
