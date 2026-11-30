import { expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { encodingPlanSchema } from "./schema";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

it.each([
	"?v=1",
	"#preview",
])("preserves trailing pathname space before %s when planning a malformed escape", (metadata) => {
	const plan = loadPlan("fixed-bitrate-hls-on-aws");
	const master = plan.manifests.find(({ kind }) => kind === "HLS");
	if (master?.kind !== "HLS") throw new Error("Missing HLS fixture");
	master.destination.path = "job/";
	plan.manifests.push({
		...master,
		key: "nested",
		destination: { ...master.destination, path: "job/sub/" },
	});
	const mediaUris = new Map([
		["a128", `clip%.m3u8 ${metadata}`],
		["a64", "../clip%25.m3u8%20?v=2"],
	]);
	for (const rendition of plan.renditions) {
		const uri = mediaUris.get(rendition.key);
		if (rendition.codec === "AAC" && uri)
			rendition.hlsMedia = { groupId: "audio", name: rendition.key, uri };
	}
	expect(validatePlan(encodingPlanSchema.parse(plan))).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining('"job/clip%.m3u8 "'),
		}),
	);
});

it.each([
	"TS",
	"FMP4",
] as const)("rejects a shared %s audio playlist with different ranges across aliases", (audioKind) => {
	const base = loadPlan("fixed-bitrate-hls-on-aws");
	const output = base.outputs[0];
	if (output?.kind !== "S3") throw new Error("Missing S3 fixture");
	const plan = encodingPlanSchema.parse({
		...base,
		outputs: [output, { ...output, key: "alias" }],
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
			{ key: "v360", kind: "TS", streamKey: "v360", segmentLength: 6 },
			{
				key: "a128",
				kind: audioKind,
				streamKey: "a128",
				segmentLength: 6,
				...(audioKind === "FMP4" ? { initSegmentName: "init.mp4" } : {}),
			},
		],
		drm: [
			{
				key: "video-protection",
				kind: "AES",
				method: "AES_128",
				muxingKey: "v360",
				credentialId: "00000000-0000-4000-8000-000000000010",
				keyFileUri: "video.key",
				destination: { outputKey: output.key, path: "job/video/{bitrate}/" },
			},
			{
				key: "audio-protection",
				kind: "AES",
				method: audioKind === "TS" ? "AES_128" : "SAMPLE_AES",
				muxingKey: "a128",
				credentialId: "00000000-0000-4000-8000-000000000011",
				keyFileUri: "audio.key",
				destination: { outputKey: output.key, path: "job/audio/" },
			},
		],
		manifests: [
			[output.key, "first", 0],
			["alias", "second", 2],
		].map(([outputKey, key, startSegmentNumber]) => ({
			key,
			kind: "HLS",
			manifestName: `${key}.m3u8`,
			videoMuxingKind: "TS",
			audioMuxingKind: audioKind,
			drmKind: "AES",
			destination: { outputKey, path: "job/" },
			detailed: { audioMedia: { startSegmentNumber } },
		})),
		perTitle: { h264Configuration: { autoRepresentations: {} } },
		generation: { timing: "POST_ENCODING" },
	});
	expect(
		compilePlan(plan)
			.filter(({ kind }) => kind === "CREATE_HLS_AUDIO_MEDIA")
			.map(({ payload, refs }) => [
				payload.uri,
				payload.startSegmentNumber,
				refs.drmId,
			]),
	).toEqual([
		["audio_128000.m3u8", 0, "drm:audio-protection"],
		["audio_128000.m3u8", 2, "drm:audio-protection"],
	]);
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual([
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining("job/audio_128000.m3u8"),
			path: "manifests[1]",
		}),
	]);
	const otherFolder = plan.manifests[1];
	if (otherFolder?.kind !== "HLS") throw new Error("Missing second master");
	otherFolder.destination.path = "job/another/";
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
});

it.each([
	true,
	false,
])("scopes canonical audio object aliases to the physical mirror, reversed=%s", (reverse) => {
	const base = loadPlan("fixed-bitrate-hls-on-aws");
	const primary = base.outputs[0];
	if (primary?.kind !== "S3") throw new Error("Missing S3 fixture");
	const output = { ...primary, key: "second", bucket: "independent-bucket" };
	const mirror = {
		...primary,
		key: "mirror",
		bucket: "playlist-mirror-bucket",
	};
	const plan = encodingPlanSchema.parse({
		...base,
		outputs: [primary, output, mirror],
		renditions: [base.renditions[2]],
		muxings: [
			{
				...base.muxings[2],
				destination: { outputKey: primary.key, path: "job/fmp4/" },
			},
			{
				key: "audio-ts",
				kind: "TS",
				streamKey: "a128",
				destination: { outputKey: output.key, path: "job/ts/" },
			},
		],
		manifests: [
			{
				key: "first",
				kind: "HLS",
				manifestName: "first.m3u8",
				audioMuxingKind: "FMP4",
				destination: { outputKey: primary.key, path: "job" },
			},
			{
				key: "second",
				kind: "HLS",
				manifestName: "second.m3u8",
				audioMuxingKind: "TS",
				audioMediaUri: "../%61udio_128000.m3u8",
				destination: { outputKey: output.key, path: "job/sub/" },
			},
		],
	});
	if (reverse) plan.manifests.reverse();
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	plan.deliveryMirrors = [{ outputKey: mirror.key }];
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual([
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining("job/audio_128000.m3u8"),
			path: "manifests[1]",
		}),
	]);
});
