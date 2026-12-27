import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { alignLoopedSegments, scoreLiveFrames } from "@bitovp/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW, requestedAt } from "./live-capture-set.fixture";
import { sealCaptureTiming } from "./live-capture-timing";

const availabilityStart = `availabilityStartTime="${new Date(NOW - 30_000).toISOString()}"`;
function dashFixture(
	shared: string,
	a = "",
	b = a,
	period = "",
	availability = availabilityStart,
	observedAt = NOW,
) {
	const now = vi.spyOn(Date, "now").mockReturnValue(observedAt);
	onTestFinished(() => {
		now.mockRestore();
	});
	const t = fixture("FMP4", "DASH");
	const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" ${availability}>
        <Period id="1" start="PT0S" ${period}><AdaptationSet mimeType="video/mp4">
        <SegmentTemplate media="$RepresentationID$/s$Number$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="0" ${shared}
        <Representation id="a" bandwidth="500000">${a}</Representation>
        <Representation id="b" bandwidth="1000000">${b}</Representation>
        </AdaptationSet></Period></MPD>`;
	t.data.set("out/stream.mpd", Buffer.from(mpd));
	return t;
}

function slidingDash(
	template: string,
	options: {
		clock?: string;
		delay?: number;
		periodStart?: number;
		pts?: number;
		first?: number;
	} = {},
) {
	const t = dashFixture(
		template,
		"",
		"",
		"",
		options.clock ?? `${availabilityStart} timeShiftBufferDepth="PT6S"`,
		NOW + (options.delay ?? 0),
	);
	const key = "out/stream.mpd";
	t.data.set(
		key,
		Buffer.from(
			t.data
				.get(key)
				?.toString()
				.replace('startNumber="0"', 'startNumber="1"')
				.replace('start="PT0S"', `start="PT${options.periodStart ?? 0}S"`) ??
				"",
		),
	);
	for (const id of ["a", "b"]) {
		for (let i = 0; i < 3; i++) t.data.delete(`out/${id}/s${i}.m4s`);
		for (let i = 0; i < 6; i++) {
			const path = `out/${id}/s${(options.first ?? 10) + i}.m4s`;
			t.data.set(path, Buffer.alloc(10));
			t.listedTimes.set(path, new Date(NOW - (6 - i) * 1000).toISOString());
		}
	}
	const frames = Array.from({ length: 6 }, (_, i) => ({
		pts_time: String((options.pts ?? 18) + 2 * i),
		duration_time: "2",
		pkt_pos: String(10 * (i + 1)),
	}));
	t.deps.probe = {
		ffprobePath: "ffprobe",
		runner: {
			run: async () => ({
				code: 0,
				stdout: JSON.stringify({ frames }),
				stderr: "",
			}),
		},
	};
	return t;
}

describe("Live capture ladder", () => {
	it.each([
		["TS", "v-0", "v"],
		["FMP4", "v-init", "v"],
		["TS", "v", "V"],
	] as const)("isolates final %s clips for %s and %s from all other parts", async (kind, first, second) => {
		const t = fixture(kind, "HLS", [first, second]);
		const set = await t.capture();
		const a = clipOf(set, first);
		const b = clipOf(set, second);
		for (const clip of [a, b]) {
			expect(readFileSync(clip.clipPath)).toEqual(
				Buffer.concat(
					clip.keys.map((key) => t.data.get(key) ?? Buffer.alloc(0)),
				),
			);
			expect(clip.selection.timing.comparable).toBe(true);
		}
		expect(dirname(a.clipPath)).not.toBe(dirname(b.clipPath));
	});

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

	it.each([
		"tail",
		"no-list-etag",
		"verified",
	])("retains evidence of an empty intersection even with %s selection", async (mode) => {
		const t = fixture("TS");
		t.pts.set("b", [3, 4, 5]);
		if (mode === "tail")
			t.listedTimes.forEach((_v, key) => {
				t.listedTimes.set(key, undefined);
			});
		if (mode === "no-list-etag") {
			const list = t.browser.listObjects;
			t.browser.listObjects = async (input) =>
				list({ ...input, includeEtag: false });
		}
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
		const clip = clipOf(await t.capture(), "b");
		expect(liveCaptureMask(clip.selection, 1, 3).include).toEqual([
			false,
			true,
			true,
		]);
		// The measured segments are ten frames each. A nominal length of
		// nine must neither split the middle nor bridge the frozen tail.
		const grid = liveAlignmentGrid(clip, 10, 30);
		expect(grid).toEqual({
			activeRange: { start: 10, end: 30 },
			boundaries: [20],
		});
		const ring = [
			14, 207, 70, 153, 23, 251, 86, 179, 12, 212, 22, 194, 85, 106, 61, 89, 51,
			108, 33, 118, 85, 85, 85, 85, 85, 85, 85, 85, 85, 85,
		];
		const aligned = alignLoopedSegments(ring, ring, {
			segmentFrames: 9,
			...grid,
		});
		expect(
			aligned.segments.map((s) => [s.frameStart, s.frameEnd, s.included]),
		).toEqual([
			[0, 10, false],
			[10, 20, true],
			[20, 30, false],
		]);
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

	it.each([
		'duration="2"/>',
		'duration="2" endNumber="30"/>',
		'><SegmentTimeline><S t="0" d="2" r="29"/></SegmentTimeline></SegmentTemplate>',
	])("retains only published DASH segments 13–15 from a six-second live window: %s", async (template) => {
		const t = slidingDash(template);
		const set = await t.capture();
		for (const id of ["a", "b"]) {
			const clip = clipOf(set, id);
			expect(clip.selection.timing).toMatchObject({
				commonStartSec: 24,
				commonEndSec: 30,
				commonDurationSec: 6,
			});
			expect(liveCaptureMask(clip.selection, 0.5, 6).include).toEqual([
				false,
				false,
				false,
				true,
				true,
				true,
			]);
			expect(liveAlignmentGrid(clip, 0.5, 6).activeRange).toEqual({
				start: 3,
				end: 6,
			});
		}
	});

	it("excludes future DASH numbers even when their bytes arrived early", async () => {
		const t = slidingDash('duration="2"/>', {
			first: 13,
			pts: 24,
			clock: availabilityStart,
		});
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 0.5, 6).include).toEqual([
			true,
			true,
			true,
			false,
			false,
			false,
		]);
	});

	it("does not promote a future DASH segment after an admission delay", async () => {
		const t = slidingDash('duration="2"/>', {
			first: 13,
			pts: 24,
			delay: 4000,
		});
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 0.5, 6).include).toEqual([
			false,
			false,
			true,
			false,
			false,
			false,
		]);
	});

	it("accounts for DASH period start and inherited presentation offset at the DVR edge", async () => {
		const t = slidingDash(
			'timescale="1000" presentationTimeOffset="40000"><SegmentTimeline><S t="40000" d="2000" r="29"/></SegmentTimeline></SegmentTemplate>',
			{ periodStart: 4, pts: 58 },
		);
		const clip = clipOf(await t.capture(), "a");
		expect(clip.selection.timing).toMatchObject({
			commonStartSec: 24,
			commonEndSec: 30,
			commonDurationSec: 6,
		});
		expect(liveCaptureMask(clip.selection, 0.5, 6).include).toEqual([
			false,
			true,
			true,
			true,
			false,
			false,
		]);
	});

	it("withholds an expired DASH window even if the template and all versions still exist", async () => {
		const t = slidingDash('duration="2"/>', { delay: 7000 });
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 0.5, 6)).toMatchObject({
			comparable: false,
			disjoint: true,
		});
	});

	it.each([
		"",
		'availabilityStartTime="not-a-clock"',
		'timeShiftBufferDepth="PT6S"',
		`${availabilityStart} timeShiftBufferDepth="PTbadS"`,
	])("withholds a dynamic DASH window without valid clock evidence %s", async (clock) => {
		const t = slidingDash('duration="2"/>', { clock });
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 0.5, 6).comparable).toBe(false);
		expect(clip.selection.timing.reasons).toContain("capture-manifest-unknown");
	});

	it.each([
		'duration="2"/>',
		'><SegmentTimeline><S d="2" r="29"/></SegmentTimeline></SegmentTemplate>',
	])("prevents reference pooling when the DASH DVR cut cannot be mapped to PTS: %s", async (template) => {
		const t = slidingDash(template);
		t.deps.probe = {
			ffprobePath: "ffprobe",
			runner: {
				run: async () => ({
					code: 0,
					stdout: JSON.stringify({ frames: [] }),
					stderr: "",
				}),
			},
		};
		const clip = clipOf(await t.capture(), "a");
		expect(clip.selection.timing.reasons).toContain("capture-dash-unmapped");
		expect(liveCaptureMask(clip.selection, 0.5, 6)).toMatchObject({
			comparable: false,
			disjoint: true,
		});
		expect(liveAlignmentGrid(clip, 0.5, 6).activeRange).toEqual({
			start: 0,
			end: 0,
		});
	});

	it("does not admit a partial future DASH segment before completion", async () => {
		const ast = new Date(NOW - 29_000).toISOString();
		const t = slidingDash('duration="2"/>', {
			clock: `availabilityStartTime="${ast}"`,
		});
		const clip = clipOf(await t.capture(), "a");
		expect(clip.selection.timing.commonEndSec).toBe(28);
		expect(liveCaptureMask(clip.selection, 0.5, 6).include).toEqual([
			true,
			true,
			true,
			true,
			true,
			false,
		]);
	});

	it("does not accept DASH segment numbers outside the DVR even when the timestamps look current", async () => {
		const t = slidingDash('duration="2"/>', { first: 1, pts: 24 });
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 0.5, 6)).toMatchObject({
			comparable: false,
			disjoint: true,
		});
	});

	it("withholds unsupported delayed availability signalled by an inherited DASH BaseURL", async () => {
		const t = slidingDash('duration="2"/>');
		const key = "out/stream.mpd";
		t.data.set(
			key,
			Buffer.from(
				t.data
					.get(key)
					?.toString()
					.replace(
						"<Period",
						'<BaseURL availabilityTimeOffset="-3">./</BaseURL><Period',
					) ?? "",
			),
		);
		const clip = clipOf(await t.capture(), "a");
		expect(clip.selection.timing.reasons).toContain("capture-dash-unmapped");
		expect(liveAlignmentGrid(clip, 0.5, 6).activeRange).toEqual({
			start: 0,
			end: 0,
		});
		expect(liveCaptureMask(clip.selection, 0.5, 6).comparable).toBe(false);
	});

	it.each([
		['duration="1" endNumber="1"/>', ""],
		[
			'><SegmentTimeline><S t="0" d="1" r="1"/></SegmentTimeline></SegmentTemplate>',
			"",
		],
		['duration="1"/>', 'duration="PT2S"'],
	])("excludes the unpublished DASH tail from reference pooling: %s %s", async (template, period) => {
		const t = dashFixture(template, "", "", period);
		const clip = clipOf(await t.capture(), "a");
		const window = liveCaptureMask(clip.selection, 1, 3);
		const { activeRange } = liveAlignmentGrid(clip, 1, 3);
		expect(activeRange).toEqual({ start: 0, end: 2 });
		const { scoring, pooled } = scoreLiveFrames({
			frames: [95, 85, 0].map((vmaf, frameNum) => ({ vmaf, frameNum })),
			stride: 1,
			masked: [false, false, false],
			aligned: [0, 1, 2].map(
				(i) => i >= activeRange.start && i < activeRange.end,
			),
			window: { ...window, commonSeconds: null },
		});
		expect(scoring).toMatchObject({ status: "reference", included: 2 });
		expect(pooled?.mean).toBe(90);
	});

	it("retains inherited DASH presentation shifts when only one representation ends early", async () => {
		const t = dashFixture(
			'duration="1" presentationTimeOffset="10" endNumber="2"/>',
			'<SegmentTemplate endNumber="1"/>',
			'<SegmentTemplate presentationTimeOffset="20"/>',
		);
		t.pts.set("a", [10, 11, 12]);
		t.pts.set("b", [20, 21, 22]);
		const set = await t.capture();
		for (const [id, shift] of [
			["a", -10],
			["b", -20],
		] as const) {
			const clip = clipOf(set, id);
			expect(clip.selection.timing).toMatchObject({
				presentationShiftSec: shift,
				comparable: false,
				disjoint: false,
			});
			expect(liveAlignmentGrid(clip, 1, 3).activeRange).toEqual({
				start: 0,
				end: 2,
			});
		}
	});

	it("keeps the surviving portion of a shifted DASH timeline after earlier numbers expire", async () => {
		const t = slidingDash(
			'><SegmentTimeline><S t="24" d="2" r="2"/></SegmentTimeline></SegmentTemplate>',
		);
		const key = "out/stream.mpd";
		t.data.set(
			key,
			Buffer.from(
				t.data
					.get(key)
					?.toString()
					.replace('startNumber="1"', 'startNumber="13"') ?? "",
			),
		);
		const clip = clipOf(await t.capture(), "a");
		expect(liveAlignmentGrid(clip, 0.5, 6).activeRange).toEqual({
			start: 3,
			end: 6,
		});
		expect(clip.selection.timing.comparable).toBe(false);
	});

	it.each([
		false,
		true,
	])("retains the lower DASH number bound on reference-only captures (static %s)", async (isStatic) => {
		const t = dashFixture('duration="1"/>');
		const key = "out/stream.mpd";
		t.data.set(
			key,
			Buffer.from(
				t.data
					.get(key)
					?.toString()
					.replace('startNumber="0"', 'startNumber="1"')
					.replace(
						'type="dynamic"',
						isStatic ? 'type="static"' : 'type="dynamic"',
					) ?? "",
			),
		);
		const clip = clipOf(await t.capture(), "a");
		expect(liveAlignmentGrid(clip, 1, 3).activeRange).toEqual({
			start: 1,
			end: 3,
		});
	});

	it("does not align a selection entirely outside the published DASH numbers", async () => {
		const t = dashFixture('duration="1"/>');
		const key = "out/stream.mpd";
		t.data.set(
			key,
			Buffer.from(
				t.data
					.get(key)
					?.toString()
					.replace('startNumber="0"', 'startNumber="3"') ?? "",
			),
		);
		const clip = clipOf(await t.capture(), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			disjoint: true,
			comparable: false,
		});
		expect(liveAlignmentGrid(clip, 1, 3).activeRange).toEqual({
			start: 0,
			end: 0,
		});
	});

	it("never falls back to raw PTS after losing a mandatory DASH clock for a restricted number range", async () => {
		const t = dashFixture(
			'duration="1" endNumber="1" presentationTimeOffset="10"/>',
			"",
			"",
			"",
			"",
		);
		t.pts.set("a", [10, 11, 12]);
		t.pts.set("b", [10, 11, 12]);
		const clip = clipOf(await t.capture(), "a");
		expect(clip.selection.timing.reasons).toContain("capture-dash-unmapped");
		expect(liveAlignmentGrid(clip, 1, 3).activeRange).toEqual({
			start: 0,
			end: 0,
		});
	});

	it("does not compare equal raw PTS in disjoint DASH presentation intervals", async () => {
		const t = dashFixture(
			'duration="1" presentationTimeOffset="10"/>',
			"",
			'<SegmentTemplate timescale="1000" presentationTimeOffset="13000" duration="1000"/>',
		);
		t.pts.set("a", [20, 21, 22]);
		t.pts.set("b", [20, 21, 22]);
		const set = await t.capture();
		for (const key of ["a", "b"])
			expect(liveCaptureMask(clipOf(set, key).selection, 1, 3)).toMatchObject({
				disjoint: true,
				comparable: false,
				include: [false, false, false],
			});
	});

	it("normalizes inherited DASH clocks and projects the common interval back onto both frame grids", async () => {
		const t = dashFixture(
			'timescale="1000" presentationTimeOffset="20000" endNumber="2"/>',
			'<SegmentTemplate><SegmentTimeline><S t="20000" d="1000" r="2"/></SegmentTimeline></SegmentTemplate>',
			'<SegmentTemplate timescale="90" presentationTimeOffset="2700"><SegmentTimeline><S t="2790" d="90" r="1"/><S d="90"/></SegmentTimeline></SegmentTemplate>',
		);
		t.pts.set("a", [20, 21, 22]);
		t.pts.set("b", [31, 32, 33]);
		const set = await t.capture();
		expect(clipOf(set, "a").selection.timing).toMatchObject({
			commonStartSec: 1,
			commonEndSec: 3,
		});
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

	it("addresses later segments of a numbered 90 kHz DASH timeline with the default first number", async () => {
		const t = dashFixture(
			'timescale="90000" endNumber="5"><SegmentTimeline><S d="90000" r="4"/></SegmentTimeline></SegmentTemplate>',
		);
		const key = "out/stream.mpd";
		t.data.set(
			key,
			Buffer.from(
				t.data.get(key)?.toString().replace('startNumber="0"', "") ?? "",
			),
		);
		for (const id of ["a", "b"]) {
			for (let i = 0; i < 3; i++) {
				const src = `out/${id}/s${i}.m4s`;
				const dest = `out/${id}/s${i + 3}.m4s`;
				t.data.delete(src);
				t.data.set(dest, Buffer.alloc(10));
				t.listedTimes.set(dest, t.listedTimes.get(src));
			}
			t.pts.set(id, [2, 3, 4]);
		}
		const set = await t.capture();
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3).include).toEqual([
			true,
			true,
			true,
		]);
	});

	it("withholds a single representation past the end of its inherited template", async () => {
		const t = dashFixture(
			'duration="1" endNumber="2"/>',
			"",
			'<SegmentTemplate endNumber="1"/>',
		);
		const set = await t.capture();
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3)).toMatchObject({
			comparable: false,
			reasons: ["capture-manifest-unknown"],
		});
	});

	it.each([
		'duration="1" endNumber="2bad"/>',
		'><SegmentTimeline><S t="0" d="1" r="1"/><S t="3" d="1"/></SegmentTimeline></SegmentTemplate>',
		'><SegmentTimeline><S t="0" d="1" r="-1"/></SegmentTimeline></SegmentTemplate>',
		'><SegmentTimeline><S t="0" d="1" r="9007199254740991"/></SegmentTimeline></SegmentTemplate>',
		'><SegmentTimeline><S t="4" d="1" r="2"/></SegmentTimeline></SegmentTemplate>',
	])("does not recover unrestricted scores for unmappable DASH limits %s", async (template) => {
		const clip = clipOf(await dashFixture(template).capture(), "a");
		expect(clip.selection.timing.reasons).toContain("capture-dash-unmapped");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			comparable: false,
			disjoint: true,
			include: [false, false, false],
		});
		expect(liveAlignmentGrid(clip, 1, 3).activeRange).toEqual({
			start: 0,
			end: 0,
		});
	});

	it.each([
		'duration="1" endNumber="1"/>',
		'duration="1" presentationTimeOffset="2bad"/>',
		'duration="1" timescale="0"/>',
		'duration="1" timescale="2.3"/>',
		'><SegmentTimeline><S t="0" d="1" r="1"/></SegmentTimeline></SegmentTemplate>',
	])("withholds an unproven DASH segment range or clock %s", async (template) => {
		const t = dashFixture(template);
		const set = await t.capture();
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3)).toMatchObject({
			comparable: false,
			disjoint: false,
			include: [false, false, false],
			reasons: ["capture-manifest-unknown"],
		});
	});

	it.each([
		[
			'endNumber="2"><SegmentTimeline><S d="1" r="-1"/></SegmentTimeline></SegmentTemplate>',
			"",
		],
		[
			'><SegmentTimeline><S d="1" r="-1"/><S t="2" d="1"/></SegmentTimeline></SegmentTemplate>',
			"",
		],
		[
			'><SegmentTimeline><S d="1" r="-1"/></SegmentTimeline></SegmentTemplate>',
			'duration="PT2.5S"',
		],
	])("accepts explicitly bounded DASH repeats %s %s", async (template, period) => {
		const t = dashFixture(template, "", "", period);
		const set = await t.capture();
		expect(liveCaptureMask(clipOf(set, "a").selection, 1, 3).include).toEqual([
			true,
			true,
			!period,
		]);
	});

	it.each([
		true,
		false,
	])("excludes a fully gapped HLS selection even if its stored bytes exist (PTS known=%j)", async (known) => {
		const t = fixture("TS");
		t.data.set(
			"out/video_500000.m3u8",
			Buffer.from(
				"#EXTM3U\n" +
					[0, 1, 2].map((i) => `#EXTINF:1,\n#EXT-X-GAP\na/s${i}.ts\n`).join(""),
			),
		);
		if (!known) t.pts.set("a", [0, undefined, 2]);
		const set = await t.capture();
		for (const key of ["a", "b"])
			expect(liveCaptureMask(clipOf(set, key).selection, 1, 3)).toMatchObject({
				comparable: false,
				disjoint: true,
				include: [false, false, false],
			});
	});

	it.each([
		"unpublished",
		"rewind",
		"unknown-epoch",
		"partial-gap",
	])("does not recover known HLS exclusions from unplaced footage (%s)", async (mode) => {
		const t = fixture("TS");
		const gap = "#EXT-X-GAP\n";
		const playlist =
			mode === "unpublished"
				? [0, 1].map((i) => `#EXTINF:1,\n${gap}a/s${i}.ts\n`).join("")
				: "#EXTINF:1,\na/s0.ts\n" +
					(mode === "partial-gap" ? gap : "#EXT-X-DISCONTINUITY\n") +
					"#EXTINF:1,\na/s1.ts\n#EXTINF:1,\na/s2.ts\n";
		t.data.set("out/video_500000.m3u8", Buffer.from(`#EXTM3U\n${playlist}`));
		if (mode !== "unpublished")
			t.pts.set("a", mode === "rewind" ? [0, 1, 0] : [0, undefined, 2]);
		const set = await t.capture();
		for (const key of ["a", "b"]) {
			const clip = clipOf(set, key);
			expect(liveAlignmentGrid(clip, 10, 30).activeRange).toEqual({
				start: 0,
				end: 0,
			});
			expect(liveCaptureMask(clip.selection, 10, 30)).toMatchObject({
				comparable: false,
				disjoint: true,
			});
		}
	});
	it("keeps the full-window ratio in range after a fractional presentation clock shift", async () => {
		const t = fixture("TS", "HLS", ["a"]);
		const set = await t.capture();
		const clip = clipOf(set, "a");
		const timing = clip.selection.timing;
		timing.ptsStartSec = 0;
		timing.ptsEndSec = 10.2;
		sealCaptureTiming(
			set,
			new Map([["a", { epochs: new Map(), presentationShiftSec: 64 }]]),
		);
		expect(timing.retainedShare).toBe(1);
		expect(
			liveCaptureMask(clip.selection, 25, 255).include.every(Boolean),
		).toBe(true);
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
