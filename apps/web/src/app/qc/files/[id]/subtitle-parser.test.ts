import { expect, it } from "vitest";
import { parseSubtitles, SUBTITLE_MAX_BYTES } from "./subtitle-parser";

const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (text: string) => parseSubtitles(bytes(text));
const srt = "00:00:01,000 --> 00:00:02,000";
const vtt = "00:01.000 --> 00:02.000";

it("preserves literal subtitle text, normalizes line endings and assigns source ordinals", () => {
	const text = '<b>One</b> &amp; <img src="invalid">\n二行目';
	const input = [
		"\uFEFF77",
		"00:00:01,001 --> 00:00:02,999",
		text,
		"",
		"99",
		"00:00:01,001 --> 00:00:02,999",
		text,
		"",
		"100",
		"00:00:02,000 --> 100:00:00,001",
		"  Three  ",
	].join("\n");
	for (const newline of ["\n", "\r\n", "\r"]) {
		expect(parse(input.replaceAll("\n", newline))).toEqual({
			format: "SRT",
			cues: [
				{ number: 1, from: 1001, to: 2999, text },
				{ number: 2, from: 1001, to: 2999, text },
				{ number: 3, from: 2000, to: 360000001, text: "  Three  " },
			],
		});
	}
});

it("accepts WebVTT title, notes, cue identifiers, display settings and either clock form", () => {
	expect(
		parse(
			[
				"\uFEFFWEBVTT English",
				"",
				"NOTE intro",
				"ignored",
				"",
				"cue-1",
				"00:01.000\t-->  00:00:02.000 line:-1,start position:20.5%,line-left size:80% align:start vertical:rl",
				"<v Speaker>One",
				"Two",
				"",
				"NOTE",
				"",
				"00:01.500 --> 00:03.000 line:100%,end align:center",
				"Three",
				"",
				"NOTE last",
			].join("\r\n"),
		),
	).toEqual({
		format: "WebVTT",
		cues: [
			{ number: 1, from: 1000, to: 2000, text: "<v Speaker>One\nTwo" },
			{ number: 2, from: 1500, to: 3000, text: "Three" },
		],
	});
});

it.each([
	"\n\t\n",
	"WEBVTT",
	"WEBVTT\n\n",
	"WEBVTT\n\nNOTE only",
	`WEBVTT --> header\n\n${vtt}\nText`,
	`WEBVTT\n${vtt}\nText`,
	`WEBVTTX\n\n${vtt}\nText`,
	`WEBVTT\n\nSTYLE\n::cue {color: red}\n\n${vtt}\nText`,
	`WEBVTT\n\nREGION\n${vtt}\nText`,
	`WEBVTT\n\nNOTE hidden\n${vtt}\nText\n\n${vtt}\nVisible`,
	"WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000\n\n" +
		vtt +
		"\nText",
	`WEBVTT X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000\n\n${vtt}\nText`,
	"WEBVTT\n\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000\n" +
		vtt +
		"\nText",
	`WEBVTT\n\n${srt}\nText`,
	`WEBVTT\n\n${vtt}\nText\n\nidentifier only`,
	`WEBVTT\n\n${vtt}\nText\n${vtt}\nNo separator`,
	`WEBVTT\n\n${vtt}\nText\n\nWEBVTT\n${vtt}\nOther segment`,
	`1\n${vtt}\nText`,
	`${srt}\nText`,
	`text\n${srt}\nText`,
	`1\n\n${srt}\nText`,
	`1\n${srt}`,
	`1\n${srt}\n  `,
	`1\n${srt}\nText\n2\n${srt}\nMissing blank`,
	`1\n${srt} X1:1 X2:2\nText`,
])("rejects malformed, incomplete or unsupported blocks (%#)", (input) => {
	expect(parse(input)).toMatchObject({ error: "syntax" });
});

it.each([
	"00:00.000 --> 00:00.000",
	"00:01.000 --> 00:00.999",
	"60:00.000 --> 61:00.000",
	"00:59.999 --> 00:60.000",
	"00:00:01.000 --> 01:60:00.000",
	"00:00.000-->00:02.000",
	"00:00.00 --> 00:02.000",
	"00:00.000 --> 00:02.0000",
	"00:00.000 --> -00:02.000",
	"00:00.000 --> 2501999792:59:00.992",
	`${vtt} line:NaN`,
	`${vtt} size:100.01%`,
	`${vtt} vertical:wrong`,
	`${vtt} position:101%`,
	`${vtt} align:start align:end`,
	`${vtt} region:unknown`,
	`${vtt} line:1,wrong`,
])("rejects invalid timing or settings %s", (timing) => {
	expect(parse(`WEBVTT\n\n${timing}\nText`)).toEqual({
		error: "syntax",
		line: 3,
	});
});

it("preserves exact integer milliseconds through the largest safe endpoint", () => {
	expect(parse("WEBVTT\n\n00:00.000 --> 2501999792:59:00.991\nText")).toEqual({
		format: "WebVTT",
		cues: [{ number: 1, from: 0, to: Number.MAX_SAFE_INTEGER, text: "Text" }],
	});
});

it("allows dialogue that mentions the name of a timing directive", () => {
	const text = "What does X-TIMESTAMP-MAP mean?";
	expect(parse(["WEBVTT", "", vtt, text].join("\n"))).toMatchObject({
		cues: [{ text }],
	});
});

it("fails the entire file on the first decreasing start, with one-based source lines", () => {
	expect(
		parse(
			"1\r\n" +
				srt +
				"\r\nText\r\n\r\n2\r\n00:00:00,999 --> 00:00:03,000\r\nEarlier",
		),
	).toEqual({ error: "syntax", line: 6 });
});

it("rejects empty, oversized, malformed UTF-8 and binary input", () => {
	expect(SUBTITLE_MAX_BYTES).toBe(2 * 1024 * 1024);
	expect(parseSubtitles(new Uint8Array())).toEqual({ error: "size" });
	expect(parseSubtitles(new Uint8Array(SUBTITLE_MAX_BYTES + 1))).toEqual({
		error: "size",
	});
	const prefix = bytes(`1\n${srt}\nText`);
	for (const invalid of [[0xc0, 0x80], [0xff], [0xc3]]) {
		expect(parseSubtitles(Uint8Array.from([...prefix, ...invalid]))).toEqual({
			error: "encoding",
		});
	}
	const exact = new Uint8Array(SUBTITLE_MAX_BYTES).fill(10);
	exact.set(prefix);
	expect(parseSubtitles(exact)).toMatchObject({ format: "SRT" });
});

it.each([
	"\0",
	"\u001b",
	"\u0085",
	"\uFEFF",
])("rejects embedded controls and extra BOMs (%#)", (character) => {
	expect(parse(["1", srt, `A${character}B`].join("\n"))).toEqual({
		error: "syntax",
		line: 3,
	});
});

it("caps cue text at 4096 Unicode code points including normalized newlines", () => {
	const prefix = `1\n${srt}\n`;
	const text = `${"𠮷".repeat(4094)}\r\nA`;
	expect(parse(prefix + text)).toMatchObject({ format: "SRT" });
	expect(parse(`${prefix + text}B`)).toEqual({ error: "limit", line: 4 });
	expect(parse(prefix + "x".repeat(4097))).toEqual({ error: "limit", line: 3 });
});

it("accepts exactly 10,000 repeated cues and rejects the next without truncation", () => {
	const cue = `${vtt}\nText\n\n`;
	const input = `WEBVTT\n\n${cue.repeat(10000)}`;
	const result = parse(input);
	if ("error" in result) throw Error(result.error);
	expect(result.cues).toHaveLength(10000);
	expect(result.cues.at(-1)?.number).toBe(10000);
	expect(parse(input + cue)).toEqual({ error: "limit", line: 30003 });
});
