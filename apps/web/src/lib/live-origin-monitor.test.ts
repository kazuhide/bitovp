import { afterEach, describe, expect, it, vi } from "vitest";
import { readLiveOrigin, updateOriginReadings } from "./live-origin-monitor";

const base = "https://media.example/live/";
const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Alternative",URI="alt.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Commentary, ENG",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="a"
video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=750000
low.m3u8`;
function media(seq: number, count: number) {
	return (
		`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${seq}\n` +
		Array.from(
			{ length: count },
			(_, i) => `#EXTINF:2,\ns${seq + i}.m4s\n`,
		).join("")
	);
}
function observe(kind: "HLS" | "DASH" = "HLS") {
	return readLiveOrigin(
		base + (kind === "HLS" ? "live.m3u8" : "live.mpd"),
		kind,
		new AbortController().signal,
	);
}
afterEach(() => vi.unstubAllGlobals());

describe("origin manifest observations", () => {
	it("samples the first variant and its default audio independently, without ever reading media segments", async () => {
		const files: Record<string, string> = {
			"live.m3u8": master,
			"audio.m3u8": media(5, 2),
			"video.m3u8": media(1, 3),
		};
		const fetcher = vi.fn(
			async (url: string) =>
				new Response(files[url.slice(base.length)], {
					status: files[url.slice(base.length)] ? 200 : 404,
				}),
		);
		vi.stubGlobal("fetch", fetcher);
		let state = updateOriginReadings([], await observe(), 100);
		expect(state.map((r) => [r.target, r.position, r.advancedAt])).toEqual([
			["variant", 3, null],
			["audio", 6, null],
		]);
		files["video.m3u8"] = media(1, 4);
		state = updateOriginReadings(state, await observe(), 200);
		expect(state.map((r) => r.advancedAt)).toEqual([200, null]);
		expect(state[1]?.unchangedSince).toBe(100);
		delete files["video.m3u8"];
		state = updateOriginReadings(state, await observe(), 300);
		expect(state[0]).toMatchObject({ failure: 404, advancedAt: null });
		expect(state[1]).toMatchObject({ position: 6, advancedAt: null });
		expect(new Set(fetcher.mock.calls.map(([url]) => url))).toEqual(
			new Set(
				["live.m3u8", "video.m3u8", "audio.m3u8"].map((path) => base + path),
			),
		);
		expect(fetcher).toHaveBeenCalledWith(
			`${base}live.m3u8`,
			expect.objectContaining({
				credentials: "omit",
				redirect: "error",
				referrerPolicy: "no-referrer",
			}),
		);
	});
	it("rejects query parameters on an anonymous check root and retains query URLs in a configured check", async () => {
		const signedRoot = `${base}live.m3u8?X-Amz-Signature=root-fixture`;
		const signedChild = `${base}video.m3u8?X-Amz-Signature=child-fixture`;
		const fetcher = vi.fn(
			async (url: string) =>
				new Response(
					url === signedRoot
						? master.replace("video.m3u8", signedChild)
						: media(1, 2),
				),
		);
		vi.stubGlobal("fetch", fetcher);
		const { signal } = new AbortController();
		expect(
			await readLiveOrigin(signedRoot, "HLS", signal, {
				requireQueryless: true,
			}),
		).toMatchObject([{ target: "hls", failure: "unreadable" }]);
		expect(fetcher).not.toHaveBeenCalled();

		expect((await readLiveOrigin(signedRoot, "HLS", signal))[0]).toMatchObject({
			target: "variant",
			position: 2,
		});
		expect(fetcher).toHaveBeenCalledWith(signedRoot, expect.anything());
		expect(fetcher).toHaveBeenCalledWith(signedChild, expect.anything());
	});

	it("refuses cross-host variants, oversized bodies and non-manifest responses", async () => {
		const fetcher = vi.fn(
			async () =>
				new Response(
					master
						.replace("video.m3u8", "https://other.example/a.m3u8")
						.replace('URI="audio.m3u8"', 'URI="https://other.example/b.m3u8"'),
				),
		);
		vi.stubGlobal("fetch", fetcher);
		expect((await observe()).map((r) => r.failure)).toEqual([
			"unreadable",
			"unreadable",
		]);
		expect(fetcher).toHaveBeenCalledTimes(1);
		fetcher.mockResolvedValueOnce(new Response("x".repeat(512 * 1024 + 1)));
		expect((await observe())[0]?.failure).toBe("unreadable");
		fetcher.mockResolvedValueOnce(new Response("<html>Log in</html>"));
		expect((await observe())[0]?.failure).toBe("unreadable");
	});
	it("distinguishes a dynamic MPD publication advance, the first snapshot, and a static MPD", async () => {
		const mpd = (stamp: string, type: string) =>
			new Response(
				`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="${type}" publishTime="2026-01-01T00:00:${stamp}Z"><Period/></MPD>`,
			);
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(mpd("00", "dynamic"))
				.mockResolvedValueOnce(mpd("00", "dynamic"))
				.mockResolvedValueOnce(mpd("02", "dynamic"))
				.mockResolvedValueOnce(mpd("03", "static"))
				.mockResolvedValueOnce(new Response("<MPD/>")),
		);
		let state = updateOriginReadings([], await observe("DASH"), 100);
		expect(state[0]?.advancedAt).toBeNull();
		state = updateOriginReadings(state, await observe("DASH"), 200);
		expect(state[0]?.advancedAt).toBeNull();
		state = updateOriginReadings(state, await observe("DASH"), 300);
		expect(state[0]?.advancedAt).toBe(300);
		expect(
			updateOriginReadings(state, await observe("DASH"), 400)[0],
		).toMatchObject({ ended: true, advancedAt: null });
		expect((await observe("DASH"))[0]?.failure).toBe("unreadable");
	});
	it("clears old progress after a rewind, an ENDLIST, or a rendition replacement", async () => {
		const sample = { target: "variant", resource: "a", position: 5 } as const;
		const state = updateOriginReadings(
			[
				{
					...sample,
					position: 4,
					advancedAt: null,
					unchangedSince: null,
					observedAt: 100,
				},
			],
			[sample],
			200,
		);
		expect(state[0]?.advancedAt).toBe(200);
		for (const changed of [
			{ ...sample, position: 2 },
			{ ...sample, ended: true },
			{ ...sample, resource: "b", position: 7 },
		]) {
			expect(
				updateOriginReadings(state, [changed], 300)[0]?.advancedAt,
			).toBeNull();
		}
	});
});
