import { beforeEach, describe, expect, it, vi } from "vitest";
import { liveAlignmentGrid, liveCaptureMask } from "./live-capture";
import { clipOf, fixture, NOW } from "./live-capture-set.fixture";

const attempt = { runStartedAt: NOW - 50_000, connectedAt: NOW - 10_000 };
const hlsKey = "out/video_500000.m3u8";
const utc = new Date(attempt.connectedAt).toISOString();

function datedHls(clock = utc, keys = ["a"]) {
	const t = fixture("FMP4", "HLS", keys);
	for (const [key, bytes] of t.data) {
		if (key.endsWith(".m3u8"))
			t.data.set(
				key,
				Buffer.from(
					bytes
						.toString()
						.replace("#EXTINF:", `#EXT-X-PROGRAM-DATE-TIME:${clock}\n#EXTINF:`),
				),
			);
	}
	return t;
}

function mpd(media = "", init = "") {
	return Buffer.from(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${utc}">
		<Period id="1" start="PT0S"><AdaptationSet mimeType="video/mp4">
		<SegmentTemplate media="$RepresentationID$/s$Number$.m4s${media}" initialization="$RepresentationID$/init.mp4${init}" startNumber="0" duration="1"/>
		<Representation id="a" bandwidth="500000"/></AdaptationSet></Period></MPD>`);
}

describe("Live publication evidence", () => {
	beforeEach(() => {
		const now = vi.spyOn(Date, "now").mockReturnValue(NOW);
		return () => now.mockRestore();
	});

	it.each([
		["out/a/init.mp4", hlsKey],
		["out/a/s1.m4s", "out/video_1000000.m3u8"],
	])("rejects a replacement of %s while reading the snapshot %s", async (key, playlist) => {
		const t = datedHls(utc, ["a", "b"]);
		t.hooks.get = (current) => {
			if (current === playlist) t.versions.set(key, "replacement");
		};
		const set = await t.capture(attempt);
		expect(set.get("a")).toBeInstanceOf(Error);
		expect(clipOf(set, "b").selection.timing.comparable).toBe(false);
	});

	it("rechecks the clip when a segment changes during the presentation probe", async () => {
		const t = datedHls();
		const probe = t.deps.probe;
		if (!probe) throw Error("Missing fixture probe");
		t.deps.probe = {
			...probe,
			runner: {
				run: (...args) => {
					t.versions.set("out/a/s0.m4s", "replacement");
					return probe.runner.run(...args);
				},
			},
		};
		expect((await t.capture(attempt)).get("a")).toBeInstanceOf(Error);
	});

	it("accepts a rolling playlist once its named snapshot has been pinned", async () => {
		const t = datedHls();
		t.hooks.get = (current) => {
			if (current === hlsKey) t.versions.set(current, "next");
		};
		expect(
			clipOf(await t.capture(attempt), "a").selection.timing.comparable,
		).toBe(true);
	});

	it.each([
		["2026-06-18T20:59:50.000+0900", true],
		["2026-06-18T04:59:50.000-0700", true],
		["2026-06-18T11:59:50.000+0000", true],
		["2026-06-18T20:59:50.000+09:00", true],
		["2026-06-18T20:59:50.000+0960", false],
		["2026-06-18T20:59:50.000900+0900", false],
		["2026-06-18T11:59:50.000", false],
	] as const)("checks the explicit HLS program offset %s", async (clock, valid) => {
		const t = datedHls(clock);
		const clip = clipOf(await t.capture(attempt), "a");
		if (valid)
			expect(clip.selection.timing.programOriginMs).toBe(attempt.connectedAt);
		expect(liveCaptureMask(clip.selection, 1, 3).comparable).toBe(valid);
	});

	it.each([
		["s1.m4s", "versionId=old", false],
		["init.mp4", "versionid=old", false],
		["s1.m4s", "v%65rsionId=old", false],
		["s1.m4s", "versionId=frozen&versionId=other", false],
		["s1.m4s", "versionid=frozen&VersionId=frozen", false],
		["s1.m4s", "generation=55", false],
		["s1.m4s", "partNumber=2", false],
		["init.mp4", "versionId=frozen&part%4eumber=1", false],
		["s1.m4s", "uploadId=U&x-id=ListParts", false],
		["init.mp4", "uploadId=U&x-id=ListParts", false],
		["init.mp4", "versionId=frozen&Up%6CoAdID=U", false],
		["s1.m4s", "tagging&versionId=frozen", false],
		["init.mp4", "acl=&X-Amz-Signature=token", false],
		["s1.m4s", "comp=blocklist&sig=token", false],
		["init.mp4", "comp=tags", false],
		["s1.m4s", "restype=account&comp=properties", false],
		["init.mp4", "versionid=frozen&comp=properties&restype=account", false],
		["s1.m4s", "restype=container", false],
		["init.mp4", "sv=2024-11-04&Re%73Type=account&sig=token", false],
		["s1.m4s", "c%6Fmp=properties&CoMp=", false],
		["init.mp4", "comp=video", false],
		["s1.m4s", "restype", false],
		["init.mp4", "comp=", false],
		["init.mp4", "snapshot=frozen", false],
		["s1.m4s", "versionId=", false],
		["s1.m4s", "x-id=GetObject&X-Amz-Signature=token", true],
		["init.mp4", "part=1&component=video&token=uploadId%3DU", true],
		["s1.m4s", "sv=2024-11-04&sr=b&sp=r&timeout=60&sig=a%2Bb%3D", true],
		["init.mp4", "versionid=frozen&sr=bv&sig=comp%3Dproperties", true],
		["s1.m4s", "versionId=frozen&signature=token", true],
		["init.mp4", "versionid=froz%65n", true],
		["s1.m4s", "signature=token#versionId=ignored", true],
	] as const)("compares HLS %s?%s against the captured version", async (name, query, valid) => {
		const t = datedHls("2026-06-18T20:59:50.000+0900");
		const playlist = t.data.get(hlsKey)?.toString() ?? "";
		t.data.set(hlsKey, Buffer.from(playlist.replace(name, `${name}?${query}`)));
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			comparable: valid,
			disjoint: !valid,
		});
		expect(liveAlignmentGrid(clip, 1, 3).activeRange.end).toBe(valid ? 3 : 0);
		expect(JSON.stringify(clip.selection)).not.toContain(query);
	});

	it.each([
		["55", true],
		["56", false],
	] as const)("compares the HLS generation with the pinned GCS generation %s", async (selector, valid) => {
		const t = datedHls();
		const head = t.browser.headObject;
		if (!head) throw Error("Missing fixture HEAD");
		t.browser.headObject = async (input) => {
			const row = await head(input);
			return row ? { ...row, versionId: undefined, generation: "55" } : row;
		};
		const playlist = t.data.get(hlsKey)?.toString() ?? "";
		t.data.set(
			hlsKey,
			Buffer.from(playlist.replace("s1.m4s", `s1.m4s?generation=${selector}`)),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3).comparable).toBe(valid);
	});

	it.each([
		"s1.m4s",
		"init.mp4",
	])("withholds an unresolved HLS variable on %s", async (name) => {
		const t = datedHls();
		const playlist = t.data.get(hlsKey)?.toString() ?? "";
		t.data.set(
			hlsKey,
			Buffer.from(
				playlist
					.replace(
						"#EXTM3U",
						'#EXTM3U\n#EXT-X-DEFINE:NAME="v",VALUE="versionId=old"',
					)
					.replace(name, `${name}?{$v}`),
			),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		expect(clip.selection.timing.reasons).toContain("capture-hls-unmapped");
		expect(liveCaptureMask(clip.selection, 1, 3).disjoint).toBe(true);
	});
	it("checks a renewed MAP selector even when the initialization key stays unchanged", async () => {
		const t = datedHls();
		const playlist = t.data.get(hlsKey)?.toString() ?? "";
		t.data.set(
			hlsKey,
			Buffer.from(
				playlist
					.replace("init.mp4", "init.mp4?versionid=old")
					.replace(
						"a/s0.m4s",
						'a/s0.m4s\n#EXT-X-MAP:URI="a/init.mp4?versionid=frozen"',
					),
			),
		);
		const clip = clipOf(await t.capture(attempt), "a");
		expect(clip.selection.timing.reasons).toContain("capture-hls-unmapped");
		expect(liveCaptureMask(clip.selection, 1, 3).disjoint).toBe(true);
	});

	it("cannot override a stale HLS initialization selector with a valid DASH clock", async () => {
		const t = datedHls();
		const playlist = t.data.get(hlsKey)?.toString() ?? "";
		t.data.set(
			hlsKey,
			Buffer.from(playlist.replace("init.mp4", "init.mp4?versionId=old")),
		);
		const dash = fixture("FMP4", "DASH", ["a"]).plan.liveManifests[0];
		if (!dash) throw Error("Missing fixture DASH");
		t.plan.liveManifests.push({ ...dash, key: "sibling" });
		t.data.set("out/stream.mpd", mpd());
		const clip = clipOf(await t.capture(attempt), "a");
		expect(clip.selection.timing.reasons).toContain("capture-hls-unmapped");
		expect(liveCaptureMask(clip.selection, 1, 3).disjoint).toBe(true);
	});

	it.each([
		["?versionId=old", "", false],
		["?partNumber=2", "", false],
		["?uploadId=U&amp;x-id=ListParts", "", false],
		["", "?uploadId=U", false],
		["?comp=properties&amp;restype=account", "", false],
		["", "?comp=properties&amp;restype=account", false],
		["?sv=2024-11-04&amp;sr=b&amp;sp=r&amp;sig=token", "", true],
		["", "?versionId=frozen&amp;partNumber=1", false],
		["", "?versionId=old", false],
		["?signature=token&amp;generation=99", "", false],
		["?signature=token&amp;versionId=frozen", "?versionId=frozen", true],
		["?token=signature", "", true],
	] as const)("checks DASH media %s and initialization %s after resolving the template", async (media, init, valid) => {
		const t = fixture("FMP4", "DASH", ["a"]);
		t.data.set("out/stream.mpd", mpd(media, init));
		const clip = clipOf(await t.capture(attempt), "a");
		expect(liveCaptureMask(clip.selection, 1, 3)).toMatchObject({
			comparable: valid,
			disjoint: !valid,
		});
		expect(liveAlignmentGrid(clip, 1, 3).activeRange.end).toBe(valid ? 3 : 0);
	});
});
