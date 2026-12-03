import { M3U8Parser, type PlaylistLevelType } from "hls.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMomentPlaybackRange } from "./playback";
import { measureRecording, recordingStateForMoment } from "./recording-state";
import {
	parseAisaRecordingMediaPlaylist,
	readAisaRecordingTimeline,
} from "./recording-timeline";

const account = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
const analysis = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
const encoding = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const organization = "00000000-0000-4000-8000-000000000001";
const source = `/api/live/analyses/${analysis}/recording?bitmovinAccountId=${account}&encodingId=${encoding}&expectedOrganizationId=${organization}`;
const media = (token = "synthetic-token") =>
	`/api/live/analyses/${analysis}/recording/media?bitmovinAccountId=${account}&encodingId=${encoding}&expectedOrganizationId=${organization}&token=${token}`;
const origin = Date.parse("2026-11-08T00:00:00Z");
const playlist = (body: string) => `#EXTM3U\n${body}\n`;
const segment = "#EXTINF:5.000000,\nsegment.m4s\n";
const inferredPdt = (implicitRun: string, nextPdtMs: number, separator = "") =>
	playlist(
		`#EXT-X-TARGETDURATION:6\n#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${implicitRun}${separator}#EXT-X-PROGRAM-DATE-TIME:${new Date(origin + nextPdtMs).toISOString()}\n${segment}#EXT-X-ENDLIST`,
	);
const durationSegment = (duration: number) =>
	`#EXTINF:${duration},\ninferred.m4s\n`;
const parsePlaybackPlaylist = (text: string) =>
	M3U8Parser.parseLevelPlaylist(
		text,
		"https://fixture.invalid/playlist.m3u8",
		0,
		"main" as PlaylistLevelType,
		0,
		null,
	).fragments;
const valid = playlist(
	`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-ENDLIST`,
);
const master = (uri: string) =>
	playlist(`#EXT-X-STREAM-INF:BANDWIDTH=1000000\n${uri}`);
const response = (text: string) =>
	new Response(text, {
		headers: { "content-type": "application/vnd.apple.mpegurl" },
	});
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("recording media timeline parsing", () => {
	it("retains PDT, fractional EXTINF, end state and media-relative starts without retaining URIs", () => {
		const result = parseAisaRecordingMediaPlaylist(
			playlist(
				"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T09:00:00+09:00\n" +
					"#EXTINF:4.500000,\nhttps://upstream.invalid/private?token=do-not-retain\n" +
					"#EXTINF:5.25,\nother.m4s\n#EXT-X-ENDLIST",
			),
		);
		expect(result).toEqual({
			endList: true,
			fragments: [
				{
					start: 0,
					duration: 4.5,
					programDateTime: origin,
					rawProgramDateTime: "2026-11-08T09:00:00+09:00",
					tagList: [["INF", "4.500000"]],
					gap: false,
				},
				{
					start: 4.5,
					duration: 5.25,
					programDateTime: origin + 4500,
					rawProgramDateTime: null,
					tagList: [["INF", "5.25"]],
					gap: false,
				},
			],
		});
		expect(JSON.stringify(result)).not.toMatch(/upstream|private|token|m4s/);
	});

	it("keeps live windows distinct from ENDLIST and preserves gaps for whole-interval availability", () => {
		const result = parseAisaRecordingMediaPlaylist(
			playlist(
				`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:10Z\n${segment}#EXT-X-GAP\n${segment}${segment}`,
			),
		);
		expect(result.endList).toBe(false);
		expect(result.fragments.map((item) => item.gap)).toEqual([
			false,
			true,
			false,
		]);
		expect(
			resolveMomentPlaybackRange(
				{ startInSeconds: 12, endInSeconds: 22, anchorInSeconds: 14 },
				origin,
				result.fragments,
			),
		).toBeNull();
		expect(
			resolveMomentPlaybackRange(
				{ startInSeconds: 21, endInSeconds: 24, anchorInSeconds: 22 },
				origin,
				result.fragments,
			),
		).toEqual({ start: 11, end: 14, anchor: 12 });
	});

	it("requires a new explicit PDT after discontinuity instead of inventing wall-clock continuity", () => {
		expect(() =>
			parseAisaRecordingMediaPlaylist(
				playlist(
					`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-DISCONTINUITY\n${segment}`,
				),
			),
		).toThrow();
		const result = parseAisaRecordingMediaPlaylist(
			playlist(
				`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:01:00Z\n${segment}`,
			),
		);
		expect(result.fragments[1]).toMatchObject({
			start: 5,
			programDateTime: origin + 60_000,
		});
	});

	it.each([
		"2026-11-07T23:59:59Z",
		"2026-11-08T00:00:03Z",
	])("rejects backward or overlapping explicit PDT without discontinuity: %s", (pdt) => {
		expect(() =>
			parseAisaRecordingMediaPlaylist(
				playlist(
					`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-PROGRAM-DATE-TIME:${pdt}\n${segment}#EXT-X-ENDLIST`,
				),
			),
		).toThrow("Recording timeline unavailable");
	});

	it("preserves monotonic explicit PDT and fractional durations at millisecond clock precision", () => {
		const fractionalSegment = "#EXTINF:4.5005,\nsegment.m4s\n";
		const result = parseAisaRecordingMediaPlaylist(
			playlist(
				`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${fractionalSegment}#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:04.500Z\n${fractionalSegment}#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:09.001Z\n${fractionalSegment}#EXT-X-ENDLIST`,
			),
		);
		expect(result.fragments).toMatchObject([
			{ start: 0, duration: 4.5005, programDateTime: origin },
			{ start: 4.5005, duration: 4.5005, programDateTime: origin + 4500 },
			{ start: 9.001, duration: 4.5005, programDateTime: origin + 9001 },
		]);
		const range = resolveMomentPlaybackRange(
			{ startInSeconds: 2, endInSeconds: 7, anchorInSeconds: 4 },
			origin,
			result.fragments,
		);
		expect(range).toMatchObject({ start: 2, anchor: 4 });
		expect(range?.end).toBeCloseTo(7.0005, 6);
	});

	it.each([
		{
			label: "1 ms overlap at the origin",
			firstPdt: 0,
			duration: 3.333,
			nextPdt: 3332,
			start: 3,
			playable: true,
		},
		{
			label: "1 ms overlap after the origin",
			firstPdt: 3009,
			duration: 5,
			nextPdt: 8008,
			start: 8,
			playable: true,
		},
		{
			label: "1 ms gap after the origin",
			firstPdt: 3001,
			duration: 5,
			nextPdt: 8002,
			start: 8,
			playable: true,
		},
		{
			label: "2 ms gap after the origin",
			firstPdt: 3001,
			duration: 5,
			nextPdt: 8003,
			start: 8,
			playable: false,
		},
	])("keeps coverage and playback aligned across a $label", ({
		firstPdt,
		duration,
		nextPdt,
		start,
		playable,
	}) => {
		const timeline = parseAisaRecordingMediaPlaylist(
			playlist(
				`#EXT-X-PROGRAM-DATE-TIME:${new Date(origin + firstPdt).toISOString()}\n#EXTINF:${duration},\nfirst.m4s\n#EXT-X-PROGRAM-DATE-TIME:${new Date(origin + nextPdt).toISOString()}\n${segment}#EXT-X-ENDLIST`,
			),
		);
		const selection = {
			startInSeconds: start,
			endInSeconds: start + 1,
			anchorInSeconds: start + 0.5,
		};
		const coverage = measureRecording(timeline, origin);
		expect(
			resolveMomentPlaybackRange(selection, origin, timeline.fragments) !==
				null,
		).toBe(playable);
		expect(recordingStateForMoment(selection, coverage)).toBe(
			playable ? "ready" : "gap",
		);
		expect(coverage?.windows).toHaveLength(playable ? 1 : 2);
	});

	it.each([
		"",
		"#EXT-X-DISCONTINUITY\n",
	])("rejects a 2 ms PDT overlap with boundary tag %j", (separator) => {
		expect(() =>
			parseAisaRecordingMediaPlaylist(
				playlist(
					`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:3.333,\nfirst.m4s\n${separator}#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:03.331Z\n${segment}#EXT-X-ENDLIST`,
				),
			),
		).toThrow("Recording timeline unavailable");
	});

	it.each([
		[3.3334, 3.3336, 6668, 6.5],
		[3.3333, 3.3337, 6666, 6.5],
		[4.5004, 5.4996, 10001, 9.5],
		[4.5006, 5.4994, 9999, 9.5],
	])("keeps a 1 ms seam playable after inferred durations %s and %s at PDT %s", (first, second, nextPdt, start) => {
		const text = inferredPdt(
			durationSegment(first) + durationSegment(second),
			nextPdt,
		);
		const timeline = parseAisaRecordingMediaPlaylist(text);
		const playbackFragments = parsePlaybackPlaylist(text);
		expect(playbackFragments[1]?.rawProgramDateTime).toBeNull();
		expect(playbackFragments[2]?.programDateTime).toBe(origin + nextPdt);
		const moment = {
			startInSeconds: start,
			endInSeconds: start + 1,
			anchorInSeconds: start + 0.25,
		};
		expect(
			recordingStateForMoment(moment, measureRecording(timeline, origin)),
		).toBe("ready");
		expect(
			resolveMomentPlaybackRange(moment, origin, timeline.fragments),
		).not.toBeNull();
		expect(
			resolveMomentPlaybackRange(moment, origin, playbackFragments),
		).not.toBeNull();
	});

	it.each([
		[5.0006, 60_007_201, "ready"],
		[5.0006, 60_007_202, "gap"],
		[5.0004, 60_004_799, "ready"],
	] as const)("preserves the exact seam after 12,000 durations of %s s ending at PDT +%s ms", (duration, nextPdt, state) => {
		const text = inferredPdt(durationSegment(duration).repeat(12_000), nextPdt);
		const timeline = parseAisaRecordingMediaPlaylist(text);
		const playbackFragments = parsePlaybackPlaylist(text);
		const seam = nextPdt / 1000;
		const moment = {
			startInSeconds: seam - 0.5,
			endInSeconds: seam + 0.5,
			anchorInSeconds: seam + 0.25,
		};
		const coverage = measureRecording(timeline, origin);
		expect(recordingStateForMoment(moment, coverage)).toBe(state);
		expect(coverage?.windows).toHaveLength(state === "ready" ? 1 : 2);
		for (const fragments of [timeline.fragments, playbackFragments])
			expect(
				resolveMomentPlaybackRange(moment, origin, fragments) !== null,
			).toBe(state === "ready");
	});

	it.each([
		"",
		"#EXT-X-DISCONTINUITY\n",
	])("rejects a 2 ms overlap after a long inferred run with boundary tag %j", (separator) => {
		const text = inferredPdt(
			durationSegment(5.0004).repeat(12_000),
			60_004_798,
			separator,
		);
		expect(() => parseAisaRecordingMediaPlaylist(text)).toThrow(
			"Recording timeline unavailable",
		);
	});

	it("restarts inference from each explicit PDT across a discontinuity", () => {
		const text = inferredPdt(
			durationSegment(4.5004) +
				durationSegment(5.4996) +
				"#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:15Z\n" +
				durationSegment(3.3334) +
				durationSegment(3.3336),
			21_668,
		);
		const timeline = parseAisaRecordingMediaPlaylist(text);
		const coverage = measureRecording(timeline, origin);
		const moment = {
			startInSeconds: 21.5,
			endInSeconds: 22.5,
			anchorInSeconds: 22,
		};
		expect(coverage?.windows).toEqual([
			{ start: 0, end: 10 },
			{ start: 15, end: 26.668 },
		]);
		expect(recordingStateForMoment(moment, coverage)).toBe("ready");
		expect(
			resolveMomentPlaybackRange(moment, origin, parsePlaybackPlaylist(text)),
		).not.toBeNull();
	});

	it.each([
		[15_011, "ready"],
		[15_013, "ready"],
		[15_014, "gap"],
	] as const)("preserves the seam at PDT +%s ms when the analysis origin is near it", (pdt, state) => {
		const text = inferredPdt(durationSegment(5.004).repeat(3), pdt);
		const timeline = parseAisaRecordingMediaPlaylist(text);
		const analysisOrigin = origin + 14_012;
		const moment = {
			startInSeconds: 0.5,
			endInSeconds: 1.5,
			anchorInSeconds: 0.75,
		};
		expect(
			recordingStateForMoment(
				moment,
				measureRecording(timeline, analysisOrigin),
			),
		).toBe(state);
		for (const fragments of [timeline.fragments, parsePlaybackPlaylist(text)])
			expect(
				resolveMomentPlaybackRange(moment, analysisOrigin, fragments) !== null,
			).toBe(state === "ready");
	});

	it("rejects a 2 ms overlap in the HLS level before resolving any playback range", () => {
		const text = inferredPdt(
			durationSegment(5.0004).repeat(12_000),
			60_004_798,
		);
		const fragments = parsePlaybackPlaylist(text);
		for (const [start, end] of [
			[60_004.5, 60_005.5],
			[0.25, 0.75],
		] as const)
			expect(
				resolveMomentPlaybackRange(
					{
						startInSeconds: start,
						endInSeconds: end,
						anchorInSeconds: (start + end) / 2,
					},
					origin,
					fragments,
				),
			).toBeNull();
	});

	it("does not play a rendition whose first PDT was backfilled by hls.js", () => {
		const text = playlist(
			"#EXT-X-TARGETDURATION:6\n" +
				durationSegment(5.0006).repeat(12_000) +
				"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T16:40:07.200Z\n" +
				segment +
				"#EXT-X-ENDLIST",
		);
		expect(() => parseAisaRecordingMediaPlaylist(text)).toThrow(
			"Recording timeline unavailable",
		);
		const fragments = parsePlaybackPlaylist(text);
		expect(fragments[0]?.rawProgramDateTime).toBeNull();
		expect(
			resolveMomentPlaybackRange(
				{
					startInSeconds: 0.25,
					endInSeconds: 0.75,
					anchorInSeconds: 0.5,
				},
				origin,
				fragments,
			),
		).toBeNull();
	});

	it.each([
		"not HLS",
		playlist(""),
		playlist(segment),
		playlist(
			`segment.m4s\n#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}`,
		),
		playlist(`#EXT-X-PROGRAM-DATE-TIME:not-a-date\n${segment}`),
		playlist(`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00\n${segment}`),
		playlist(`#EXT-X-PROGRAM-DATE-TIME:2026-02-30T00:00:00Z\n${segment}`),
		playlist(`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T24:00:00Z\n${segment}`),
		playlist(
			`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:01Z\n${segment}`,
		),
		playlist(
			`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-GAP`,
		),
		playlist(
			"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:0,\na.m4s",
		),
		playlist(
			"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:-5,\na.m4s",
		),
		playlist(
			"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:NaN,\na.m4s",
		),
		playlist(
			"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:5,\n#EXTINF:5,\na.m4s",
		),
		playlist("#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n#EXTINF:5,"),
		valid + segment,
		`${valid}#EXT-X-ENDLIST\n`,
		`${valid}#EXT-X-ENDLIST:invalid\n`,
		playlist(
			`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-GAP:invalid\n${segment}`,
		),
		playlist(
			`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-DISCONTINUITY:invalid\n${segment}`,
		),
		playlist(
			`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}#EXT-X-PROGRAM-DATE-TIME\n${segment}`,
		),
		master(media()),
	])("rejects malformed or unanchored media data %#", (text) => {
		expect(() => parseAisaRecordingMediaPlaylist(text)).toThrow();
	});

	it("retains the first segment of a 90-minute recording across the former fragment limit", () => {
		const duration = 5401;
		const contents = parseAisaRecordingMediaPlaylist(
			playlist(
				"#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n" +
					"#EXTINF:1.000000,\nsegment.m4s\n".repeat(duration) +
					"#EXT-X-ENDLIST",
			),
		);
		expect(contents.endList).toBe(true);
		expect(contents.fragments).toHaveLength(duration);
		expect(
			resolveMomentPlaybackRange(
				{ startInSeconds: 3, endInSeconds: 5, anchorInSeconds: 4 },
				origin,
				contents.fragments,
			),
		).toEqual({ start: 3, end: 5, anchor: 4 });
	});

	it("bounds fragment count and actual UTF-8 bytes", () => {
		const prefix = "#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n";
		expect(
			parseAisaRecordingMediaPlaylist(playlist(prefix + segment.repeat(16_384)))
				.fragments,
		).toHaveLength(16_384);
		expect(() =>
			parseAisaRecordingMediaPlaylist(
				playlist(prefix + segment.repeat(16_385)),
			),
		).toThrow();
		expect(() =>
			parseAisaRecordingMediaPlaylist(
				playlist(`#${"界".repeat(Math.floor((32 * 1024 * 1024) / 3) + 1)}`),
			),
		).toThrow();
	});
});

describe("scoped, read-only recording reads", () => {
	it("preserves confirmed retention expiry without leaking upstream error text", async () => {
		fetchMock.mockResolvedValue(
			Response.json(
				{ code: "RECORDING_EXPIRED", error: "test signed URL" },
				{ status: 404 },
			),
		);
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toMatchObject({
			code: "RECORDING_EXPIRED",
			message: "Recording timeline unavailable",
		});
	});

	it.each([
		["without discontinuity", ""],
		["across discontinuity", "#EXT-X-DISCONTINUITY\n"],
	])("keeps a [2,7] moment unknown for overlapping PDT %s", async (_label, discontinuity) => {
		fetchMock.mockResolvedValue(
			response(
				playlist(
					`#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:00Z\n${segment}${discontinuity}#EXT-X-PROGRAM-DATE-TIME:2026-11-08T00:00:03Z\n${segment}#EXT-X-ENDLIST`,
				),
			),
		);
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal).then(
				(timeline) =>
					resolveMomentPlaybackRange(
						{ startInSeconds: 2, endInSeconds: 7, anchorInSeconds: 4 },
						origin,
						timeline.fragments,
					),
			),
		).rejects.toThrow("Recording timeline unavailable");
	});

	it("uses GET with cancellation, same-origin credentials, no cache and no redirects", async () => {
		fetchMock.mockResolvedValue(response(valid));
		const result = await readAisaRecordingTimeline(
			source,
			new AbortController().signal,
		);
		expect(result.endList).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			source,
			expect.objectContaining({
				method: "GET",
				credentials: "same-origin",
				redirect: "error",
				cache: "no-store",
				signal: expect.any(AbortSignal),
			}),
		);
	});

	it("follows only the first same-scope master variant and never reads segment URIs", async () => {
		fetchMock
			.mockResolvedValueOnce(
				response(
					`${master(media())}#EXT-X-STREAM-INF:BANDWIDTH=2\nhttps://external.invalid/not-selected.m3u8\n`,
				),
			)
			.mockResolvedValueOnce(response(valid));
		await readAisaRecordingTimeline(source, new AbortController().signal);
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([source, media()]);
	});

	it("accepts an absolute same-origin app variant but still fetches its relative scoped URL", async () => {
		fetchMock
			.mockResolvedValueOnce(response(master(location.origin + media())))
			.mockResolvedValueOnce(response(valid));
		await readAisaRecordingTimeline(source, new AbortController().signal);
		expect(fetchMock.mock.calls[1]?.[0]).toBe(media());
	});

	it("accepts a media playlist after exactly three same-scope master hops", async () => {
		fetchMock
			.mockResolvedValueOnce(response(master(media("hop-1"))))
			.mockResolvedValueOnce(response(master(media("hop-2"))))
			.mockResolvedValueOnce(response(master(media("hop-3"))))
			.mockResolvedValueOnce(response(valid));
		expect(
			await readAisaRecordingTimeline(source, new AbortController().signal),
		).toMatchObject({ endList: true });
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			source,
			media("hop-1"),
			media("hop-2"),
			media("hop-3"),
		]);
	});

	it.each([
		"https://external.invalid/master.m3u8",
		"//external.invalid/master.m3u8",
		() => location.origin + source,
		source.replace("/recording?", "/other?"),
		source.replace(`&expectedOrganizationId=${organization}`, ""),
		`${source}&encodingId=${encoding}`,
		`${source}&url=https://external.invalid`,
		source.replace(account, "invalid"),
		`${source}#fragment`,
		media(),
	])("rejects an off-contract source before fetching %#", async (value) => {
		await expect(
			readAisaRecordingTimeline(
				typeof value === "function" ? value() : value,
				new AbortController().signal,
			),
		).rejects.toThrow();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		"https://external.invalid/master.m3u8",
		"//external.invalid/master.m3u8",
		media().replace(analysis, encoding),
		media().replace(account, encoding),
		media().replace(`encodingId=${encoding}`, `encodingId=${account}`),
		media().replace(organization, encoding),
		`${media()}&expectedOrganizationId=${organization}`,
		media().replace("&token=synthetic-token", ""),
		media(""),
		media("invalid%2Ftoken"),
		media("x".repeat(12001)),
		`${media()}&extra=1`,
		`${media()}#fragment`,
		source,
	])("does not fetch an off-scope or malformed variant %#", async (uri) => {
		fetchMock.mockResolvedValue(response(master(uri)));
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("caps master traversal at root plus three hops and rejects cycles", async () => {
		let counter = 0;
		fetchMock.mockImplementation(async () =>
			response(master(media(`hop-${++counter}`))),
		);
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(4);
		fetchMock.mockReset().mockResolvedValue(response(master(media("cycle"))));
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("rejects HTTP, redirected, malformed, and invalid UTF-8 responses", async () => {
		for (const value of [
			new Response("private", { status: 403 }),
			Object.defineProperty(response(valid), "redirected", { value: true }),
			response("not a playlist"),
			new Response(new Uint8Array([255])),
		]) {
			fetchMock.mockResolvedValueOnce(value);
			await expect(
				readAisaRecordingTimeline(source, new AbortController().signal),
			).rejects.toThrow();
		}
	});

	it.each([
		`${master(media())}#EXT-X-STREAM-INF:BANDWIDTH=2\n`,
		master(media()) + segment,
		playlist(
			`#EXT-X-STREAM-INF:BANDWIDTH=1\n#EXT-X-STREAM-INF:BANDWIDTH=2\n${media()}`,
		),
	])("rejects malformed or mixed master playlists before following %#", async (text) => {
		fetchMock.mockResolvedValue(response(text));
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("cancels an overflowing body without reading more or waiting for cancellation", async () => {
		let reads = 0;
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const chunks = [
			new Uint8Array(32 * 1024 * 1024),
			new Uint8Array(1),
			new Uint8Array(1),
		];
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const chunk = chunks[reads++];
					if (chunk) controller.enqueue(chunk);
					else controller.close();
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		fetchMock.mockResolvedValue(new Response(body));
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow();
		expect(reads).toBe(2);
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it("does not fetch when already aborted and cancels a pending body on later abort", async () => {
		const before = new AbortController();
		before.abort();
		await expect(
			readAisaRecordingTimeline(source, before.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(fetchMock).not.toHaveBeenCalled();
		const cancel = vi.fn();
		const pendingRead = vi.fn(() => new Promise<void>(() => {}));
		fetchMock.mockResolvedValue(
			new Response(
				new ReadableStream({ pull: pendingRead, cancel }, { highWaterMark: 0 }),
			),
		);
		const controller = new AbortController();
		const check = expect(
			readAisaRecordingTimeline(source, controller.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		await vi.waitFor(() => expect(pendingRead).toHaveBeenCalledOnce());
		controller.abort();
		await check;
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("shares one 20-second deadline across master hops", async () => {
		vi.useFakeTimers();
		fetchMock
			.mockImplementationOnce(
				() =>
					new Promise((resolve) =>
						setTimeout(() => resolve(response(master(media()))), 19000),
					),
			)
			.mockImplementationOnce(
				(_url, init) =>
					new Promise((_resolve, reject) =>
						init?.signal?.addEventListener(
							"abort",
							() => reject(init.signal?.reason),
							{ once: true },
						),
					),
			);
		const check = expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toMatchObject({ name: "TimeoutError" });
		await vi.advanceTimersByTimeAsync(19000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1000);
		await check;
	});

	it("does not expose upstream fetch error text or tokens", async () => {
		fetchMock.mockRejectedValue(
			new Error("https://upstream.invalid/?token=secret"),
		);
		await expect(
			readAisaRecordingTimeline(source, new AbortController().signal),
		).rejects.toThrow("Recording timeline unavailable");
	});
});
