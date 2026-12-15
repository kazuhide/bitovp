import fc from "fast-check";
import { expect, it } from "vitest";
import { alignTranscript } from "./subtitle-alignment";
import {
	textChecks,
	textDefaults,
	timingSummary,
} from "./subtitle-diagnostics";
import { subtitleSpeechDelta, subtitleTiming } from "./subtitle-timing";
import type { Utterance } from "./subtitle-transcript";

const limits = { startMs: 300, endMs: 500 };
const rows = (texts: string[], shift = 0): Utterance[] =>
	texts.map((text, i) => ({
		text,
		number: i + 1,
		from: 1000 + i * 2000 + shift,
		to: 2000 + i * 2000 + shift,
	}));

it("aligns a translation across split and merged cues and excludes model-only predictions from authoritative classifications", () => {
	const transcript = rows(["See you", "next week", "Take the train."]);
	const translations = ["また", "来週", "電車に乗って"];
	const withTranslation = transcript.map((item, i) => ({
		...item,
		translation: translations[i],
	}));
	const caption = rows(["また来週", "電車に", "乗って"]);
	const first = caption[0],
		next = caption[1],
		last = caption[2];
	if (!first || !next || !last) throw Error("Missing fixture");
	first.from = 1500;
	first.to = 4200;
	next.from = 5100;
	next.to = 5500;
	last.from = 5600;
	last.to = 6100;
	const match = alignTranscript(
		caption,
		withTranslation,
		"translation",
		limits,
	);
	expect(
		match.map((item) => [item.relation, item.cues.length, item.speech.length]),
	).toEqual([
		["exact", 1, 2],
		["exact", 2, 1],
	]);
	expect(match[0]?.delta).toEqual({
		startMs: 500,
		endMs: 200,
		startOutside: true,
		endOutside: false,
	});
	expect(match[1]?.delta).toMatchObject({ startMs: 100, endMs: 100 });
	expect(
		alignTranscript(caption, transcript, "translation", limits).every(
			(item) => !item.delta,
		),
	).toBe(true);
	expect(
		alignTranscript(caption, withTranslation, "model", limits).map(
			(item) => item.relation,
		),
	).toEqual(["model", "model"]);
});

it("can align a spoken phrase with ten word timestamps", () => {
	const words = rows(
		"one two three four five six seven eight nine ten".split(" "),
	).map((row, i) => ({ ...row, from: i * 150, to: i * 150 + 150 }));
	const matched = alignTranscript(
		rows([words.map((item) => item.text).join(" ")]),
		words,
		"same",
		limits,
		true,
	);
	expect(matched).toHaveLength(1);
	expect(matched[0]?.delta).toMatchObject({
		startMs: 1000,
		endMs: 500,
		endOutside: false,
	});
});

it("never turns uncertain ASR, repeated phrases, non-dialogue or conflicting numbers into a timing pass", () => {
	for (const [input, output, reason] of [
		[["yes", "yes"], ["yes", "yes"], "repeated"],
		[["Pay $10"], ["Pay $20"], "differentNumber"],
		[["[music]"], ["♪ Congratulations"], "annotation"],
		[["I am going"], ["I am gone"], "similar"],
	] as const) {
		const result = alignTranscript(
			rows([...output]),
			rows([...input]),
			"same",
			limits,
		);
		expect(
			result.every((item) => item.delta === null && item.relation === reason),
		).toBe(true);
	}
	const [one] = rows(["Welcome"]);
	if (!one) throw Error();
	expect(
		alignTranscript([one], [{ ...one, confidence: 0.2 }], "same", limits),
	).toMatchObject([{ relation: "confidence", delta: null, confidence: 0.2 }]);
});

it("only calls a speech-only gap a possible omission when anchored on both sides", () => {
	const speech = rows([
		"Intro",
		"First sentence",
		"Missing line",
		"Last sentence",
		"[music]",
		"Credits",
	]);
	const targets = speech.filter((item) => [2, 4].includes(item.number));
	const alignment = alignTranscript(targets, speech, "same", limits);
	expect(alignment.map((row) => row.relation)).toEqual([
		"unresolved",
		"exact",
		"omission",
		"exact",
		"annotation",
		"unresolved",
	]);
	expect(
		alignTranscript(
			targets,
			speech.map((item) => ({ ...item, confidence: 0.1 })),
			"same",
			limits,
		).some((item) => item.relation === "omission"),
	).toBe(false);
});

it("measures signed median, absolute error, p95, offset, drift and isolated changes separately", () => {
	function metrics(signed: number[]) {
		return timingSummary(
			signed.map((ms, i) => ({
				at: i * 10000,
				delta: {
					startMs: ms,
					endMs: 0,
					startOutside: Math.abs(ms) > 300,
					endOutside: false,
				},
			})),
		);
	}
	expect(metrics([])).toEqual({ count: 0, start: null, end: null });
	expect(metrics([0]).start?.pattern).toBe("insufficient");
	expect(metrics([-500, -520, -480, -510, -495]).start).toMatchObject({
		offset: -500,
		absMedian: 500,
		p95: 520,
		pattern: "offset",
		outside: 5,
	});
	const drift = metrics([0, -100, -200, -300, -400, -500]);
	expect(drift.start).toMatchObject({ pattern: "drift", driftMs: -500 });
	expect(drift.end).toMatchObject({ pattern: "within", p95: 0 });
	expect(metrics([0, 0, 800, 0, 0]).start?.pattern).toBe("local");
	expect(metrics([0, 0, 500, 500, 500]).start?.pattern).toBe("local");
});

it("uses the furthest prior end for gaps and finds broken text, controls, repetitions and long holds", () => {
	const cues = rows(["Same", "Same", "「broken", "\ufffd\u200b", "<i></i>"]);
	const first = cues[0];
	if (!first) throw Error();
	first.to = 8950;
	expect(textChecks(cues, textDefaults)).toEqual([
		["longHold"],
		["duplicate"],
		["brackets"],
		["replacement", "invisible"],
		["shortGap", "blank"],
	]);
});

it("PBT matches both signed edges and inclusive thresholds exactly, keeping an absent interval unknown", () => {
	const edge = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER - 10000 });
	const tol = fc.integer({ min: 0, max: 10000 });
	fc.assert(
		fc.property(edge, edge, tol, tol, (a, b, startMs, endMs) => {
			const cue = { from: a, to: a + 5000 },
				speech = { from: b, to: b + 1200 };
			const delta = subtitleSpeechDelta(cue, speech, { startMs, endMs });
			expect(delta).toMatchObject({
				startMs: a - b,
				endMs: cue.to - speech.to,
				startOutside: Math.abs(a - b) > startMs,
				endOutside: Math.abs(cue.to - speech.to) > endMs,
			});
			expect(subtitleSpeechDelta(cue, null, { startMs, endMs })).toBeNull();
			expect(
				subtitleSpeechDelta(cue, { ...speech, to: b }, { startMs, endMs }),
			).toBeNull();
		}),
	);
});

it("PBT agrees with exhaustive overlap classification for ties, nested windows and unknown durations", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(fc.nat(3000), fc.integer({ min: 1, max: 500 })), {
				maxLength: 80,
			}),
			fc.option(fc.integer({ min: 1, max: 4000 })),
			(pairs, duration) => {
				const cues = pairs
					.map(([from, length]) => ({ from, to: from + length }))
					.sort((a, b) => a.from - b.from);
				expect(subtitleTiming(cues, duration)).toEqual(
					cues.map((cue, i) => ({
						overrun: duration === null ? null : cue.to > duration,
						overlap: cues.some(
							(other, j) =>
								i !== j && cue.from < other.to && other.from < cue.to,
						),
					})),
				);
			},
		),
	);
});

it("PBT partitioning never repeats, reverses or drops a source row, even on ambiguous multilingual inputs", () => {
	const phrases = fc.array(
		fc.constantFrom(
			"Hello",
			"Hello again",
			"again",
			"こんにちは",
			"你好",
			"42",
			"[music]",
			"010",
			"",
		),
		{ maxLength: 40 },
	);
	fc.assert(
		fc.property(
			phrases,
			phrases,
			fc.integer({ min: -950, max: 950 }),
			(left, right, offset) => {
				const cues = rows(left, offset),
					speech = rows(right);
				const result = alignTranscript(cues, speech, "same", limits);
				expect(result.flatMap((r) => r.cues)).toEqual(cues);
				expect(result.flatMap((r) => r.speech)).toEqual(speech);
				for (const row of result)
					if (row.relation !== "exact") expect(row.delta).toBeNull();
			},
		),
	);
});

it("keeps all 10,000 anchors on a long track with a signed clock shift", () => {
	const input = Array.from({ length: 10000 }, (_, i) => `Phrase ${i}`);
	const result = alignTranscript(rows(input, 500), rows(input), "same", limits);
	expect(result).toHaveLength(input.length);
	expect(
		result.every(
			(row) => row.delta?.startMs === 500 && row.delta.endMs === 500,
		),
	).toBe(true);
});
