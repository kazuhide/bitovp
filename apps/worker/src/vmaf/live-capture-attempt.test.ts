import { describe, expect, it } from "vitest";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";

const attempt = { runStartedAt: NOW - 50_000, connectedAt: NOW - 10_000 };

describe("Live media time after a verified connection", () => {
	it("passes a single quoted ETag with an opaque comma to the conditional read", async () => {
		const t = fixture("TS", "HLS", ["a"]);
		const key = "out/a/s1.ts";
		t.versions.set(key, "rev,1");
		const head = t.browser.headObject;
		if (!head) throw Error("Missing fixture HEAD");
		t.browser.headObject = async (input) => {
			const row = await head(input);
			return row ? { ...row, versionId: undefined } : row;
		};
		clipOf(await t.capture(attempt), "a");
		expect(t.gets.find((r) => r.key === key)?.expect).toEqual({
			etag: '"rev,1"',
		});
	});
	it.each([
		'"rev","other"',
		"rev,other",
		'"incomplete',
		'",", *',
		"*",
		" * ",
		'W/"ambiguous"',
		' W/"weak"',
	])("refuses an unpinnable ETag %s before reading", async (etag) => {
		const t = fixture("TS", "HLS", ["a"]);
		const head = t.browser.headObject;
		if (!head) throw Error("Missing fixture HEAD");
		t.browser.headObject = async (input) => {
			const row = await head(input);
			return row ? { ...row, etag, versionId: undefined } : row;
		};
		const list = t.browser.listObjects;
		t.browser.listObjects = async (input) => {
			const page = await list(input);
			return { ...page, objects: page.objects.map((o) => ({ ...o, etag })) };
		};
		expect((await t.capture(attempt)).get("a")).toBeInstanceOf(Error);
		expect(t.gets).toHaveLength(0);
	});
	it.each([
		"drift",
		"media range",
		"init range",
		"submillisecond",
	])("withholds scores for HLS %s that full objects cannot prove", async (variant) => {
		const t = fixture(variant === "init range" ? "FMP4" : "TS", "HLS", ["a"]);
		const key = "out/video_500000.m3u8";
		let i = 0;
		let text = (t.data.get(key)?.toString() ?? "").replaceAll(
			"#EXTINF:",
			() => {
				const date = new Date(
					attempt.connectedAt + i++ * (variant === "drift" ? 1001 : 1000),
				).toISOString();
				const at =
					variant === "submillisecond" ? date.replace("Z", "900Z") : date;
				return `#EXT-X-PROGRAM-DATE-TIME:${at}\n#EXTINF:`;
			},
		);
		if (variant === "media range")
			text = text.replace("a/s0.ts", "#EXT-X-BYTERANGE:5@5\na/s0.ts");
		if (variant === "init range")
			text = text.replace(
				'URI="a/init.mp4"',
				'URI="a/init.mp4",BYTERANGE="5@0"',
			);
		t.data.set(key, Buffer.from(text));
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			comparable: false,
			disjoint: true,
		});
	});
	it("does not round a DASH publication before the admission deadline", async () => {
		const t = fixture("FMP4", "DASH", ["a"]);
		const ast = new Date(NOW - 3000).toISOString().replace("Z", "900Z");
		t.data.set(
			"out/stream.mpd",
			Buffer.from(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${ast}">
        <Period id="1" start="PT0S"><AdaptationSet mimeType="video/mp4">
        <SegmentTemplate media="$RepresentationID$/s$Number$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="0" duration="1"/>
        <Representation id="a" bandwidth="500000"/></AdaptationSet></Period></MPD>`),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3).include[2]).toBe(false);
	});
	it("rejects a second LIST page that binds a selected key to a newer object", async () => {
		const t = fixture("TS", "HLS", ["a"]);
		const key = "out/a/s1.ts";
		const list = t.browser.listObjects;
		t.browser.listObjects = async (input) => {
			if (input.cursor) {
				t.versions.set(key, "replaced");
				t.listedTimes.set(key, new Date(NOW + 2000).toISOString());
			}
			const page = await list(input);
			return input.cursor
				? { ...page, objects: page.objects.filter((o) => o.key === key) }
				: { ...page, nextCursor: "second" };
		};
		expect((await t.capture(attempt)).get("a")).toBeInstanceOf(Error);
		expect(t.gets).toEqual([]);
	});
	it.each([
		"ambiguous date",
		"unresolved URI",
		"unmatched init",
	])("honors HLS exclusions despite %s and a valid DASH sibling", async (issue) => {
		const t = fixture("FMP4", "DASH", ["a"]);
		const hls = fixture("FMP4", "HLS", ["a"]).plan.liveManifests[0];
		if (!hls) throw Error("Missing fixture HLS");
		t.plan.liveManifests.push({ ...hls, key: "sibling" });
		t.data.set(
			"out/stream.mpd",
			Buffer.from(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${new Date(attempt.connectedAt).toISOString()}">
            <Period id="1" start="PT0S"><AdaptationSet mimeType="video/mp4">
            <SegmentTemplate media="$RepresentationID$/s$Number$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="0" duration="1"/>
            <Representation id="a" bandwidth="500000"/></AdaptationSet></Period></MPD>`),
		);
		const key = "out/video_500000.m3u8";
		const gaps = (t.data.get(key)?.toString() ?? "").replaceAll(
			"#EXTINF:",
			"#EXT-X-PROGRAM-DATE-TIME:2026-06-18T11:59:50\n#EXT-X-GAP\n#EXTINF:",
		);
		const text =
			issue === "unresolved URI"
				? gaps.replace("a/s0.m4s", "https://other.invalid/a/s0.m4s")
				: issue === "unmatched init"
					? gaps
							.replace("a/init.mp4", "a/other-init.mp4")
							.replaceAll("#EXT-X-GAP\n", "")
					: gaps;
		t.data.set(key, Buffer.from(text));
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			disjoint: true,
		});
		expect(clip.selection.timing.reasons).toContain(
			issue === "ambiguous date"
				? "capture-hls-gap"
				: "capture-manifest-unmapped",
		);
	});
	it.each([
		"init.mp4",
		"s1.m4s",
	])("never starts an unconditional read of %s after admission", async (name) => {
		const t = fixture("FMP4", "HLS", ["a"]);
		const head = t.browser.headObject;
		if (!head) throw Error("Expected HEAD support");
		t.browser.headObject = async (input) => {
			const row = await head(input);
			return row && input.key.endsWith(name)
				? { ...row, etag: undefined, versionId: undefined }
				: row;
		};
		const list = t.browser.listObjects;
		t.browser.listObjects = async (input) =>
			list({ ...input, includeEtag: false });
		expect((await t.capture(attempt)).get("a")).toBeInstanceOf(Error);
		expect(t.gets).toEqual([]);
	});
	it.each([
		-5000, -1300, 0,
	])("cuts a delayed playlist at the connected clock, shift %i ms", async (shift) => {
		const t = fixture("TS", "HLS", ["a"]);
		const key = "out/video_500000.m3u8";
		const at = new Date(attempt.connectedAt + shift).toISOString();
		t.data.set(
			key,
			Buffer.from(
				(t.data.get(key)?.toString() ?? "").replace(
					"#EXTINF:",
					"#EXT-X-PROGRAM-DATE-TIME:" + at + "\n#EXTINF:",
				),
			),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		const mask = liveCaptureMask(clip.selection, 1, 3);
		const expected = [0, 1, 2].map((i) => shift + i * 1000 >= 0);
		expect(mask.include).toEqual(expected);
		expect(mask.disjoint).toBe(!expected.some(Boolean));
		expect(liveAlignmentGrid(clip, 1, 3).activeRange.start).toBe(
			expected.some(Boolean) ? expected.indexOf(true) : 0,
		);
	});
	it.each([
		"absent",
		"conflict",
		"invalid",
		"reset",
	])("holds unconfirmed HLS program time (%s) out of pooled scores", async (kind) => {
		const t = fixture("TS", "HLS", ["a"]);
		const key = "out/video_500000.m3u8";
		let text = t.data.get(key)?.toString() ?? "";
		const tag =
			"#EXT-X-PROGRAM-DATE-TIME:" +
			(kind === "invalid"
				? "2026-01-01T00:00:00"
				: new Date(attempt.connectedAt).toISOString()) +
			"\n";
		if (kind !== "absent") text = text.replace("#EXTINF:", tag + "#EXTINF:");
		if (kind === "conflict" || kind === "reset")
			text = text.replace(
				"a/s0.ts\n",
				"a/s0.ts\n" + (kind === "reset" ? "#EXT-X-DISCONTINUITY\n" : tag),
			);
		t.data.set(key, Buffer.from(text));
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			comparable: false,
			disjoint: true,
		});
	});
	it("aligns renditions with independent PTS origins on the same broadcast time", async () => {
		const t = fixture("TS");
		for (const [i, key] of [
			"out/video_500000.m3u8",
			"out/video_1000000.m3u8",
		].entries()) {
			const dated = (t.data.get(key)?.toString() ?? "").replace(
				"#EXTINF:",
				`#EXT-X-PROGRAM-DATE-TIME:${new Date(attempt.connectedAt + i * 1000).toISOString()}\n#EXTINF:`,
			);
			t.data.set(key, Buffer.from(dated));
		}
		const set = await t.capture(attempt);
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3).include).toEqual([
			false,
			true,
			true,
		]);
		expect(liveCaptureMask(clipOf(set, "b").selection, 1, 3).include).toEqual([
			true,
			true,
			false,
		]);
	});
	it("does not use a later version from HEAD when it cannot be matched to the dated listing", async () => {
		const t = fixture("TS", "HLS", ["a"]);
		const list = t.browser.listObjects;
		t.browser.listObjects = async (input) =>
			list({ ...input, includeEtag: false });
		const head = t.browser.headObject;
		if (!head) throw Error("Missing fixture HEAD");
		t.browser.headObject = async (input) => {
			const row = await head(input);
			return row ? { ...row, versionId: "new", lastModified: undefined } : row;
		};
		const set = await t.capture(attempt);
		expect(set.get("a")).toBeInstanceOf(Error);
		expect(t.gets).toEqual([]);
	});
	it("translates the DASH program clock through Period and presentationTimeOffset", async () => {
		const t = fixture("FMP4", "DASH", ["a"]);
		t.pts.set("a", [14, 15, 16]);
		t.data.set(
			"out/stream.mpd",
			Buffer.from(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${new Date(attempt.connectedAt - 6_000).toISOString()}">
            <Period id="1" start="PT5S"><AdaptationSet mimeType="video/mp4">
            <SegmentTemplate media="$RepresentationID$/s$Number$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="0" presentationTimeOffset="14" duration="1"/>
            <Representation id="a" bandwidth="500000"/></AdaptationSet></Period></MPD>`),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3).include).toEqual([
			false,
			true,
			true,
		]);
	});
});
