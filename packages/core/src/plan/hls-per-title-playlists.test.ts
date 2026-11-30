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
	{ placement: "alias", writer: "different-media-version", conflict: true },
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
	const secondDrm =
		oneMaster || writer === "same" || writer === "different-media-version";
	const fmp4 = oneMaster || writer === "clear-fmp4";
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
							videoMuxingKind:
								writer === "same" ? undefined : fmp4 ? "FMP4" : "TS",
							audioMuxingKind: fmp4 ? "FMP4" : "TS",
							drmKind: secondDrm ? "AES" : undefined,
							mediaVersion:
								writer === "different-media-version" || fmp4
									? "HLS_V6"
									: "HLS_V4",
							perTitleVariantUri: fmp4 ? "CODEC_BITRATE" : "AVG_BITRATE",
							destination:
								writer === "same" ? { ...second, path: "job" } : second,
						},
					]
				: []),
		],
		generation: { timing: "POST_ENCODING" },
		perTitle: { h264Configuration: { autoRepresentations: {} } },
	});
	const bitrateToken = fmp4 ? "{codecBitrate}" : "{avgBitrate}";
	expect(
		compilePlan(plan)
			.filter(({ kind }) => kind === "CREATE_HLS_PER_TITLE_VARIANTS")
			.map(({ payload }) => [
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
