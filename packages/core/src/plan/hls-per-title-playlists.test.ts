import { expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { encodingPlanSchema } from "./schema";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const scenarios = [
	{ placement: "shared", writer: "clear-ts", conflict: true },
	{ placement: "shared", writer: "clear-fmp4", conflict: true },
	{ placement: "shared", writer: "one-master", conflict: true },
	{ placement: "alias", writer: "clear-ts", conflict: true },
	{ placement: "mirror", writer: "clear-ts", conflict: true },
	{ placement: "folder", writer: "clear-ts", conflict: false },
	{ placement: "distinct", writer: "clear-ts", conflict: false },
	{ placement: "alias", writer: "same", conflict: false },
	{ placement: "alias", writer: "audio-language", conflict: false },
	{ placement: "alias", writer: "master-version", conflict: false },
	{ placement: "alias", writer: "default-segment-start", conflict: false },
	{ placement: "alias", writer: "different-media-version", conflict: true },
	{ placement: "alias", writer: "different-segment-range", conflict: true },
] as const;

it.each(
	scenarios,
)("checks the $writer Per-Title writer against AES on $placement storage", ({
	placement,
	writer,
	conflict,
}) => {
	const base = loadPlan("fixed-bitrate-hls-on-aws");
	const primary = base.outputs[0];
	if (primary?.kind !== "S3") throw new Error("Missing S3 output fixture");
	const usesPrimary = placement === "shared" || placement === "folder";
	const secondary = {
		...primary,
		key: "secondary",
		bucket: placement === "alias" ? primary.bucket : "distinct-bucket",
	};
	const mirror = { ...primary, key: "mirror", bucket: "shared-mirror-bucket" };
	const oneMaster = writer === "one-master";
	const reusesTs =
		writer === "same" ||
		writer === "audio-language" ||
		writer === "master-version" ||
		writer === "default-segment-start";
	const sameTs =
		reusesTs ||
		writer === "different-media-version" ||
		writer === "different-segment-range";
	const secondDrm = oneMaster || sameTs;
	const fmp4 = oneMaster || writer === "clear-fmp4";
	const startSegmentNumber =
		writer === "default-segment-start"
			? 0
			: writer === "different-segment-range"
				? 2
				: undefined;
	const second = {
		outputKey: usesPrimary ? primary.key : secondary.key,
		path: placement === "folder" ? "job/other/" : "./job",
	};
	const plan = encodingPlanSchema.parse({
		...base,
		outputs: [
			primary,
			...(usesPrimary ? [] : [secondary]),
			...(placement === "mirror" ? [mirror] : []),
		],
		deliveryMirrors:
			placement === "mirror" ? [{ outputKey: mirror.key }] : undefined,
		renditions: [
			{
				...base.renditions[0],
				height: null,
				bitrate: null,
				mode: "PER_TITLE_TEMPLATE",
			},
			base.renditions[2],
		],
		muxings: [
			{
				key: "video-ts",
				kind: "TS",
				streamKey: "v360",
				additionalStreamKeys: ["a128"],
				segmentLength: 6,
				segmentNaming: "seg_%number%.ts",
				destination: { ...second, path: "job/clear/{bitrate}/" },
			},
			...(fmp4
				? [
						{
							key: "video-fmp4",
							kind: "FMP4",
							streamKey: "v360",
							segmentLength: 6,
							segmentNaming: "seg_%number%.m4s",
							initSegmentName: "init.mp4",
							destination: { ...second, path: "job/fmp4/{bitrate}/" },
						},
						{
							...base.muxings[2],
							destination: { ...second, path: "job/fmp4/audio/" },
						},
					]
				: []),
		],
		drm: [
			{
				key: "encrypted-ts",
				kind: "AES",
				method: "AES_128",
				muxingKey: "video-ts",
				credentialId: "00000000-0000-4000-8000-000000000010",
				keyFileUri: "content.key",
				destination: {
					outputKey: primary.key,
					path: "job/encrypted/{bitrate}/",
				},
			},
			...(oneMaster
				? [
						{
							key: "aes2",
							kind: "AES",
							method: "SAMPLE_AES",
							muxingKey: "video-fmp4",
							credentialId: "00000000-0000-4000-8000-000000000011",
							keyFileUri: "fmp4.key",
							destination: {
								outputKey: primary.key,
								path: "job/aes2/{bitrate}/",
							},
						},
						{
							key: "encrypted-audio",
							kind: "AES",
							method: "SAMPLE_AES",
							muxingKey: "a128",
							credentialId: "00000000-0000-4000-8000-000000000012",
							keyFileUri: "audio.key",
							destination: {
								outputKey: primary.key,
								path: "job/encrypted-audio/",
							},
						},
					]
				: []),
		],
		manifests: [
			{
				key: "aes",
				kind: "HLS",
				manifestName: "aes.m3u8",
				videoMuxingKind: oneMaster ? undefined : "TS",
				audioMuxingKind: oneMaster ? "FMP4" : "TS",
				drmKind: "AES",
				mediaVersion: "HLS_V4",
				perTitleVariantUri: fmp4 ? "CODEC_BITRATE" : "AVG_BITRATE",
				destination: { outputKey: primary.key, path: "job/" },
			},
			...(!oneMaster
				? [
						{
							key: "another",
							kind: "HLS",
							manifestName: "another.m3u8",
							videoMuxingKind: sameTs ? undefined : fmp4 ? "FMP4" : "TS",
							audioMuxingKind: fmp4 ? "FMP4" : "TS",
							audioLanguage: writer === "audio-language" ? "ja" : "en",
							masterVersion: writer === "master-version" ? "HLS_V8" : undefined,
							drmKind: secondDrm ? "AES" : undefined,
							mediaVersion:
								writer === "different-media-version" || fmp4
									? "HLS_V6"
									: "HLS_V4",
							perTitleVariantUri: fmp4 ? "CODEC_BITRATE" : "AVG_BITRATE",
							destination: sameTs ? { ...second, path: "job" } : second,
							...(startSegmentNumber !== undefined
								? { detailed: { streams: { startSegmentNumber } } }
								: {}),
						},
					]
				: []),
		],
		generation: { timing: "POST_ENCODING" },
		perTitle: { h264Configuration: { autoRepresentations: {} } },
	});
	const bitrateToken = fmp4 ? "{codecBitrate}" : "{avgBitrate}";
	const operations = compilePlan(plan);
	const expansions = operations.filter(
		({ kind }) => kind === "CREATE_HLS_PER_TITLE_VARIANTS",
	);
	if (reusesTs) {
		expect(
			operations.some(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA"),
		).toBe(false);
		const [left, right] = expansions.map(
			({
				payload: { stripBase: _base, startSegmentNumber = 0, ...payload },
			}) => ({ ...payload, startSegmentNumber }),
		);
		expect(left).toEqual(right);
	}
	expect(
		expansions.map(({ payload }) => [
			payload.muxingKind,
			String(payload.uriTemplate).replace(bitrateToken, "400000"),
			payload.drm,
		]),
	).toEqual([
		["TS", "video_400000.m3u8", { kind: "AES" }],
		[
			fmp4 ? "FMP4" : "TS",
			"video_400000.m3u8",
			secondDrm ? { kind: "AES" } : undefined,
		],
	]);
	for (const manifests of [plan.manifests, [...plan.manifests].reverse()]) {
		const errors = validatePlan({ ...plan, manifests }).filter(
			({ level }) => level === "error",
		);
		if (!conflict) {
			expect(errors).toEqual([]);
			continue;
		}
		expect(errors).toEqual([
			expect.objectContaining({
				code: "PLAN_HLS_MEDIA_URI_COLLISION",
				message: expect.stringContaining("job/video_"),
			}),
		]);
	}
});

it.each([
	{ name: "different NetStorage segment ranges", conflict: true },
	{
		name: "separate NetStorage folders",
		secondPath: "/12345/deliver/other/",
		conflict: false,
	},
	{ name: "separate S3 keys", kind: "S3", conflict: false },
	{
		name: "identical segment references in a shared NetStorage folder",
		sameRange: true,
		conflict: false,
	},
	{
		name: "identical relative segment references with a repeated NetStorage slash",
		firstPath: "12345/deliver//vod/",
		secondPath: "12345/deliver/vod/",
		mediaPath: "12345/deliver/vod/media/{bitrate}/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "absolute segment paths that start with a numeric Per-Title folder",
		mediaPath: "/12345/deliver/{bitrate}/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "absolute segment paths that start with a UUID Per-Title folder",
		mediaPath: "/12345/deliver/{uuid}/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "a folder starts like a bitrate but cannot be a bitrate",
		firstPath: "/12345/deliver//12345vod/",
		secondPath: "/12345/deliver/12345vod/",
		mediaPath: "/12345/deliver/{bitrate}/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "a master folder can match an actual expanded bitrate",
		firstPath: "/12345/deliver//400000/",
		secondPath: "/12345/deliver/400000/",
		mediaPath: "/12345/deliver/{bitrate}/",
		sameRange: true,
		conflict: true,
	},
	{
		name: "an authored base containing literal braces cannot match a numeric substitution",
		firstPath: "/12345/deliver//{bitrate}/",
		secondPath: "/12345/deliver/{bitrate}/",
		mediaPath: "/12345/deliver/{bitrate}/media/",
		sameRange: true,
		conflict: false,
	},
	...[
		"{bitrate}:media/",
		"media_{bitrate}:encrypted/",
		"media{bitrate}:encrypted/",
		"{uuid}:media/",
		"media{uuid}:encrypted/",
	].map((mediaPath) => ({
		name: `equivalent segment references with a colon in ${mediaPath}`,
		kind: "S3",
		firstPath: "/job/",
		secondPath: "job/",
		mediaPath,
		firstFolderMedia: false,
		sameRange: true,
		conflict: false,
	})),
	{
		name: "an optional UUID scheme and a relative path spell the same storage-root reference",
		kind: "S3",
		firstPath: "",
		secondPath: "/",
		mediaPath: "{uuid}:media/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "an optional UUID scheme retains its repeated slashes only for a raw base",
		kind: "S3",
		firstPath: "",
		secondPath: "/",
		mediaPath: "{uuid}:media//encrypted/",
		sameRange: true,
		conflict: true,
	},
	{
		name: "a possible raw numeric prefix and a possible relative directory match agree",
		kind: "S3",
		firstPath: "/400000:media/",
		secondPath: "400000:media/",
		mediaPath: "{bitrate}:media/encrypted/",
		sameRange: true,
		conflict: false,
	},
	{
		name: "a possible raw match preserves a leading slash that relative matching removes",
		kind: "S3",
		firstPath: "/400000:media/",
		secondPath: "400000:media/",
		mediaPath: "{bitrate}:media//encrypted/",
		sameRange: true,
		conflict: true,
	},
	{
		name: "a possible raw match strips a scheme that the other writer preserves",
		kind: "S3",
		firstPath: "/media400000:encrypted/",
		secondPath: "media400000:encrypted/",
		mediaPath: "media{bitrate}:encrypted/asset/",
		sameRange: true,
		conflict: true,
	},
	{
		name: "different segment references in a shared NetStorage folder",
		sameRange: true,
		firstFolderMedia: true,
		conflict: true,
	},
])("compares generated playlist writers for $name", ({
	kind = "AKAMAI_NETSTORAGE",
	firstPath = "/12345/deliver//vod/",
	secondPath = "/12345/deliver/vod/",
	mediaPath,
	sameRange = false,
	firstFolderMedia = false,
	conflict,
}) => {
	const base = loadPlan("fixed-bitrate-hls-on-aws");
	const primary = base.outputs[0];
	if (primary?.kind !== "S3") throw new Error("Missing S3 output fixture");
	const path = firstPath;
	const manifest = {
		kind: "HLS",
		drmKind: "AES",
		videoMuxingKind: "TS",
		audioMuxingKind: "TS",
		destination: { outputKey: primary.key, path },
	};
	const plan = encodingPlanSchema.parse({
		...base,
		outputs: [
			kind === "S3"
				? primary
				: {
						kind,
						key: primary.key,
						credentialId: primary.credentialId,
					},
		],
		renditions: [
			{
				...base.renditions[0],
				height: null,
				bitrate: null,
				mode: "PER_TITLE_TEMPLATE",
			},
			base.renditions[2],
		],
		muxings: [
			{
				key: "video-ts",
				kind: "TS",
				streamKey: "v360",
				additionalStreamKeys: ["a128"],
				segmentLength: 6,
				segmentNaming: "seg_%number%.ts",
			},
		],
		drm: [
			{
				key: "encrypted-ts",
				kind: "AES",
				method: "AES_128",
				muxingKey: "video-ts",
				credentialId: "00000000-0000-4000-8000-000000000010",
				keyFileUri: "content.key",
				destination: {
					outputKey: primary.key,
					path:
						mediaPath ??
						`${firstFolderMedia ? path : "/12345/deliver/"}media/{bitrate}/`,
				},
			},
		],
		manifests: [
			{ ...manifest, key: "left", manifestName: "left.m3u8" },
			{
				...manifest,
				key: "right",
				manifestName: "right.m3u8",
				destination: { outputKey: primary.key, path: secondPath },
				...(sameRange
					? {}
					: { detailed: { streams: { startSegmentNumber: 2 } } }),
			},
		],
		generation: { timing: "POST_ENCODING" },
		perTitle: { h264Configuration: { autoRepresentations: {} } },
	});
	const expansions = compilePlan(plan).filter(
		({ kind }) => kind === "CREATE_HLS_PER_TITLE_VARIANTS",
	);
	expect(expansions.map(({ payload }) => payload.uriTemplate)).toEqual([
		"video_{avgBitrate}.m3u8",
		"video_{avgBitrate}.m3u8",
	]);
	expect(expansions[1]?.payload.startSegmentNumber).toBe(
		sameRange ? undefined : 2,
	);
	const errors = validatePlan(plan).filter(({ level }) => level === "error");
	expect(errors.map(({ code }) => code)).toEqual(
		conflict ? ["PLAN_HLS_MEDIA_URI_COLLISION"] : [],
	);
});
