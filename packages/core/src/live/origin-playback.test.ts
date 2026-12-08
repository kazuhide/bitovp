import { describe, expect, it } from "vitest";
import { liveOriginPlaybackSchema } from "./origin-playback";

describe("public live origin playback endpoints", () => {
	it.each([
		"http://public.example.com/master.m3u8",
		"https://name:password@public.example.com/master.m3u8",
		"https://view.example.com/stream.m3u8?X-Amz-Signature=test",
		"https://view.example.com/stream.m3u8#token",
		"https://127.0.0.1/manifest",
		"https://[::1]/manifest",
		"https://localhost/manifest",
		"//localhost/private",
		"data:application/mpegurl,content",
	])("rejects an unsuitable publisher or private URL %s", (url) => {
		expect(liveOriginPlaybackSchema.safeParse({ hls: url }).success).toBe(
			false,
		);
		expect(liveOriginPlaybackSchema.safeParse({ dash: url }).success).toBe(
			false,
		);
	});
	it("allows an extensionless CDN endpoint or neither protocol", () => {
		expect(
			liveOriginPlaybackSchema.parse({
				dash: "https://CDN.example.com/path/dash",
			}),
		).toEqual({ dash: "https://cdn.example.com/path/dash" });
		expect(liveOriginPlaybackSchema.parse({})).toEqual({});
	});
});
