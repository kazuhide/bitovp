import {
	compileExpectedArtefacts,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { parseHlsText } from "./adapters";
import { type EngineDeps, verifyArtefacts } from "./engine";

const credentialId = "00000000-0000-4000-8000-000000000010";
const destination = (path: string) => ({ outputKey: "origin", path });
const plan = encodingPlanSchema.parse({
	...base,
	renditions: base.renditions.filter(
		({ key }) => key === "a128" || key === "v360",
	),
	muxings: [
		{ kind: "FMP4", key: "video", streamKey: "v360", segmentLength: 4 },
		{
			kind: "PACKED_AUDIO",
			key: "audio",
			streamKey: "a128",
			segmentLength: 4,
			segmentNaming: "audio_%number%.aac",
		},
	],
	drm: [
		{
			kind: "AES",
			key: "video-aes",
			muxingKey: "video",
			method: "SAMPLE_AES",
			credentialId,
			keyFileUri: "video.key",
			destination: destination("out/secure/video/"),
		},
		{
			kind: "AES",
			key: "audio-aes",
			muxingKey: "audio",
			method: "AES_128",
			credentialId,
			keyFileUri: "audio.key",
			destination: destination("out/secure/audio/"),
		},
	],
	manifests: [
		{
			kind: "HLS",
			key: "hls",
			destination: destination("out/"),
			drmKind: "AES",
			videoMuxingKind: "FMP4",
			audioMuxingKind: "PACKED_AUDIO",
			mediaVersion: "HLS_V6",
		},
	],
});

const master = [
	"#EXTM3U",
	'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="HLS Audio Media",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio_128000.m3u8"',
	'#EXT-X-STREAM-INF:BANDWIDTH=428000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="audio",CLOSED-CAPTIONS=NONE',
	"video_300000.m3u8",
].join("\n");

function fixture(
	options: {
		videoKey?: string;
		audioKey?: string;
		videoMap?: string;
		schemeType?: string;
	} = {},
) {
	const videoKey =
		options.videoKey ??
		'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="secure/video/video.key"';
	const audioKey =
		options.audioKey ??
		'#EXT-X-KEY:METHOD=AES-128,URI="secure/audio/audio.key"';
	const objects = new Map([
		["out/stream.m3u8", master],
		[
			"out/video_300000.m3u8",
			[
				"#EXTM3U",
				"#EXT-X-VERSION:6",
				"#EXT-X-TARGETDURATION:4",
				videoKey,
				options.videoMap ?? '#EXT-X-MAP:URI="secure/video/init.mp4"',
				"#EXTINF:4,",
				"secure/video/segment_0.m4s",
				"#EXT-X-ENDLIST",
			].join("\n"),
		],
		[
			"out/audio_128000.m3u8",
			[
				"#EXTM3U",
				"#EXT-X-VERSION:6",
				"#EXT-X-TARGETDURATION:4",
				audioKey,
				"#EXTINF:4,",
				"secure/audio/audio_0.aac",
				"#EXT-X-ENDLIST",
			].join("\n"),
		],
		["out/secure/video/init.mp4", "sample-encrypted initialization fixture"],
		["out/secure/video/segment_0.m4s", "sample-encrypted segment fixture"],
		["out/secure/audio/audio_0.aac", "whole-segment ciphertext fixture"],
		["out/clear/init.mp4", "clear initialization fixture"],
	]);
	const probe = vi.fn(async () => {
		throw new Error("Protected samples must not be sent to the clear probe");
	});
	const fetchConcatenated = vi.fn();
	const fetchObject = vi.fn(async (_output: string, key: string) => key);
	const deps: EngineDeps = {
		listAll: async (_output, prefix) =>
			[...objects].flatMap(([key, fixture]) =>
				key.startsWith(prefix) ? [{ key, size: fixture.length }] : [],
			),
		readText: async (_output, key) => {
			const value = objects.get(key);
			if (value === undefined) throw new Error("Missing fixture");
			return value;
		},
		fetchObject,
		fetchConcatenated,
		probe,
		parseHls: parseHlsText,
		parseDash: vi.fn(),
		scanBoxes: async () => ({
			psshSystemIds: [],
			schemeType: options.schemeType ?? "cbcs",
			defaultIsProtected: true,
		}),
	};
	return { deps, probe, fetchObject, fetchConcatenated };
}

it("verifies the chosen key paths, media bindings and cbcs signaling without trying to decode protected media", async () => {
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const local = fixture();
	const report = await verifyArtefacts(
		compileExpectedArtefacts(plan),
		local.deps,
	);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:sample-aes",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:audio_128000-m3u8:aes-128",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "drm:video-aes:schm:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:video_300000-m3u8:media-decodes",
				verdict: "SKIP",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:audio_128000-m3u8:media-decodes",
				verdict: "SKIP",
			}),
		]),
	);
	expect(local.fetchObject.mock.calls).toEqual([
		["origin", "out/secure/video/init.mp4"],
	]);
	expect(local.probe).not.toHaveBeenCalled();
	expect(local.fetchConcatenated).not.toHaveBeenCalled();
});

it.each([
	[{ videoKey: "" }, "manifest:hls:child:video_300000-m3u8:sample-aes"],
	[
		{
			videoKey:
				'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="secure/audio/video.key?token=redact-me"',
		},
		"manifest:hls:child:video_300000-m3u8:sample-aes",
	],
	[
		{ audioKey: '#EXT-X-KEY:METHOD=AES-128,URI="secure/audio/wrong.key"' },
		"manifest:hls:child:audio_128000-m3u8:aes-128",
	],
	[{ videoMap: "" }, "manifest:hls:child:video_300000-m3u8:aes-segment-target"],
	[
		{ videoMap: '#EXT-X-MAP:URI="clear/init.mp4"' },
		"manifest:hls:child:video_300000-m3u8:aes-segment-target",
	],
	[{ schemeType: "cenc" }, "drm:video-aes:schm:origin"],
] as const)("fails an incorrect encrypted stream association (%j)", async (options, id) => {
	const local = fixture(options);
	const report = await verifyArtefacts(
		compileExpectedArtefacts(plan),
		local.deps,
	);
	expect(report.checks).toContainEqual(
		expect.objectContaining({ id, verdict: "FAIL" }),
	);
	expect(JSON.stringify(report)).not.toContain("redact-me");
	expect(local.probe).not.toHaveBeenCalled();
});
