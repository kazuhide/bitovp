import { describe, expect, it } from "vitest";
import { liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW, requestedAt } from "./live-capture-set.fixture";

describe("Live capture ladder", () => {
	it("freezes every listing and object, including init, before the first media read", async () => {
		const t = fixture();
		t.pts.set("b", [1, 2, 3]);
		const set = await t.capture();
		const a = clipOf(set, "a");
		const b = clipOf(set, "b");
		const first = t.events.indexOf("GET out/a/init.mp4");
		expect(first).toBeGreaterThan(0);
		expect(t.events.slice(0, first)).toContain("HEAD out/b/s2.m4s");
		for (const get of t.gets) {
			expect(get).toMatchObject({
				expect: { etag: '"frozen"', versionId: "frozen" },
				expectSize: t.data.get(get.key)?.length,
			});
		}
		expect(a.objects[0]).toMatchObject({
			key: "out/a/init.mp4",
			versionId: "frozen",
			bytes: 10,
		});
		expect(a.objects[2]).toMatchObject({
			number: 1,
			ptsStartSec: 1,
			ptsEndSec: 2,
		});
		expect(a.selection.timing).toMatchObject({
			versionVerified: true,
			requestedAt,
			commonStartSec: 1,
			commonEndSec: 3,
			commonDurationSec: 2,
			retainedShare: 2 / 3,
		});
		expect(JSON.stringify(a.selection)).not.toContain("frozen");
		expect(liveCaptureMask(a.selection, 1, 3)).toEqual({
			comparable: true,
			disjoint: false,
			reasons: [],
			include: [false, true, true],
		});
		expect(liveCaptureMask(b.selection, 1, 3).include).toEqual([
			true,
			true,
			false,
		]);
	});

	it.each([
		"out/a/init.mp4",
		"out/a/s2.m4s",
	])("rechecks %s after downloading the final rung, even if GET returned the pinned old version", async (key) => {
		const t = fixture();
		t.hooks.get = (current) => {
			if (current === "out/b/s2.m4s") t.versions.set(key, "replaced");
		};
		const set = await t.capture();
		expect(set.get("a")).toBeInstanceOf(Error);
		expect(liveCaptureMask(clipOf(set, "b").selection, 1, 3)).toMatchObject({
			comparable: false,
			disjoint: false,
			include: [false, false, false],
		});
	});

	it("refuses same-size changes between LIST and HEAD", async () => {
		const t = fixture();
		t.hooks.head = (key) => {
			if (key === "out/a/init.mp4") t.versions.set(key, "changed");
		};
		expect((await t.capture()).get("a")).toBeInstanceOf(Error);
		expect(t.gets.map((x) => x.key)).not.toContain("out/a/init.mp4");
	});

	it("rejects truncated bytes even from a provider that ignored the precondition", async () => {
		const t = fixture("TS");
		t.hooks.get = (key) => {
			if (key === "out/a/s0.ts") t.data.set(key, Buffer.alloc(9));
		};
		expect((await t.capture()).get("a")).toBeInstanceOf(Error);
	});

	it("blocks a known sub-frame intersection instead of reverting to a full diagnostic window", async () => {
		const t = fixture();
		t.pts.set("b", [2.5, 3.5, 4.5]);
		const set = await t.capture();
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3)).toEqual({
			comparable: false,
			disjoint: true,
			reasons: ["capture-no-complete-frame"],
			include: [false, false, false],
		});
	});

	it("distinguishes empty intersection from unknown evidence", async () => {
		const t = fixture("TS");
		t.pts.set("b", [3, 4, 5]);
		const set = await t.capture();
		for (const key of ["a", "b"])
			expect(liveCaptureMask(clipOf(set, key).selection, 1, 3)).toMatchObject({
				disjoint: true,
				comparable: false,
				include: [false, false, false],
			});
	});

	it.each([
		"missing-pts",
		"rewind",
		"no-version",
		"no-mtime",
		"unknown-grid",
		"broken-playlist",
		"missing-frame",
		"pts-gap",
		"sequence-restart",
		"new-init",
		"missing-init-time",
		"non-media-playlist",
		"missing-list-etag",
	])("never admits %s as a comparable score", async (reason) => {
		const t = fixture();
		if (reason === "missing-pts") t.pts.set("a", [0, undefined, 2]);
		if (reason === "rewind") t.pts.set("a", [0, 1, 0]);
		if (reason === "pts-gap") t.pts.set("a", [0, 1, 5]);
		if (reason === "missing-frame") t.pts.set("a", [0, 1]);
		if (reason === "no-version") delete t.browser.headObject;
		if (reason === "no-mtime")
			t.listedTimes.forEach((_v, key) => {
				t.listedTimes.set(key, undefined);
			});
		if (reason === "sequence-restart")
			t.listedTimes.set("out/a/s0.m4s", new Date(NOW).toISOString());
		if (reason === "new-init")
			t.listedTimes.set("out/a/init.mp4", new Date(NOW - 1500).toISOString());
		if (reason === "missing-init-time")
			t.listedTimes.set("out/a/init.mp4", undefined);
		if (reason === "non-media-playlist")
			t.data.set(
				"out/video_500000.m3u8",
				Buffer.from('#EXTM3U\n#EXT-X-MAP:URI="a/init.mp4"\na/s0.m4s\n'),
			);
		if (reason === "missing-list-etag") {
			const list = t.browser.listObjects;
			t.browser.listObjects = async (input) =>
				list({ ...input, includeEtag: false });
		}
		if (reason === "broken-playlist")
			t.data.set("out/video_500000.m3u8", Buffer.from("#EXTM3U\n"));
		const set = await t.capture();
		const mask = liveCaptureMask(
			clipOf(set, "b").selection,
			1,
			reason === "unknown-grid" ? 7 : 3,
		);
		expect(mask.comparable).toBe(false);
		expect(mask.disjoint).toBe(reason === "unknown-grid");
		expect(mask.include.some(Boolean)).toBe(false);
		expect(mask.reasons.length).toBeGreaterThan(0);
	});

	it("cuts at the latest matching HLS discontinuity and refuses an unmatched epoch", async () => {
		const t = fixture("TS");
		const split = (key: string) =>
			t.data.set(
				key,
				Buffer.from(
					t.data
						.get(key)
						?.toString()
						.replace(
							"\n#EXTINF:1,\na/s1",
							"\n#EXT-X-DISCONTINUITY\n#EXTINF:1,\na/s1",
						)
						.replace(
							"\n#EXTINF:1,\nb/s1",
							"\n#EXT-X-DISCONTINUITY\n#EXTINF:1,\nb/s1",
						) ?? "",
				),
			);
		split("out/video_500000.m3u8");
		expect(
			liveCaptureMask(clipOf(await t.capture(), "a").selection, 1, 3)
				.comparable,
		).toBe(false);
		split("out/video_1000000.m3u8");
		expect(
			liveCaptureMask(clipOf(await t.capture(), "b").selection, 1, 3).include,
		).toEqual([false, true, true]);
	});

	it("accepts a single DASH period addressing the pinned media and never an unrelated MPD", async () => {
		const t = fixture("FMP4", "DASH");
		const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT3S">
            <Period id="1" start="PT0S"><AdaptationSet mimeType="video/mp4">
            <SegmentTemplate media="$RepresentationID$/s$Number$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="0" duration="1" timescale="1"/>
            <Representation id="a" bandwidth="500000"/><Representation id="b" bandwidth="1000000"/>
            </AdaptationSet></Period></MPD>`;
		t.data.set("out/stream.mpd", Buffer.from(mpd));
		expect(
			liveCaptureMask(clipOf(await t.capture(), "a").selection, 1, 3)
				.comparable,
		).toBe(true);
		t.data.set(
			"out/stream.mpd",
			Buffer.from(mpd.replace('id="b"', 'id="other"')),
		);
		expect(
			liveCaptureMask(clipOf(await t.capture(), "a").selection, 1, 3)
				.comparable,
		).toBe(false);
	});

	it("intersects only the published HLS run after a GAP", async () => {
		const t = fixture("TS");
		t.data.set(
			"out/video_500000.m3u8",
			Buffer.from(
				"#EXTM3U\n#EXTINF:1,\n#EXT-X-GAP\na/s0.ts\n#EXTINF:1,\na/s1.ts\n",
			),
		);
		expect(
			liveCaptureMask(clipOf(await t.capture(), "a").selection, 1, 3).include,
		).toEqual([false, true, false]);
	});

	it("cannot cross a DASH Period when the selected objects have no single-period proof", async () => {
		const t = fixture("FMP4", "DASH");
		t.data.set(
			"out/stream.mpd",
			Buffer.from('<MPD><Period id="1"/><Period id="2"/></MPD>'),
		);
		expect(
			liveCaptureMask(clipOf(await t.capture(), "a").selection, 1, 3)
				.comparable,
		).toBe(false);
	});
});
