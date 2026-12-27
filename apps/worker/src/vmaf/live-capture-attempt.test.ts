import { describe, expect, it } from "vitest";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";

const attempt = { runStartedAt: NOW - 50_000, connectedAt: NOW - 10_000 };

describe("Live media time after a verified connection", () => {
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
