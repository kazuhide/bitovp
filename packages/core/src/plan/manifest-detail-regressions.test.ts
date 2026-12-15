import { describe, expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { hlsChildEntries } from "./hls-media-defaults";
import { validateManifestDetails } from "./manifest-detail-validation";
import {
	dashAdditionalRepresentationSchema,
	hlsAdditionalMediaSchema,
} from "./manifest-options";
import { encodingPlanSchema } from "./schema";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

function base() {
	return loadPlan("av1-fmp4-dash-hls");
}
function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Fixture value missing");
	return value;
}
const errors = (plan: ReturnType<typeof base>) =>
	validatePlan(plan).filter((issue) => issue.level === "error");
const hlsFor = (plan: ReturnType<typeof base>) => {
	const hls = plan.manifests.find((m) => m.kind === "HLS");
	if (hls?.kind !== "HLS") throw new Error("HLS missing");
	return hls;
};
const dashFor = (plan: ReturnType<typeof base>) => {
	const dash = plan.manifests.find((m) => m.kind === "DASH");
	if (dash?.kind !== "DASH") throw new Error("DASH missing");
	return dash;
};

function packedAudioVariantPlan(audioMediaUri: string) {
	const plan = loadPlan("fixed-bitrate-hls-on-aws");
	const video = required(plan.muxings[0]);
	const audio = required(plan.muxings[2]);
	return encodingPlanSchema.parse({
		...plan,
		renditions: [plan.renditions[0], plan.renditions[2]],
		muxings: [
			video,
			{
				kind: "PACKED_AUDIO",
				key: audio.key,
				streamKey: audio.streamKey,
				destination: audio.destination,
				segmentLength: 6,
				segmentNaming: "audio_%number%.aac",
			},
		],
		manifests: [
			{
				...hlsFor(plan),
				generationMode: "MANUAL",
				videoMuxingKind: "FMP4",
				audioMuxingKind: "PACKED_AUDIO",
				mediaVersion: "HLS_V6",
				audioVariantStreams: true,
				audioMediaUri,
				detailed: {
					additionalMedia: [
						{
							type: "VIDEO",
							name: "Alternate",
							groupId: "alternate",
							muxingKey: video.key,
							uri: "alternate.m3u8",
						},
					],
				},
			},
		],
	});
}

const alternatePlaylistCollision = expect.objectContaining({
	code: "PLAN_MANIFEST_URI_COLLISION",
	path: "manifests[0].detailed.additionalMedia[0].uri",
});

describe("manifest reference validation", () => {
	it.each([
		"https://user:password@example.test/sub.vtt",
		"https://user@example.test/sub.vtt",
	])("rejects credentials in external VTT URL %s before persistence", (vttUrl) => {
		expect(
			hlsAdditionalMediaSchema.safeParse({
				type: "VTT",
				name: "Subtitle",
				groupId: "subtitles",
				uri: "subtitle.m3u8",
				vttUrl,
			}).success,
		).toBe(false);
		expect(
			dashAdditionalRepresentationSchema.safeParse({
				type: "VTT",
				lang: "en",
				vttUrl,
			}).success,
		).toBe(false);
		const plan = base();
		hlsFor(plan).detailed = {
			additionalMedia: [
				{
					type: "VTT",
					name: "Subtitle",
					groupId: "subtitles",
					uri: "subtitle.m3u8",
					vttUrl,
				},
			],
		};
		expect(encodingPlanSchema.safeParse(plan).success).toBe(false);
	});
	it("rejects duplicate representation overrides rather than silently using the first", () => {
		const plan = base();
		const muxingKey = required(plan.muxings[0]).key;
		dashFor(plan).detailed = {
			representations: [
				{ muxingKey, startSegmentNumber: 0 },
				{ muxingKey, startSegmentNumber: 2 },
			],
		};
		expect(
			errors(plan).some((issue) => /only one override/.test(issue.message)),
		).toBe(true);
	});
	it("checks keyframe ownership for audio-only variants too", () => {
		const plan = base();
		plan.encodings = [
			{ key: "video", name: "Video" },
			{ key: "audio", name: "Audio" },
		];
		for (const rendition of plan.renditions)
			rendition.encodingKey = rendition.codec === "AAC" ? "audio" : "video";
		plan.keyframes = [{ key: "cue", time: 2, encodingKey: "video" }];
		const hls = hlsFor(plan);
		hls.audioVariantStreams = true;
		hls.detailed = {
			streamCustomTags: [
				{
					positionMode: "KEYFRAME",
					keyframeKey: "cue",
					data: "#EXT-X-CUSTOM:1",
				},
			],
		};
		expect(
			errors(plan).some(
				(issue) =>
					issue.path?.includes("streamCustomTags") &&
					/same encoding/.test(issue.message),
			),
		).toBe(true);
	});
	it.each([
		"master",
		"duplicate",
		"audio",
		"alias",
		"mirror",
	])("reserves additional playlist writers before deduplication: %s", (kind) => {
		const plan = base();
		const hls = hlsFor(plan);
		const video = required(plan.muxings[0]);
		const audio = required(
			hlsChildEntries(plan, hls).find((entry) => entry.kind === "audio"),
		);
		const uri =
			kind === "master"
				? hls.manifestName
				: kind === "audio"
					? audio.uri
					: "alternate.m3u8";
		hls.detailed = {
			additionalMedia: [
				{
					type: "VIDEO",
					name: "Alternate",
					groupId: "alternate",
					muxingKey: video.key,
					uri,
				},
			],
		};
		if (kind === "duplicate")
			required(hls.detailed.additionalMedia).push({
				type: "VTT",
				name: "Subtitle",
				groupId: "subtitles",
				uri,
				vttUrl: "https://example.test/sub.vtt",
			});
		if (kind === "alias" || kind === "mirror") {
			const original = required(plan.outputs[0]);
			if (original.kind !== "S3") throw new Error("S3 fixture required");
			plan.outputs.push({
				...original,
				key: "second",
				bucket: kind === "alias" ? original.bucket : "second-bucket",
			});
			plan.manifests.push({
				...hls,
				key: "other",
				destination: { ...hls.destination, outputKey: "second" },
				manifestName: uri,
				detailed: undefined,
			});
			if (kind === "mirror") plan.deliveryMirrors = [{ outputKey: "second" }];
		}
		expect(
			errors(plan).some(
				(issue) => issue.code === "PLAN_MANIFEST_URI_COLLISION",
			),
		).toBe(true);
	});
	it.each([
		["%61lternate.m3u8", true],
		["./%61lternate.m3u8?track=audio#media", true],
		["sub/%61lternate.m3u8", false],
		["%2561lternate.m3u8", false],
	] as const)("compares Packed Audio URI %s with the additional VIDEO writer", (uri, collision) => {
		const plan = packedAudioVariantPlan(uri);
		const ops = compilePlan(plan);
		expect(ops).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "CREATE_HLS_AUDIO_MEDIA",
					payload: expect.objectContaining({ uri }),
				}),
				expect.objectContaining({
					kind: "CREATE_HLS_STREAM_INFO",
					payload: expect.objectContaining({ uri }),
				}),
				expect.objectContaining({
					kind: "CREATE_HLS_VIDEO_MEDIA",
					payload: expect.objectContaining({ uri: "alternate.m3u8" }),
				}),
			]),
		);
		expect(errors(plan)).toEqual(collision ? [alternatePlaylistCollision] : []);
	});
	it("resolves an escaped additional writer at the validator boundary", () => {
		const plan = packedAudioVariantPlan("alternate.m3u8");
		const row = required(hlsFor(plan).detailed?.additionalMedia?.[0]);
		if (row.type !== "VIDEO") throw new Error("Expected VIDEO fixture");
		row.uri = "%61lternate.m3u8";
		expect(encodingPlanSchema.safeParse(plan).success).toBe(false);
		expect(validateManifestDetails(plan)).toEqual([alternatePlaylistCollision]);
	});
	it("keeps literal percent bytes in the manifest filename", () => {
		const plan = packedAudioVariantPlan("audio.m3u8");
		hlsFor(plan).manifestName = "%61lternate.m3u8";
		expect(errors(plan)).toEqual([]);
	});
	it.each([
		["SFTP", "/deliver//vod/", "/deliver/vod/", true],
		["SFTP", "/deliver/vod/", "/deliver//vod/", true],
		["S3", "/deliver//vod/", "/deliver/vod/", false],
		["AKAMAI_NETSTORAGE", "/deliver//vod/", "/deliver/vod/", true],
		["mirror", "/deliver//vod/", "/deliver/vod/", true],
		["SFTP", "/deliver/folder///../vod/", "/deliver/folder/vod/", false],
		["SFTP", "/deliver/folder///../vod/", "/deliver/vod/", true],
		["SFTP", "/deliver/vod/", "/deliver/folder///../vod/", true],
		["S3", "/deliver/folder///../vod/", "/deliver/vod/", false],
		["S3", "/deliver/folder///../vod/", "/deliver/folder//vod/", true],
		["AKAMAI_NETSTORAGE", "/deliver/folder///../vod/", "/deliver/vod/", true],
		[
			"AKAMAI_NETSTORAGE",
			"/deliver/folder///../vod/",
			"/deliver/folder/vod/",
			false,
		],
		["mirror", "/deliver/folder///../vod/", "/deliver/vod/", true],
	] as const)("checks %s storage for a VIDEO child under %s and a master under %s", (kind, childPath, masterPath, collision) => {
		const plan = packedAudioVariantPlan("audio.m3u8");
		const origin = required(plan.outputs[0]);
		const manifest = hlsFor(plan);
		manifest.destination.path = childPath;
		plan.manifests.push({
			...manifest,
			key: "second",
			manifestName: "alternate.m3u8",
			destination: { ...manifest.destination, path: masterPath },
			detailed: undefined,
		});
		if (kind === "mirror") {
			plan.outputs.push({
				key: "mirror",
				kind: "SFTP",
				credentialId: origin.credentialId,
				name: "SFTP mirror",
			});
			plan.deliveryMirrors = [{ outputKey: "mirror" }];
		} else if (kind !== "S3") {
			plan.outputs = [
				{
					key: origin.key,
					kind,
					credentialId: origin.credentialId,
					name: origin.name,
				},
			];
		}
		const issues = errors(encodingPlanSchema.parse(plan));
		if (collision) {
			expect(issues).toContainEqual(alternatePlaylistCollision);
			expect(issues).toContainEqual(
				expect.objectContaining({
					code: "PLAN_HLS_MEDIA_URI_COLLISION",
					path: "manifests[1]",
				}),
			);
		} else {
			expect(issues).toEqual(
				kind === "SFTP"
					? [expect.objectContaining({ code: "PLAN_RETIRED_OUTPUT" })]
					: [],
			);
		}
	});
	it("keeps the invalid master path diagnostic when SFTP would drop a component", () => {
		const plan = packedAudioVariantPlan("audio.m3u8");
		const origin = required(plan.outputs[0]);
		plan.outputs = [
			{
				key: origin.key,
				kind: "SFTP",
				credentialId: origin.credentialId,
				name: origin.name,
			},
		];
		const manifest = hlsFor(plan);
		plan.manifests.push({
			...manifest,
			key: "second",
			manifestName: "second.m3u8",
			destination: { ...manifest.destination, path: "/out/\ud800/../deliver/" },
			detailed: undefined,
		});
		expect(errors(encodingPlanSchema.parse(plan))).toContainEqual(
			expect.objectContaining({
				code: "PLAN_MANIFEST_DETAIL_INVALID",
				path: "manifests[1]",
				message: "The HLS manifest path cannot be used as a storage object key",
			}),
		);
	});
	it.each([
		["SFTP", "out/", "folder%2F%2E%2E%2F%61lternate.m3u8", true],
		["S3", "out/", "folder%2F%2E%2E%2F%61lternate.m3u8", false],
		["SFTP", "out/", "folder%2F%252E%252E%2F%61lternate.m3u8", false],
		["SFTP", "out/", "alternate.m3u8/", false],
		["SFTP", "/", "%2E%2E%2Falternate.m3u8", true],
		["SFTP", "/", "%2E%2E%2F%2E%2E%2Falternate.m3u8", true],
		["S3", "/", "%2E%2E%2Falternate.m3u8", false],
		["SFTP", "/vod/", "%2E%2E%2Fvod%2Falternate.m3u8", true],
		["SFTP", "/vod/", "%2E%2E%2F%2E%2E%2Fvod%2Falternate.m3u8", true],
		["SFTP", "/vod/", "%2E%2E%2Falternate.m3u8", false],
		["SFTP", "/", "%2E%2E%2Falternate.m3u8%2F", false],
	] as const)("resolves %s master folder %s and playlist URI %s", (kind, path, uri, collision) => {
		const plan = packedAudioVariantPlan(uri);
		hlsFor(plan).destination.path = path;
		if (kind === "SFTP") {
			const origin = required(plan.outputs[0]);
			plan.outputs = [
				{
					key: origin.key,
					kind,
					credentialId: origin.credentialId,
					name: origin.name,
				},
			];
		}
		expect(errors(encodingPlanSchema.parse(plan))).toEqual([
			...(kind === "SFTP"
				? [expect.objectContaining({ code: "PLAN_RETIRED_OUTPUT" })]
				: []),
			...(collision ? [alternatePlaylistCollision] : []),
		]);
	});
	it("compiles per-media encryption paths and rejects physically unreachable encrypted outputs", () => {
		const plan = base();
		const hls = hlsFor(plan);
		const dash = dashFor(plan);
		const video = required(plan.muxings[0]);
		const dependency = required(plan.muxings[1]);
		const rep = `manifest:${dash.key}:rep:${video.key}`;
		const dep = `manifest:${dash.key}:rep:${dependency.key}`;
		const destination = { outputKey: "origin", path: "encrypted/video/" };
		plan.drm = [
			{
				key: "encrypted",
				kind: "CENC",
				muxingKey: video.key,
				destination,
				credentialId: "00000000-0000-4000-8000-000000000003",
				kid: "00000000000000000000000000000000",
				widevine: { pssh: "AAAA" },
			},
		];
		hls.detailed = {
			additionalMedia: [
				{
					type: "VIDEO",
					name: "Encrypted",
					groupId: "encrypted",
					muxingKey: video.key,
					drmKey: "encrypted",
					uri: "encrypted.m3u8",
				},
			],
		};
		dash.detailed = {
			representations: [
				{
					muxingKey: video.key,
					dependencyMuxingKey: dependency.key,
					drmRepresentation: true,
					contentProtection: "ADAPTATION_SET",
				},
			],
		};
		const ops = compilePlan(plan);
		expect(
			ops.find((op) => op.kind === "CREATE_HLS_VIDEO_MEDIA")?.payload
				.segmentPath,
		).toBe("../../encrypted/video/");
		const representationIndex = ops.findIndex((op) => op.step === rep);
		const dependencyIndex = ops.findIndex((op) => op.step === dep);
		expect(dependencyIndex).toBeGreaterThanOrEqual(0);
		expect(representationIndex).toBeGreaterThan(dependencyIndex);
		expect(ops[representationIndex]).toMatchObject({
			payload: { segmentPath: "../../encrypted/video/" },
			refs: { drmId: "drm:encrypted", dependencyId: dep },
		});
		expect(
			ops.find((op) => op.kind === "CREATE_HLS_VIDEO_MEDIA")?.refs.drmId,
		).toBe("drm:encrypted");
		expect(
			ops.find((op) => op.kind === "CREATE_DASH_CONTENT_PROTECTION"),
		).toMatchObject({
			payload: { representationKind: "ADAPTATION_SET" },
			refs: {
				encodingId: ops[representationIndex]?.refs.encodingId,
				drmId: "drm:encrypted",
				muxingId: `muxing:${video.key}`,
				dependencyId: dep,
			},
		});
		const output = required(plan.outputs[0]);
		if (output.kind !== "S3") throw new Error("S3 required");
		plan.outputs.push({
			...output,
			key: "elsewhere",
			bucket: "unrelated-bucket",
		});
		destination.outputKey = "elsewhere";
		expect(
			errors(plan).filter((issue) => /reachable/.test(issue.message)),
		).toHaveLength(2);
	});
	it.each([
		"SPRITE",
		"PROGRESSIVE_WEBM",
	] as const)("requires physical storage reachability for %s", (type) => {
		const plan = base();
		const dash = dashFor(plan);
		const output = required(plan.outputs[0]);
		if (output.kind !== "S3") throw new Error("S3 required");
		plan.outputs.push({
			...output,
			key: "elsewhere",
			bucket: "unrelated-bucket",
		});
		if (type === "SPRITE") {
			plan.sprites = [
				{
					key: "sprite",
					streamKey: required(plan.renditions[0]).key,
					width: 160,
					distance: 10,
					unit: "SECONDS",
					filename: "sprite.jpg",
					destination: { outputKey: "elsewhere", path: dash.destination.path },
				},
			];
			dash.detailed = {
				additionalRepresentations: [{ type, spriteKey: "sprite" }],
			};
		} else {
			const source = loadPlan("vp9-webm-fixed-dash");
			plan.renditions.push({ ...required(source.renditions[0]), key: "vp9" });
			const webm = required(source.muxings[0]);
			if (webm.kind !== "WEBM") throw new Error("WEBM required");
			plan.muxings.push({
				...webm,
				key: "progressive",
				streamKey: "vp9",
				progressive: true,
				filename: "video.webm",
				destination: { outputKey: "elsewhere", path: dash.destination.path },
			});
			dash.detailed = {
				additionalRepresentations: [{ type, muxingKey: "progressive" }],
			};
		}
		expect(errors(plan).some((issue) => /reachable/.test(issue.message))).toBe(
			true,
		);
	});
	it("accepts WebM Default generation without applying manual fMP4 leg predicates", () => {
		const plan = loadPlan("vp9-webm-fixed-dash");
		const dash = dashFor(plan);
		dash.generationMode = "DEFAULT";
		delete dash.videoMuxingKind;
		delete dash.audioMuxingKind;
		expect(errors(plan)).toEqual([]);
		const ops = compilePlan(plan);
		expect(
			ops.filter(
				(op) =>
					op.kind.startsWith("CREATE_DASH_") &&
					!op.kind.startsWith("CREATE_MANIFEST_"),
			),
		).toEqual([]);
		expect(
			ops.find((op) => op.kind === "CREATE_MANIFEST_DASH")?.payload
				.generationMode,
		).toBe("DEFAULT");
	});
	it("retains per-media and shared tags with unique operation identities", () => {
		const plan = base();
		const hls = hlsFor(plan);
		hls.detailed = {
			mediaCustomTags: [
				{ positionMode: "TIME", time: 0, data: "#EXT-X-SHARED:1" },
			],
			additionalMedia: [
				{
					type: "VIDEO",
					name: "Alternate",
					groupId: "alternate",
					muxingKey: required(plan.muxings[0]).key,
					uri: "alternate.m3u8",
					customTags: [
						{ positionMode: "SEGMENT", segment: 0, data: "#EXT-X-ENTRY:1" },
					],
				},
			],
		};
		const tags = compilePlan(plan).filter(
			(op) =>
				op.kind === "CREATE_HLS_CUSTOM_TAG" &&
				op.refs.mediaId === `hls-media:${hls.key}:additional-0`,
		);
		expect(tags).toHaveLength(2);
		expect(new Set(tags.map((op) => op.step)).size).toBe(2);
	});
	it("keeps segmented subtitle ranges out of external VTT media", () => {
		const plan = base();
		const hls = hlsFor(plan);
		hls.detailed = {
			subtitleMedia: {
				startSegmentNumber: 1,
				endSegmentNumber: 3,
				assocLanguage: "ja",
				forced: false,
			},
			additionalMedia: [
				{
					type: "VTT",
					name: "English",
					groupId: "subtitles",
					uri: "subtitle.m3u8",
					vttUrl: "https://example.test/sub.vtt",
				},
			],
		};
		const payload = compilePlan(plan).find(
			(op) => op.kind === "CREATE_HLS_VTT_MEDIA",
		)?.payload;
		expect(payload).toMatchObject({ assocLanguage: "ja", forced: false });
		expect(payload).not.toHaveProperty("startSegmentNumber");
		expect(payload).not.toHaveProperty("endSegmentNumber");
	});
});
