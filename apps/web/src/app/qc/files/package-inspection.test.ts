import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { parseDash } from "./package-dash";
import {
	compareTracks,
	inspectPackage,
	packageFolder,
} from "./package-inspection";
import { type DashTrack, PackageFault, resolveRelative } from "./package-types";
import { inspectWindow } from "./package-window";

function manifest(inner: string, seconds = 6) {
	return `<MPD type="static" mediaPresentationDuration="PT${seconds}S"><Period><BaseURL>vod/</BaseURL><AdaptationSet contentType="video"><Representation id="1080" bandwidth="4200000">${inner}</Representation></AdaptationSet></Period></MPD>`;
}
const raw =
	'<SegmentTemplate timescale="1000" media="$RepresentationID$/chunk-$Number%03d$-$Time$-$Bandwidth$.m4s" initialization="init-$RepresentationID$.mp4"><SegmentTimeline><S d="2000" r="-1"/></SegmentTimeline></SegmentTemplate>';
function read(x: string) {
	return parseDash("collection/main.mpd", x);
}
function file(name: string, text = "") {
	return Object.assign(new File([text], name), {
		arrayBuffer: async () => new TextEncoder().encode(text).buffer,
	});
}
describe("offline VOD package", () => {
	it("resolves DASH expansion without requesting any supplied path", () => {
		const t = read(manifest(raw))[0];
		expect(
			t?.segments.map((s) => [s.startUs, s.durationUs, s.media.uri]),
		).toEqual([
			[0, 2000000, "collection/vod/1080/chunk-001-0-4200000.m4s"],
			[2000000, 2000000, "collection/vod/1080/chunk-002-2000-4200000.m4s"],
			[4000000, 2000000, "collection/vod/1080/chunk-003-4000-4200000.m4s"],
		]);
		expect(t?.segments[0]?.init?.uri).toEqual("collection/vod/init-1080.mp4");
	});
	it("resolves inherited templates, segment lists, presentation offsets and contiguous periods", () => {
		const list =
			'<SegmentList duration="3"><Initialization sourceURL="i.mp4"/><SegmentURL media="body" mediaRange="0-19"/><SegmentURL media="body" mediaRange="20-39"/></SegmentList>';
		expect(read(manifest(list))[0]?.segments[1]?.media.range).toEqual({
			start: 20,
			end: 40,
		});
		const mpd = manifest(raw)
			.replace(raw, "")
			.replace(
				"<Representation",
				`${raw.replace("timescale=", 'presentationTimeOffset="12000" timescale=').replace("<S d=", '<S t="12000" d=')}<Representation`,
			);
		expect(read(mpd)[0]?.segments[0]).toMatchObject({
			startUs: 0,
			media: { uri: "collection/vod/1080/chunk-001-12000-4200000.m4s" },
		});
		const multi = manifest(list)
			.replace("PT6S", "PT12S")
			.replace("<Period>", '<Period duration="PT6S">')
			.replace(
				"</MPD>",
				manifest(list).slice(manifest(list).indexOf("<Period>")),
			);
		expect(read(multi)).toHaveLength(2);
		expect(() =>
			read(multi.replace("<Period>", '<Period start="PT5S">')),
		).toThrow("timeline");
	});
	it.each([
		["not xml", "invalid"],
		[`<!DOCTYPE a>${manifest(raw)}`, "unsupported"],
		[manifest(raw).replace("static", "dynamic"), "live"],
		[manifest(raw).replace("vod/", "https://example.org/"), "outside"],
		[manifest(raw).replace('r="-1"', 'r="999999"'), "limit"],
		[manifest(raw).replace('r="-1"', 'r="1"'), "duration"],
		[manifest(raw).replace('r="-1"', '/><S t="3000" d="3000"'), "timeline"],
		[manifest(raw).replace('r="-1"', '/><S t="1000" d="5000"'), "timeline"],
		[manifest(raw).replace('r="-1"', '/><S t="2000" d="0"'), "duration"],
		[manifest(raw).replace('id="1080"', 'id=""'), "invalid"],
	])("refuses invalid or unbounded DASH %$", (xml, reason) =>
		expect(() => read(xml)).toThrow(reason));
	it.each([
		"../../../file",
		"%2e%2e/file",
		"//outside",
		"a%2fb",
		"file:///a",
		"a\\b",
		"data:secret",
		"a?b",
		"abc#1",
		"/foo",
		"a%00b",
		"%ZZ",
	])("does not resolve %s", (x) =>
		expect(() => resolveRelative("a/b/index", x)).toThrow(PackageFault));
	it("expands every clipped timeline without loss or duplicate presentation time", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 120 }),
				fc.integer({ min: 1000, max: 4000 }),
				(seconds, d) => {
					const actual =
						read(manifest(raw.replace('d="2000"', `d="${d}"`), seconds))[0]
							?.segments ?? [];
					let next = 0;
					for (const s of actual) {
						if (s.startUs !== next || s.durationUs <= 0) return false;
						next += s.durationUs;
					}
					return (
						next === seconds * 1e6 &&
						actual.length === Math.ceil((seconds * 1000) / d)
					);
				},
			),
			{ numRuns: 160, seed: 92 },
		);
	});
	it("matches the byte and clock boundaries including empty files", () => {
		fc.assert(
			fc.property(
				fc.tuple(...Array.from({ length: 6 }, () => fc.nat(25))),
				([
					expectedUs = 0,
					startUs = 0,
					durationUs = 0,
					available = 0,
					from = 0,
					until = 0,
				]) => {
					const v = inspectWindow({
						expectedUs,
						startUs,
						durationUs,
						available,
						from,
						until,
					});
					return (
						(v === "valid") ===
						(from < until &&
							until <= available &&
							startUs === expectedUs &&
							durationUs > 0)
					);
				},
			),
			{ numRuns: 2000, seed: 3921 },
		);
	});
	it("finds the widest spread at each switch and period end in any order", () => {
		const first = read(manifest(raw))[0] as DashTrack;
		const variants = [0, -1, 1].map((sign) => ({
			...first,
			id: String(sign),
			segments: first.segments.map((s, i) => ({
				...s,
				startUs: s.startUs + (i === 1 ? sign * 40000 : 0),
				durationUs: s.durationUs + (i === 2 ? sign * 80000 : 0),
			})),
		}));
		fc.assert(
			fc.property(
				fc.shuffledSubarray(variants, { minLength: 3, maxLength: 3 }),
				(ordered) => {
					const found = new Set<string>();
					compareTracks(ordered, (i) => found.add(i.code));
					expect(found).toEqual(new Set(["duration", "alignment"]));
				},
			),
			{ seed: 91, numRuns: 40 },
		);
	});
	it("reports period ordinals and absolute timestamps where IDs are reused", async () => {
		const multi = manifest(raw)
			.replace("PT6S", "PT12S")
			.replace("<Period>", '<Period duration="PT6S">')
			.replace(
				"</MPD>",
				manifest(raw).slice(manifest(raw).indexOf("<Period>")),
			);
		const result = await inspectPackage(
			packageFolder([file("v.mpd", multi)]),
			"v.mpd",
			new AbortController().signal,
			() => {},
		);
		expect(
			result.tracks.map((t) => [t.id, t.periodIndex, t.periodStartUs]),
		).toEqual([
			["1080", 0, 0],
			["1080", 1, 6000000],
		]);
		expect(result.issues.map((i) => i.atUs)).toEqual([
			0, 2000000, 4000000, 6000000, 8000000, 10000000,
		]);
	});
	it("withholds unsupported index references", () => {
		for (const template of [
			raw.replace("timescale=", 'index="missing-$Number$.idx" timescale='),
			raw.replace(
				"<SegmentTimeline>",
				'<RepresentationIndex sourceURL="missing.idx"/><SegmentTimeline>',
			),
		])
			expect(() => read(manifest(template))).toThrow("unsupported");
	});
	it("compares video switch points rather than imposing video cuts on AAC", () => {
		const a = read(manifest(raw))[0] as DashTrack;
		const b = {
			...a,
			id: "B",
			segments: a.segments.map((s, i) => ({
				...s,
				startUs: s.startUs + (i === 1 ? 51000 : 0),
			})),
		};
		const issue = vi.fn();
		compareTracks([a, { ...b, kind: "audio" }], issue);
		expect(issue).not.toHaveBeenCalled();
		compareTracks([a, b], issue);
		expect(issue).toHaveBeenCalledWith({
			code: "alignment",
			path: "B",
			atUs: 2051000,
		});
	});
	it("reports missing segments with their actual time and ignores no broken master variants", async () => {
		const top = file(
			"main.m3u8",
			"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9999\nv.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=8888\nbroken.m3u8\n",
		);
		const nested = file(
			"v.m3u8",
			"#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nx.ts\n#EXTINF:6,\ny.ts\n#EXT-X-ENDLIST\n",
		);
		const folder = packageFolder([top, nested, file("x.ts")]);
		const result = await inspectPackage(
			folder,
			top.name,
			new AbortController().signal,
			() => {},
		);
		expect(result.issues).toEqual(
			expect.arrayContaining([
				{ code: "missing", path: "broken.m3u8" },
				{ code: "empty", path: "x.ts", atUs: 0 },
				{ code: "missing", path: "y.ts", atUs: 6000000 },
			]),
		);
		expect(result.count).toBe(3);
	});
	it("can stop a folder read and never issues network requests for external references", async () => {
		const ac = new AbortController();
		const network = vi.spyOn(globalThis, "fetch");
		try {
			const folder = packageFolder([
				file(
					"a.mpd",
					manifest(raw).replace("vod/", "https://example.invalid/"),
				),
			]);
			expect(
				(await inspectPackage(folder, "a.mpd", ac.signal, () => {})).issues[0]
					?.code,
			).toBe("outside");
			ac.abort();
			await expect(
				inspectPackage(folder, "a.mpd", ac.signal, () => {}),
			).rejects.toMatchObject({ name: "AbortError" });
			expect(network).not.toHaveBeenCalled();
		} finally {
			network.mockRestore();
		}
	});
});
