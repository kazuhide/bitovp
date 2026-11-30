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
const alternateVideoMedia = {
	type: "VIDEO",
	groupId: "alternate",
	name: "Alternate",
	uri: "alternate.m3u8",
	muxingKey: "video",
} as const;

function fixture(
	options: {
		videoKey?: string;
		audioKey?: string;
		videoMap?: string;
		schemeType?: string;
		audioVariant?: boolean;
		audioPlaylistUri?: string;
		alternateVideo?: boolean;
		alternateVideoUri?: string;
		extraVideoUri?: string;
		advertisesVideo?: boolean;
		audioVideoGroup?: string;
		audioVariantBandwidth?: number;
		audioOnly?: boolean;
		keySize?: { video: number; audio: number };
	} = {},
) {
	const videoKey =
		options.videoKey ??
		'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="secure/video/video.key"';
	const audioKey =
		options.audioKey ??
		'#EXT-X-KEY:METHOD=AES-128,URI="secure/audio/audio.key"';
	const alternate = `#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="alternate",NAME="Alternate",URI="${options.alternateVideoUri ?? "alternate.m3u8"}"`;
	const extraVideo = options.extraVideoUri
		? `\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="alternate",NAME="Extra",URI="${options.extraVideoUri}"`
		: "";
	const videoMetadata = options.alternateVideo || options.advertisesVideo;
	const bandwidth =
		options.audioVariantBandwidth ?? (options.alternateVideo ? 428000 : 128000);
	const variantAttributes = [
		`BANDWIDTH=${bandwidth}`,
		...(videoMetadata ? ["RESOLUTION=640x360"] : []),
		`CODECS="mp4a.40.2${videoMetadata ? ",avc1.64001e" : ""}"`,
		'AUDIO="audio"',
		...(options.audioVideoGroup ||
		options.alternateVideo ||
		options.alternateVideoUri
			? [`VIDEO="${options.audioVideoGroup ?? "alternate"}"`]
			: []),
	];
	const audioPlaylistUri = options.audioPlaylistUri ?? "audio_128000.m3u8";
	const audioVariant = `#EXT-X-STREAM-INF:${variantAttributes.join(",")}\n${audioPlaylistUri}`;
	const masterWithAudio = master.replace("audio_128000.m3u8", audioPlaylistUri);
	const masterLines = options.audioOnly
		? masterWithAudio.split("\n").slice(0, 2).join("\n")
		: options.alternateVideo || options.alternateVideoUri
			? `${masterWithAudio}\n${alternate}${extraVideo}`
			: masterWithAudio;
	const objects = new Map([
		[
			"out/stream.m3u8",
			options.audioVariant || options.audioOnly
				? `${masterLines}\n${audioVariant}`
				: masterLines,
		],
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
	const videoPlaylist = objects.get("out/video_300000.m3u8");
	if (options.alternateVideo && videoPlaylist)
		objects.set("out/alternate.m3u8", videoPlaylist);
	const keySizes = options.keySize ?? { video: 16, audio: 16 };
	for (const [track, size] of Object.entries(keySizes)) {
		if (size > 0)
			objects.set(`out/secure/${track}/${track}.key`, ".".repeat(size));
	}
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
				id: "manifest:hls:child:video_300000-m3u8:aes-key-object",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "manifest:hls:child:audio_128000-m3u8:aes-key-object",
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
	{ name: "audio alone" },
	{ name: "valid alternate video", alternateVideo: true },
	{
		name: "advertised video with no alternate group",
		advertisesVideo: true,
		failure: "video-group",
	},
	{
		name: "advertised video with a missing group reference",
		advertisesVideo: true,
		audioVideoGroup: "missing",
		failure: "video-group",
	},
	{
		name: "a video group pointing at its own audio playlist",
		advertisesVideo: true,
		alternateVideoUri: "audio_128000.m3u8",
		failure: "video-group",
	},
	{
		name: "an unplanned group aliasing the audio object",
		advertisesVideo: true,
		alternateVideoUri: "./audio_128000.m3u8",
		failure: "video-group",
	},
	{
		name: "a configured video group carrying an unplanned audio member",
		alternateVideo: true,
		extraVideoUri: "audio_128000.m3u8",
		audioVariantBandwidth: 128000,
		failure: "video-group",
	},
	{
		name: "bandwidth below the audio bitrate",
		alternateVideo: true,
		audioVariantBandwidth: 1,
		failure: "bandwidth",
	},
])("verifies Packed Audio alongside fMP4 video for $name", async ({
	alternateVideo,
	alternateVideoUri,
	extraVideoUri,
	advertisesVideo,
	audioVideoGroup,
	audioVariantBandwidth,
	failure,
}) => {
	const mixed = encodingPlanSchema.parse({
		...plan,
		manifests: [
			{
				...plan.manifests[0],
				audioVariantStreams: true,
				...(alternateVideo
					? {
							detailed: {
								additionalMedia: [alternateVideoMedia],
							},
						}
					: {}),
			},
		],
	});
	expect(validatePlan(mixed).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const local = fixture({
		audioVariant: true,
		alternateVideo,
		alternateVideoUri,
		extraVideoUri,
		advertisesVideo,
		audioVideoGroup,
		audioVariantBandwidth,
	});
	const report = await verifyArtefacts(
		compileExpectedArtefacts(mixed),
		local.deps,
	);
	expect(
		report.checks
			.filter(({ verdict }) => verdict === "FAIL")
			.map(({ id }) => id),
	).toEqual(failure ? [`manifest:hls:variant:a128:${failure}`] : []);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "manifest:hls:child:video_300000-m3u8:map",
			verdict: "PASS",
		}),
	);
	expect(
		report.checks.some(
			({ id }) => id === "manifest:hls:child:audio_128000-m3u8:map",
		),
	).toBe(false);
});

it.each([
	["%61lternate.m3u8", "FAIL"],
	["%61udio_128000.m3u8", "PASS"],
])("checks alternate video against the resolved audio object for %s", async (audioPlaylistUri, verdict) => {
	const clear = encodingPlanSchema.parse({
		...plan,
		muxings: plan.muxings.map((muxing) => ({
			...muxing,
			destination: destination(`out/secure/${muxing.key}/`),
		})),
		drm: [],
		manifests: [
			{
				...plan.manifests[0],
				drmKind: undefined,
				audioVariantStreams: true,
				audioMediaUri: audioPlaylistUri,
				detailed: { additionalMedia: [alternateVideoMedia] },
			},
		],
	});
	const { deps } = fixture({
		audioVariant: true,
		alternateVideo: true,
		audioPlaylistUri,
		videoKey: "",
		audioKey: "",
		keySize: { video: 0, audio: 0 },
	});
	deps.fetchConcatenated = async (_output, keys) => keys.join(",");
	deps.probe = async (path) =>
		path.includes("/video/")
			? {
					videoCodec: "h264",
					width: 640,
					height: 360,
					fps: 30,
					durationSec: 4,
				}
			: {
					audioCodec: "aac",
					audioProfile: "LC",
					audioChannels: 2,
					audioSampleRate: 48000,
					durationSec: 4,
					videoAbsent: true,
				};
	// Old jobs can reach QC even when the current plan editor rejects the alias.
	const { checks } = await verifyArtefacts(
		compileExpectedArtefacts(clear),
		deps,
	);
	expect(
		checks.find(({ id }) => id === "manifest:hls:variant:a128:video-group")
			?.verdict,
	).toBe(verdict);
	if (verdict === "PASS")
		expect(checks.filter((check) => check.verdict === "FAIL")).toEqual([]);
});

it.each([
	["", "PASS"],
	['#EXT-X-KEY:METHOD=AES-128,URI="secure/audio/audio.key"', "FAIL"],
	[
		'#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://fixture-only"',
		"FAIL",
	],
	[
		'#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://fixture-only"\n#EXT-X-KEY:METHOD=NONE',
		"PASS",
	],
] as const)("checks clear Packed Audio segments for unexpected encryption signaling (%s)", async (audioKey, verdict) => {
	const clear = encodingPlanSchema.parse({
		...plan,
		renditions: plan.renditions.filter(({ key }) => key === "a128"),
		muxings: [
			{ ...plan.muxings[1], destination: destination("out/secure/audio/") },
		],
		drm: [],
		manifests: [
			{
				...plan.manifests[0],
				drmKind: undefined,
				videoMuxingKind: undefined,
				audioVariantStreams: true,
			},
		],
	});
	expect(validatePlan(clear).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const { deps } = fixture({ audioOnly: true, audioKey });
	deps.fetchConcatenated = async () => "clear-media-fixture";
	deps.probe = async () => ({
		audioCodec: "aac",
		audioProfile: "LC",
		audioChannels: 2,
		audioSampleRate: 48000,
		audioBitrateBps: 128000,
		durationSec: 4,
		videoAbsent: true,
	});
	const { checks } = await verifyArtefacts(
		compileExpectedArtefacts(clear),
		deps,
	);
	expect(checks).toContainEqual(
		expect.objectContaining({
			id: "manifest:hls:child:audio_128000-m3u8:clear-packed-audio",
			verdict,
		}),
	);
	expect(checks).toContainEqual(
		expect.objectContaining({
			id: "manifest:hls:child:audio_128000-m3u8:media-decodes",
			verdict: "PASS",
		}),
	);
});

it.each([
	[
		{ keySize: { video: 0, audio: 16 } },
		"manifest:hls:child:video_300000-m3u8:aes-key-object",
	],
	[
		{ keySize: { video: 16, audio: 24 } },
		"manifest:hls:child:audio_128000-m3u8:aes-key-object",
	],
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
