import { describe, expect, it } from "vitest";
import { liveOriginPlaybackSchema } from "./origin-playback";

describe("public live origin playback endpoints", () => {
	it.each([
		"http://public.example.com/master.m3u8",
		"https://name:password@public.example.com/master.m3u8",
		"https://view.example.com/stream.m3u8?X-Amz-Signature=test",
		"https://view.example.com/stream.m3u8#token",
		"https://publish.example.com/ingest/test-publishing-token-0123456789abcd",
		"https://publish.example.com:8443/ingest/test-publishing-token-0123456789abcd/Streams(video-1500K)",
		"https://publish.example.com/route/..//INGEST/%74est-publishing-token-0123456789abcd",
		"https://publish.example.com/route%2F..%2Fingest%2Ftest-publishing-token-0123456789abcd",
		"https://publish.example.com/%2569ngest%255ctest-publishing-token-0123456789abcd",
		"https://example-1.ingest.mediapackagev2.ap-northeast-1.amazonaws.com:8443/in/v1/group/1/channel/",
		"https://example-1.ingest.mediapackagev2.cn-north-1.amazonaws.com.cn./%69n%2Fv1/group/1/channel/",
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
	it.each([
		"hls",
		"dash",
	] as const)("round-trips %s URLs at the serialized length limit", (protocol) => {
		const unicodePrefix = "https://配信.example.com/映像/";
		const normalizedPrefix = new URL(unicodePrefix).href;
		const suffix = "a".repeat(2048 - normalizedPrefix.length);
		const url = unicodePrefix + suffix;
		const result = liveOriginPlaybackSchema.parse({ [protocol]: url });
		expect(result[protocol]).toBe(normalizedPrefix + suffix);
		expect(liveOriginPlaybackSchema.parse(result)).toEqual(result);
		expect(
			liveOriginPlaybackSchema.safeParse({
				[protocol]: `${url}a`,
			}).success,
		).toBe(false);
	});

	it("allows an extensionless CDN endpoint or neither protocol", () => {
		expect(
			liveOriginPlaybackSchema.parse({
				dash: "https://CDN.example.com/path/dash",
			}),
		).toEqual({ dash: "https://cdn.example.com/path/dash" });
		for (const hls of [
			"https://cdn.example.com:8443/shows/ingest/manifest",
			"https://cdn.example.com/ingestion/manifest",
			"https://cdn.example.com/ingest/concert/master.m3u8",
			"https://cdn.example.com/in/v1/episode",
			"https://event.egress.mediapackagev2.ap-northeast-1.amazonaws.com/out/v1/group/channel/endpoint/index.m3u8",
			"https://cdn.example.com/%E6%98%A0%E5%83%8F/100%25",
		]) {
			expect(liveOriginPlaybackSchema.parse({ hls })).toEqual({ hls });
		}
		expect(liveOriginPlaybackSchema.parse({})).toEqual({});
	});
});
