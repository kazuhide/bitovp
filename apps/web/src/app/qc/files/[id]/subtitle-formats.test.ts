import fc from "fast-check";
import { expect, it } from "vitest";
import { parseSubtitles } from "./subtitle-parser";
import {
	bindTimedTranslations,
	bindTranslations,
	parseTranscript,
} from "./subtitle-transcript";

const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (source: string) => parseSubtitles(bytes(source));
const read = (data: unknown) => parseTranscript(bytes(JSON.stringify(data)));
const ttml = (body: string, extra = "") =>
	'<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ' +
	extra +
	"><body><div>" +
	body +
	"</div></body></tt>";

it("reads TTML text spans, entities, line breaks, frame and offset clocks without executing markup", () => {
	expect(
		parse(
			ttml(
				'<p begin="00:00:01:12" dur="500ms">Tom &amp; <span>Meg</span><br/>こんにちは</p><p begin="2s" end="72f">&lt;img&gt;</p>',
				'ttp:frameRate="24"',
			),
		),
	).toEqual({
		format: "TTML",
		cues: [
			{ number: 1, from: 1500, to: 2000, text: "Tom & Meg\nこんにちは" },
			{ number: 2, from: 2000, to: 3000, text: "<img>" },
		],
	});
	expect(
		parse(
			ttml(
				'<p begin="00:00:00:00" end="30f">A</p>',
				'ttp:frameRate="30" ttp:frameRateMultiplier="1000 1001"',
			),
		),
	).toMatchObject({ cues: [{ to: 1001 }] });
});
it.each([
	ttml('<p begin="00:00:02:30" end="10s">A</p>'),
	ttml('<p begin="1s" dur="10s" end="5s">A</p>'),
	ttml('<p begin="1s" end="5s"><span begin="1s">A</span></p>'),
	ttml('<p begin="1s" end="5s">A</p>', 'ttp:timeBase="smpte"'),
	ttml('<div timeContainer="seq"><p begin="1s" end="2s">A</p></div>'),
	ttml('<p begin="0" end="2s">A</p>'),
	ttml('<p begin="1s" end="2s">A</p><p begin="0s" end="3s">B</p>'),
	ttml('<p begin="1s" end="2s">A</p><image/>'),
	ttml('<p begin="1s" end="2s">A</p>').replace("ns/ttml", "unrelated"),
	'<!DOCTYPE tt [<!ENTITY example "text">]>' +
		ttml('<p begin="1s" dur="1s">&example;</p>'),
])("rejects unsupported, partial and untrusted TTML %#", (text) => {
	expect(parse(text)).toMatchObject({ error: "syntax" });
});

const ass =
	"[Script Info]\nTimer: 100.0000\n[Events]\nFormat: Layer, Start, End, Style, Text\n";
it("keeps ASS dialogue commas, strips overrides, ignores comments and rejects unsupported drawings and changed clocks", () => {
	expect(
		parse(
			ass +
				"Comment: skip\nDialogue: 1,0:00:00.01,0:01:00.00,Default,{\\i1}Yes, sir\\NPlease",
		),
	).toEqual({
		format: "ASS",
		cues: [{ number: 1, from: 10, to: 60000, text: "Yes, sir\nPlease" }],
	});
	for (const bad of [
		`${ass}Dialogue: 1,0:00:00.01,0:01:00.00,Default,{\\p1}m 0 0`,
		`${ass}Dialogue: 1,0:00:00.01,0:00:00.00,Default,Text`,
		ass.replace("100.", "99.") +
			"Dialogue: 1,0:00:00.01,0:00:05.00,Default,Text",
	])
		expect(parse(bad)).toMatchObject({ error: "syntax" });
});

const one = {
	start: 1.234,
	end: 2.345,
	text: "Hello",
	translation: "こんにちは",
	confidence: 0.92,
};
it("accepts timecoded JSON and Whisper words without copying unrelated fields or manufacturing translations", () => {
	const result = read({ segments: [{ ...one, id: 91, token: "other" }] });
	if ("error" in result) throw Error(result.error);
	const speech = result.cues;
	expect(speech).toEqual([
		{
			number: 1,
			from: 1234,
			to: 2345,
			text: one.text,
			translation: one.translation,
			confidence: one.confidence,
			annotation: false,
		},
	]);
	expect(
		read({ words: [{ start: 1, end: 2, word: "Hello", probability: 0.5 }] }),
	).toMatchObject({ cues: [{ text: "Hello", confidence: 0.5 }] });
	expect(
		bindTimedTranslations(speech, [
			{ from: 1234, to: 2345, number: 1, text: "Bonjour" },
		])?.[0]?.translation,
	).toBe("Bonjour");
	expect(
		bindTimedTranslations(speech, [
			{ from: 1234, to: 2346, number: 1, text: "Bonjour" },
		]),
	).toBeNull();
	expect(
		bindTranslations(speech, [{ number: 2, translation: "Bonjour" }]),
	).toBeNull();
	expect(
		bindTranslations(speech, [{ number: 1, translation: "\n" }]),
	).toBeNull();
	expect(bindTranslations(speech, [])).toBeNull();
});
it("rejects the entire transcript for bad times, partial records, invalid confidence, text and encoding", () => {
	for (const bad of [
		{ start: -0.0001 },
		{ start: 2.3449 },
		{ start: 10 },
		{ start: "1" },
		{ end: null },
		{ confidence: null },
		{ confidence: 1.01 },
		{ confidence: -0.1 },
		{ kind: "invalid" },
		{ translation: 1 },
		{ text: "\0" },
		{ text: "\uD83D" },
		{ text: "a".repeat(4097) },
	])
		expect(read({ segments: [one, { ...one, ...bad }] })).toMatchObject({
			error: "syntax",
		});
	expect(read({ segments: [] })).toMatchObject({ error: "syntax" });
	expect(read({ segments: [one, { ...one, start: 0 }] })).toMatchObject({
		error: "syntax",
	});
	expect(parseTranscript(Uint8Array.from([0xff]))).toEqual({
		error: "encoding",
	});
});

it("PBT preserves valid integer milliseconds through decimal seconds and rejects decreasing starts", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 36_000_000 }),
			fc.integer({ min: 1, max: 5000 }),
			(start, duration) => {
				const row = {
					start: start / 1000,
					end: (start + duration) / 1000,
					text: "言葉",
				};
				expect(read({ segments: [row] })).toMatchObject({
					cues: [{ from: start, to: start + duration }],
				});
				expect(
					read({ segments: [row, { ...row, start: (start - 1) / 1000 }] }),
				).toMatchObject({ error: "syntax" });
			},
		),
	);
});
