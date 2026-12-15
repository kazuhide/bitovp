import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { parseHls } from "./package-hls";
import {
	MAX_PLAYLIST_BYTES,
	MAX_SEGMENTS,
	MAX_TRACKS,
	PackageFault,
} from "./package-types";

const header = "#EXTM3U\n";
const start = `${header}#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n`;
const end = "#EXT-X-ENDLIST\n";
const part = "#EXTINF:6.000000000,\npart.ts\n";
const media = (body: string) => parseHls(start + body + end);

it("accepts the current fMP4 package layout and interprets alternate renditions and quoted codec lists", () => {
	const playlist = parseHls(
		(
			header +
			[
				"#EXT-X-VERSION:7",
				"#EXT-X-INDEPENDENT-SEGMENTS",
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="en",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",NAME="Sound, English",URI="en/audio.m3u8"',
				'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Japanese",FORCED=NO,URI="ja/captions.m3u8"',
				'#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="English",INSTREAM-ID="CC1"',
				'#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,FRAME-RATE=23.976,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="en",SUBTITLES="sub",CLOSED-CAPTIONS="cc"',
				"v0.m3u8",
				'#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
				"audio-only.m3u8",
			].join("\n")
		).replaceAll("\n", "\r\n"),
	);
	expect(playlist).toEqual({
		kind: "master",
		children: [
			{ uri: "en/audio.m3u8", kind: "audio" },
			{ uri: "ja/captions.m3u8", kind: "text" },
			{ uri: "v0.m3u8", kind: "video" },
			{ uri: "audio-only.m3u8", kind: "audio" },
		],
	});
	expect(
		media(
			'#EXT-X-MAP:URI="v0-init.mp4"\n#EXTINF:6.125000000,\nv0-0.m4s\n#EXTINF:0.666666667,\nv0-1.m4s\n',
		),
	).toEqual({
		kind: "media",
		encrypted: false,
		segments: [
			{
				startUs: 0,
				durationUs: 6125000,
				init: { uri: "v0-init.mp4" },
				media: { uri: "v0-0.m4s" },
			},
			{
				startUs: 6125000,
				durationUs: 666667,
				init: { uri: "v0-init.mp4" },
				media: { uri: "v0-1.m4s" },
			},
		],
	});
});

const renditions =
	'#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="camera",NAME="Main"\n' +
	'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="Audio"\n' +
	'#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC",INSTREAM-ID="CC1"\n';
const variant = (attributes: string) =>
	parseHls(
		`${header}${renditions}#EXT-X-STREAM-INF:BANDWIDTH=900000,${attributes}\nmain.m3u8\n`,
	);

it.each([
	"FRAME-RATE=29.970",
	"RESOLUTION=1280x720",
	'VIDEO="camera"',
	"VIDEO-RANGE=PQ",
	'CLOSED-CAPTIONS="cc"',
])("rejects audio-only CODECS alongside %s, even with valid rendition groups", (attribute) => {
	expect(() => variant(`CODECS="mp4a.40.2",${attribute}`)).toThrow(
		new PackageFault("invalid"),
	);
	expect(variant(attribute)).toMatchObject({ children: [{ kind: "video" }] });
});

it("requires an audio codec when a video codec list refers to an audio group", () => {
	expect(() => variant('AUDIO="sound",CODECS="avc1.64001f"')).toThrow(
		"invalid",
	);
	expect(
		variant('AUDIO="sound",CODECS="mp4a.40.2",CLOSED-CAPTIONS=NONE'),
	).toMatchObject({
		children: [{ kind: "audio" }],
	});
	expect(variant('AUDIO="sound",CODECS="avc1.64001f,mp4a.40.2"')).toMatchObject(
		{
			children: [{ kind: "video" }],
		},
	);
});

it("never guesses video from unsupported or text-only codecs", () => {
	for (const codecs of [
		"wvtt",
		"stpp.ttml.im1t",
		"unknown",
		"mp4a.40.2,unknown",
	])
		expect(() => variant(`CODECS="${codecs}"`)).toThrow("unsupported");
	expect(() => variant('CODECS="mp4a.40.2,",FRAME-RATE=24')).toThrow("invalid");
	expect(variant('CODECS="hvc1.1.6.L93.B0,ec-3",VIDEO-RANGE=PQ')).toMatchObject(
		{
			children: [{ kind: "video" }],
		},
	);
});

it("PBT rejects contradictory video declarations regardless of attribute or codec order", () => {
	fc.assert(
		fc.property(
			fc.shuffledSubarray(
				["mp4a.40.2", "ec-3", "ac-3", "Opus", "fLaC", "ac-4"],
				{ minLength: 1 },
			),
			fc.shuffledSubarray(
				[
					"FRAME-RATE=24",
					"RESOLUTION=640x360",
					'VIDEO="camera"',
					"VIDEO-RANGE=SDR",
				],
				{ minLength: 1 },
			),
			fc.boolean(),
			fc.boolean(),
			(audio, hints, codecsFirst, subtitle) => {
				const list = subtitle ? [...audio, "wvtt"] : audio;
				const fields = (codecs: string[]) => {
					const value = `CODECS="${codecs.join(", ")}"`;
					return (codecsFirst ? [value, ...hints] : [...hints, value]).join(
						",",
					);
				};
				expect(() => variant(fields(list))).toThrow("invalid");
				expect(variant(fields([...list, "avc1.4d401f"]))).toMatchObject({
					children: [{ kind: "video" }],
				});
				expect(variant(`CODECS="${list.join(",")}"`)).toMatchObject({
					children: [{ kind: "audio" }],
				});
			},
		),
		{ numRuns: 140, seed: 2871 },
	);
});

it("retains init and explicit/implicit ranges, discontinuities and anchored wall clocks with sub-millisecond precision", () => {
	const playlist = media(
		[
			"#EXT-X-MEDIA-SEQUENCE:10",
			"#EXT-X-DISCONTINUITY-SEQUENCE:2",
			'#EXT-X-MAP:URI="movie.mp4",BYTERANGE="200@0"',
			"#EXT-X-PROGRAM-DATE-TIME:2026-12-15T00:00:00Z",
			"#EXTINF:3.333333333,First",
			"#EXT-X-BYTERANGE:40@200",
			"movie.mp4",
			"#EXT-X-PROGRAM-DATE-TIME:2026-12-15T00:00:03.333Z",
			"#EXTINF:3.333333333,Second",
			"#EXT-X-BYTERANGE:200",
			"movie.mp4",
			"#EXT-X-DISCONTINUITY",
			'#EXT-X-MAP:URI="next.mp4",BYTERANGE="300@0"',
			"#EXT-X-PROGRAM-DATE-TIME:2026-12-15T01:00:00Z",
			"#EXTINF:3.333333333,Third",
			"#EXT-X-BYTERANGE:500@300",
			"next.mp4",
			"",
		].join("\n"),
	);
	expect(playlist).toEqual({
		kind: "media",
		encrypted: false,
		segments: [
			{
				startUs: 0,
				durationUs: 3333333,
				media: { uri: "movie.mp4", range: { start: 200, end: 240 } },
				init: { uri: "movie.mp4", range: { start: 0, end: 200 } },
			},
			{
				startUs: 3333333,
				durationUs: 3333334,
				media: { uri: "movie.mp4", range: { start: 240, end: 440 } },
				init: { uri: "movie.mp4", range: { start: 0, end: 200 } },
			},
			{
				startUs: 6666667,
				durationUs: 3333333,
				discontinuity: true,
				media: { uri: "next.mp4", range: { start: 300, end: 800 } },
				init: { uri: "next.mp4", range: { start: 0, end: 300 } },
			},
		],
	});
});

it("flags encryption even if later segments clear it, and never fetches or retains key URIs", () => {
	const request = vi.spyOn(globalThis, "fetch");
	try {
		const parsed = media(
			`#EXT-X-KEY:METHOD=AES-128,URI="https://invalid.example/key?secret",IV=0x01\n${part}#EXT-X-KEY:METHOD=NONE\n${part}`,
		);
		expect(parsed).toMatchObject({ encrypted: true });
		expect(JSON.stringify(parsed)).not.toContain("secret");
		expect(media(`#EXT-X-KEY:METHOD=NONE\n${part}`)).toMatchObject({
			encrypted: false,
		});
		expect(() =>
			parseHls(
				`${header}#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://example"\n`,
			),
		).toThrow("encrypted");
		expect(request).not.toHaveBeenCalled();
	} finally {
		request.mockRestore();
	}
});

it("deduplicates repeated rendition paths but rejects contradictory kinds and malformed time declarations", () => {
	const variant = "#EXT-X-STREAM-INF:BANDWIDTH=1\nshared.m3u8\n";
	const playlist = parseHls(header + variant + variant);
	expect(
		parseHls(
			header + variant.replace("BANDWIDTH=1", "BANDWIDTH=1,FRAME-RATE=29.970"),
		),
	).toEqual({
		kind: "master",
		children: [{ uri: "shared.m3u8", kind: "video" }],
	});
	expect(playlist).toEqual({
		kind: "master",
		children: [{ uri: "shared.m3u8", kind: "unspecified" }],
	});
	const declared = variant.replace(
		"BANDWIDTH=1",
		"BANDWIDTH=2,RESOLUTION=640x360",
	);
	for (const pair of [variant + declared, declared + variant]) {
		expect(parseHls(header + pair)).toEqual({
			kind: "master",
			children: [{ uri: "shared.m3u8", kind: "video" }],
		});
	}
	const audio =
		'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="s",NAME="en",URI="shared.m3u8"\n';
	expect(parseHls(header + audio + variant)).toEqual({
		kind: "master",
		children: [{ uri: "shared.m3u8", kind: "audio" }],
	});
	expect(() => parseHls(header + audio + declared)).toThrow("invalid");
	expect(() =>
		parseHls(
			`${header}#EXT-X-STREAM-INF:BANDWIDTH=1,CLOSED-CAPTIONS=NONE\nv0.m3u8\n${variant}`,
		),
	).toThrow("invalid");
	expect(() =>
		parseHls(
			`${header}#EXT-X-STREAM-INF:BANDWIDTH=1\n#EXT-X-START:TIME-OFFSET=0\nv0.m3u8\n`,
		),
	).toThrow("invalid");
	expect(() =>
		media(`#EXT-X-PROGRAM-DATE-TIME:2026-02-30T00:00:00Z\n${part}`),
	).toThrow("invalid");
	expect(() =>
		parseHls(start.replace("VERSION:7", "VERSION:2") + part + end),
	).toThrow("invalid");
	expect(() =>
		parseHls(
			`${start.replace("VERSION:7", "VERSION:5")}#EXT-X-MAP:URI="init.mp4"\n${part}${end}`,
		),
	).toThrow("invalid");
});
it.each([
	["invalid", "not hls"],
	["invalid", `\ufeff${start}${part}${end}`],
	["invalid", `${header}#EXTM3U\n`],
	["invalid", `${start}#EXT-X-TARGETDURATION:5\n${part}${end}`],
	["live", start + part],
	["live", start.replace("VOD", "EVENT") + part + end],
	["live", `${start}#EXT-X-PART:DURATION=1,URI="p"\n${part}${end}`],
	["duration", `${start}#EXTINF:6.5,\nx\n${end}`],
	["duration", `${start}#EXTINF:0,\nx\n${end}`],
	["invalid", `${start}#EXTINF:1e3,\nx\n${end}`],
	["invalid", `${start}#EXTINF:1\nx\n${end}`],
	["invalid", `${start}#EXTINF:1,\n${end}`],
	["invalid", `${start}#EXTINF:1,\n${part}${end}`],
	["invalid", `${start}x.ts\n${end}`],
	["invalid", start + end],
	["invalid", start + part + end + part],
	["invalid", start + part + end + end],
	["invalid", `${start + part}#EXT-X-DISCONTINUITY\n${end}`],
	["invalid", `${start + part}#EXT-X-MEDIA-SEQUENCE:1\n${end}`],
	["invalid", `${start}#EXT-X-BYTERANGE:3\n${part}${end}`],
	[
		"invalid",
		`${start}#EXT-X-BYTERANGE:3@20\n${part}#EXT-X-BYTERANGE:4\n#EXTINF:1,\nother.ts\n${end}`,
	],
	["invalid", `${start}#EXT-X-BYTERANGE:0@1\n${part}${end}`],
	["limit", `${start}#EXT-X-BYTERANGE:1@9007199254740991\n${part}${end}`],
	["invalid", `${start}#EXT-X-MAP:URI="a",URI="b"\n${part}${end}`],
	["invalid", `${start}#EXT-X-MAP:URI="a"\n#EXT-X-MAP:URI="b"\n${part}${end}`],
	["invalid", `${start}#EXT-X-KEY:METHOD=NONE,URI="a"\n${part}${end}`],
	["invalid", `${start}#EXT-X-KEY:METHOD=AES-128\n${part}${end}`],
	["timeline", `${start}#EXT-X-GAP\n${part}${end}`],
	[
		"timeline",
		`${start}#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n${part}#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:10Z\n${part}${end}`,
	],
	["unsupported", `${start}#EXT-X-UNKNOWN:1\n${part}${end}`],
	["invalid", `${start}#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n${part}${end}`],
	["invalid", `${header}#EXT-X-STREAM-INF:BANDWIDTH=1\n`],
	["invalid", `${header}#EXT-X-STREAM-INF:BANDWIDTH=1,BANDWIDTH=2\nv.m3u8\n`],
	[
		"invalid",
		`${header}#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="unknown"\nv.m3u8\n`,
	],
	["invalid", `${header}#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1,\nv.m3u8\n`],
	[
		"invalid",
		`${header}#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="j"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n`,
	],
] as const)("rejects malformed or uninspectable playlists (%#)", (reason, value) => {
	expect(() => parseHls(value)).toThrow(new PackageFault(reason));
});

it("bounds duration, tracks, UTF-8 bytes and segment count before materializing partial results", () => {
	expect(media(part.repeat(MAX_SEGMENTS))).toMatchObject({ kind: "media" });
	expect(() => media(part.repeat(MAX_SEGMENTS + 1))).toThrow("limit");
	expect(() =>
		parseHls(
			header + "#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n".repeat(MAX_TRACKS + 1),
		),
	).toThrow("limit");
	expect(() =>
		parseHls(`${header}#${"字".repeat(Math.ceil(MAX_PLAYLIST_BYTES / 3))}`),
	).toThrow("limit");
	expect(() => media("#EXTINF:172801,\nx\n")).toThrow("limit");
});

it("PBT exactly rounds TARGETDURATION with no double rounding of nanosecond EXTINF", () => {
	fc.assert(
		fc.property(fc.integer({ min: 499_998_900, max: 500_001_100 }), (ns) => {
			const text = `#EXTINF:6.${ns},\nx\n`;
			if (ns >= 500_000_000) expect(() => media(text)).toThrow("duration");
			else expect(media(text)).toMatchObject({ kind: "media" });
		}),
	);
});

it("PBT conserves cumulative time and byte boundaries for arbitrarily partitioned resources", () => {
	fc.assert(
		fc.property(
			fc.array(
				fc.record({
					ns: fc.integer({ min: 1000, max: 5_999_999_999 }),
					length: fc.integer({ min: 1, max: 65536 }),
				}),
				{ minLength: 1, maxLength: 100 },
			),
			(rows) => {
				const text = rows
					.map(
						({ ns, length }, index) =>
							`#EXTINF:${Math.floor(ns / 1e9)}.${String(ns % 1e9).padStart(9, "0")},\n#EXT-X-BYTERANGE:${length}${index ? "" : "@0"}\nfile.ts\n`,
					)
					.join("");
				const parsed = media(text);
				if (parsed.kind !== "media") throw Error();
				let sum = 0,
					position = 0;
				expect(parsed.segments).toHaveLength(rows.length);
				rows.forEach(({ ns, length }, index) => {
					const segment = parsed.segments[index];
					expect(segment?.startUs).toBe(Math.round(sum / 1000));
					sum += ns;
					expect((segment?.startUs ?? 0) + (segment?.durationUs ?? 0)).toBe(
						Math.round(sum / 1000),
					);
					expect(segment?.media.range).toEqual({
						start: position,
						end: position + length,
					});
					position += length;
				});
			},
		),
	);
});
