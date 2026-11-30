import {
	type CompiledOperation,
	curlForStep,
	type StepLogEntry,
} from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";
import type { CreateStamp } from "./stamping-fetch";

afterEach(() => vi.unstubAllGlobals());

function setup(stamp?: CreateStamp) {
	const calls: { path: string; body: Record<string, unknown> }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			if (init.method === "GET")
				return new Response(
					JSON.stringify({ data: { result: { items: [] } } }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			calls.push({
				path: new URL(url).pathname,
				body: JSON.parse(String(init.body)),
			});
			return new Response(
				JSON.stringify({ data: { result: { id: "created" } } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}),
	);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "test-only", tenantOrgId: null, stamp },
		async () => {},
	);
	return { calls, sdk };
}

const pathRefs = {
	manifestId: "manifest",
	periodId: "period",
	adaptationSetId: "aset",
};
const mediaRefs = {
	drmId: "drm",
	manifestId: "manifest",
	encodingId: "enc",
	streamId: "stream",
	muxingId: "muxing",
};
const utcTimings = [
	{
		schemeIdUri: "urn:mpeg:dash:utc:http-xsdate:2014",
		value: "https://time.example.test/",
	},
];
type WireCase = {
	kind: CompiledOperation["kind"];
	suffix: string;
	payload: Record<string, unknown>;
	refs: CompiledOperation["refs"];
	expected: Record<string, unknown>;
};
const cases: WireCase[] = [
	{
		kind: "CREATE_MANIFEST_SMOOTH",
		suffix: "/smooth/default",
		payload: {
			generationMode: "DEFAULT",
			serverManifestName: "test.ism",
			clientManifestName: "test.ismc",
			name: "Smooth",
			outputPath: "test/",
		},
		refs: { encodingId: "enc", outputId: "origin" },
		expected: {
			encodingId: "enc-id",
			serverManifestName: "test.ism",
			clientManifestName: "test.ismc",
			version: "V1",
			outputs: [{ outputId: "origin-id", outputPath: "test/" }],
		},
	},
	...(["HLS", "DASH"] as const).map((kind) => ({
		kind: `CREATE_MANIFEST_${kind}` as CompiledOperation["kind"],
		suffix: `/${kind.toLowerCase()}`,
		payload: {
			name: kind,
			manifestName: kind === "HLS" ? "stream.m3u8" : "stream.mpd",
			outputPath: "live/test/",
			mirrorOutputPaths: ["/live/test/", "live/test/"],
			acl: "PUBLIC_READ",
			...(kind === "HLS"
				? { channelsAttributeForAudio: "ALWAYS" }
				: { minBufferTime: 0 }),
		},
		refs: { outputId: "origin", mirrorOutputIds: ["msl", "storage"] },
		expected: {
			manifestName: kind === "HLS" ? "stream.m3u8" : "stream.mpd",
			outputs: [
				{
					outputId: "origin-id",
					outputPath: "live/test/",
					acl: [{ permission: "PUBLIC_READ" }],
				},
				{
					outputId: "msl-id",
					outputPath: "/live/test/",
					acl: [{ permission: "PUBLIC_READ" }],
				},
				{
					outputId: "storage-id",
					outputPath: "live/test/",
					acl: [{ permission: "PUBLIC_READ" }],
				},
			],
		},
	})),

	...(["HLS", "DASH"] as const).map(
		(kind): WireCase => ({
			kind: `CREATE_MANIFEST_${kind}` as CompiledOperation["kind"],
			suffix: `/${kind.toLowerCase()}/default`,
			payload: {
				generationMode: "DEFAULT",
				manifestName: kind === "HLS" ? "stream.m3u8" : "stream.mpd",
				name: kind,
				outputPath: "test/",
				...(kind === "HLS"
					? {
							hlsMasterPlaylistVersion: "HLS_V7",
							hlsMediaPlaylistVersion: "HLS_V7",
						}
					: {
							profile: "LIVE",
							version: "V2",
							dashEditionCompatibility: "V4",
							iso8601TimestampFormat: "SHORT",
							namespaces: [{ prefix: "test", uri: "urn:test" }],
							utcTimings,
							periods: [
								{
									adaptationSets: [
										{
											type: "AND",
											conditions: [
												{
													type: "CONDITION",
													attribute: "video.codec",
													operator: "==",
													value: "VP9",
												},
											],
										},
									],
								},
							],
						}),
			},
			refs:
				kind === "HLS"
					? { outputId: "out", encodingId: "enc" }
					: { outputId: "out", "periodEncodingIds:0": ["enc", "enc2"] },
			expected:
				kind === "HLS"
					? { encodingId: "enc-id", hlsMasterPlaylistVersion: "7" }
					: {
							version: "V2",
							profile: "LIVE",
							dashEditionCompatibility: "V4",
							iso8601TimestampFormat: "SHORT",
							namespaces: [{ prefix: "test", uri: "urn:test" }],
							utcTimings,
							periods: [
								{
									encodingIds: ["enc-id", "enc2-id"],
									adaptationSets: [
										{
											type: "AND",
											conditions: [
												{
													type: "CONDITION",
													attribute: "video.codec",
													operator: "==",
													value: "VP9",
												},
											],
										},
									],
								},
							],
						},
		}),
	),

	{
		kind: "CREATE_MANIFEST_DASH",
		suffix: "/dash/default",
		payload: {
			generationMode: "DEFAULT",
			manifestName: "stream.mpd",
			outputPath: "test/",
		},
		refs: { outputId: "out", encodingId: "enc" },
		expected: { encodingId: "enc-id", version: "V2" },
	},
	{
		kind: "CREATE_MANIFEST_DASH",
		suffix: "/dash/default",
		payload: {
			generationMode: "DEFAULT",
			manifestName: "stream.mpd",
			outputPath: "test/",
			minBufferTime: 0,
			namespaces: [],
			utcTimings: [],
			periods: [{ adaptationSets: [] }],
		},
		refs: { outputId: "out", "periodEncodingIds:0": ["enc"] },
		expected: {
			manifestName: "stream.mpd",
			minBufferTime: 0,
			periods: [{ encodingIds: ["enc-id"] }],
		},
	},
	...(["AUDIO", "SUBTITLES"] as const).map((type) => ({
		kind: `CREATE_HLS_${type}_MEDIA` as CompiledOperation["kind"],
		suffix: `/hls/manifest-id/media/${type.toLowerCase()}`,
		payload: {
			name: "English",
			groupId: "audio",
			language: "en",
			assocLanguage: "ja",
			characteristics: ["public.accessibility.describes-video"],
			forced: false,
			autoselect: false,
			isDefault: false,
			uri: "media.m3u8",
			segmentPath: "audio/",
			startSegmentNumber: 0,
			endSegmentNumber: 8,
		},
		refs: mediaRefs,
		expected: {
			name: "English",
			groupId: "audio",
			language: "en",
			assocLanguage: "ja",
			characteristics: ["public.accessibility.describes-video"],
			forced: false,
			autoselect: false,
			isDefault: false,
			startSegmentNumber: 0,
			endSegmentNumber: 8,
			uri: "media.m3u8",
			segmentPath: "audio/",
			encodingId: "enc-id",
			muxingId: "muxing-id",
			streamId: "stream-id",
			drmId: "drm-id",
		},
	})),
	...(["MEDIA", "STREAM"] as const).flatMap((target) =>
		(["TIME", "SEGMENT"] as const).map((positionMode) => ({
			kind: "CREATE_HLS_CUSTOM_TAG" as const,
			suffix: `/hls/manifest-id/${target === "MEDIA" ? "media/media-id" : "streams/stream-info-id"}/custom-tags`,
			payload: {
				target,
				positionMode,
				data: "#EXT-X-CUSTOM:VALUE=1",
				...(positionMode === "TIME" ? { time: 0 } : { segment: 0 }),
			},
			refs: {
				manifestId: "manifest",
				mediaId: "media",
				streamInfoId: "stream-info",
			},
			expected: {
				positionMode,
				data: "#EXT-X-CUSTOM:VALUE=1",
				...(positionMode === "TIME" ? { time: 0 } : { segment: 0 }),
			},
		})),
	),

	{
		kind: "CREATE_MANIFEST_HLS",
		suffix: "/hls",
		payload: {
			manifestName: "stream.m3u8",
			name: "HLS",
			outputPath: "test/",
			channelsAttributeForAudio: "ALWAYS",
			targetDurationRoundingMode: "UPWARD_ROUNDING",
			hlsMasterPlaylistVersion: "HLS_V7",
			hlsMediaPlaylistVersion: "HLS_V7",
		},
		refs: { outputId: "out" },
		expected: {
			channelsAttributeForAudio: "ALWAYS",
			targetDurationRoundingMode: "UPWARD_ROUNDING",
			hlsMasterPlaylistVersion: "7",
			hlsMediaPlaylistVersion: "7",
		},
	},
	{
		kind: "CREATE_MANIFEST_DASH",
		suffix: "/dash",
		payload: {
			manifestName: "stream.mpd",
			name: "DASH",
			outputPath: "test/",
			dashEditionCompatibility: "V4",
			iso8601TimestampFormat: "SHORT",
			minBufferTime: 3,
			namespaces: [{ prefix: "test", uri: "urn:test" }],
			utcTimings,
		},
		refs: { outputId: "out" },
		expected: {
			minBufferTime: 3,
			dashEditionCompatibility: "V4",
			iso8601TimestampFormat: "SHORT",
			namespaces: [{ prefix: "test", uri: "urn:test" }],
			utcTimings,
		},
	},
	{
		kind: "CREATE_DASH_PERIOD",
		suffix: "/dash/manifest-id/periods",
		payload: { start: 0, duration: 10 },
		refs: { manifestId: "manifest" },
		expected: { start: 0, duration: 10 },
	},
	{
		kind: "CREATE_DASH_PERIOD_XML",
		suffix: "/dash/manifest-id/periods/period-id/custom-xml-elements",
		payload: {
			data: '<SupplementalProperty schemeIdUri="urn:test" value="1"/>',
		},
		refs: pathRefs,
		expected: {
			data: '<SupplementalProperty schemeIdUri="urn:test" value="1"/>',
		},
	},
	...(["VIDEO", "AUDIO", "SUBTITLE", "IMAGE"] as const).map((type) => ({
		kind: `CREATE_DASH_ADAPTATION_SET_${type}` as CompiledOperation["kind"],
		suffix: `/dash/manifest-id/periods/period-id/adaptationsets/${type.toLowerCase()}`,
		payload: {
			lang: "en",
			roles: ["MAIN"],
			labels: [{ value: "Main", lang: "en", id: 7 }],
			accessibilities: [{ schemeIdUri: "urn:test", value: "1" }],
			customAttributes: [{ key: "selectionPriority", value: "1" }],
		},
		refs: pathRefs,
		expected: {
			...(type === "AUDIO" || type === "SUBTITLE" ? { lang: "en" } : {}),
			roles: ["MAIN"],
			labels: [{ value: "Main", lang: "en", id: 7 }],
			accessibilities: [{ schemeIdUri: "urn:test", value: "1" }],
			customAttributes: [{ key: "selectionPriority", value: "1" }],
		},
	})),
	...(["FMP4", "CMAF", "WEBM", "CHUNKED_TEXT"] as const).map((type) => ({
		kind: `CREATE_DASH_REPRESENTATION_${type}` as CompiledOperation["kind"],
		suffix: `/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/${type === "CHUNKED_TEXT" ? "chunked-text" : type.toLowerCase()}`,
		payload: {
			type: "TIMELINE",
			mode: "TEMPLATE_REPRESENTATION",
			segmentPath: "video/",
			startSegmentNumber: 0,
			endSegmentNumber: 5,
		},
		refs: {
			...pathRefs,
			encodingId: "enc",
			muxingId: "muxing",
			dependencyId: "dependency",
			startKeyframeId: "cue",
			endKeyframeId: "cue-end",
		},
		expected: {
			type: "TIMELINE",
			mode: "TEMPLATE_REPRESENTATION",
			startSegmentNumber: 0,
			endSegmentNumber: 5,
			dependencyId: "dependency-id",
			startKeyframeId: "cue-id",
			endKeyframeId: "cue-end-id",
			encodingId: "enc-id",
			muxingId: "muxing-id",
			segmentPath: "video/",
		},
	})),
	{
		kind: "CREATE_DASH_REPRESENTATION_FMP4",
		suffix:
			"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/fmp4/drm",
		payload: {
			type: "TEMPLATE",
			mode: "TEMPLATE_ADAPTATION_SET",
			segmentPath: "video/",
			startSegmentNumber: 0,
			endSegmentNumber: 5,
		},
		refs: {
			...pathRefs,
			encodingId: "enc",
			muxingId: "muxing",
			drmId: "drm",
			dependencyId: "dependency",
			startKeyframeId: "cue",
			endKeyframeId: "cue-end",
		},
		expected: {
			type: "TEMPLATE",
			mode: "TEMPLATE_ADAPTATION_SET",
			drmId: "drm-id",
			startSegmentNumber: 0,
			endSegmentNumber: 5,
			dependencyId: "dependency-id",
			startKeyframeId: "cue-id",
			endKeyframeId: "cue-end-id",
			encodingId: "enc-id",
			muxingId: "muxing-id",
			segmentPath: "video/",
		},
	},
	...([false, true] as const).map(
		(protectedFile): WireCase => ({
			kind: "CREATE_DASH_REPRESENTATION_MP4",
			suffix: `/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/mp4${protectedFile ? "/drm" : ""}`,
			payload: { type: "SEGMENT_BASE", filePath: "video/1080.mp4" },
			refs: {
				...pathRefs,
				encodingId: "enc",
				muxingId: "muxing",
				dependencyId: "dependency",
				...(protectedFile ? { drmId: "drm" } : {}),
			},
			expected: {
				type: "SEGMENT_BASE",
				filePath: "video/1080.mp4",
				encodingId: "enc-id",
				muxingId: "muxing-id",
				dependencyId: "dependency-id",
				...(protectedFile ? { drmId: "drm-id" } : {}),
			},
		}),
	),
	{
		kind: "CREATE_DASH_REPRESENTATION_PROGRESSIVE_WEBM",
		suffix:
			"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/progressive-webm",
		payload: { filePath: "video/file.webm" },
		refs: {
			...pathRefs,
			encodingId: "enc",
			muxingId: "muxing",
			dependencyId: "dependency",
		},
		expected: {
			filePath: "video/file.webm",
			dependencyId: "dependency-id",
			encodingId: "enc-id",
			muxingId: "muxing-id",
		},
	},
	{
		kind: "CREATE_DASH_REPRESENTATION_VTT",
		suffix:
			"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/vtt",
		payload: { vttUrl: "https://example.test/sub.vtt" },
		refs: pathRefs,
		expected: { vttUrl: "https://example.test/sub.vtt" },
	},
	{
		kind: "CREATE_DASH_REPRESENTATION_SPRITE",
		suffix:
			"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/sprite",
		payload: { segmentPath: "sprites/" },
		refs: {
			...pathRefs,
			encodingId: "enc",
			streamId: "stream",
			spriteId: "sprite",
		},
		expected: {
			segmentPath: "sprites/",
			spriteId: "sprite-id",
			streamId: "stream-id",
			encodingId: "enc-id",
		},
	},
	...(["FMP4", "WEBM", "FMP4_DRM", "ADAPTATION_SET"] as const).map((type) => ({
		kind: "CREATE_DASH_CONTENT_PROTECTION" as const,
		suffix: `/dash/manifest-id/periods/period-id/adaptationsets/aset-id/${type === "ADAPTATION_SET" ? "" : `representations/${type === "FMP4_DRM" ? "fmp4/drm" : type.toLowerCase()}/rep-id/`}contentprotection`,
		payload: { representationKind: type },
		refs: {
			...pathRefs,
			...(type === "ADAPTATION_SET" ? {} : { representationId: "rep" }),
			encodingId: "enc",
			muxingId: "muxing",
			drmId: "drm",
			dependencyId: "dependency",
		},
		expected: {
			drmId: "drm-id",
			dependencyId: "dependency-id",
			encodingId: "enc-id",
			muxingId: "muxing-id",
		},
	})),
	...(["VIDEO", "CLOSED_CAPTIONS", "VTT"] as const).map((type) => ({
		kind: `CREATE_HLS_${type}_MEDIA` as CompiledOperation["kind"],
		suffix: `/hls/manifest-id/media/${type === "CLOSED_CAPTIONS" ? "closed-captions" : type.toLowerCase()}`,
		payload: {
			name: "English",
			groupId: "group",
			language: "en",
			assocLanguage: "ja",
			characteristics: ["public.accessibility.describes-video"],
			isDefault: false,
			autoselect: true,
			...(type === "VTT"
				? {
						uri: "media.m3u8",
						vttUrl: "https://example.test/sub.vtt",
						forced: true,
					}
				: {
						segmentPath: "video/",
						startSegmentNumber: 0,
						endSegmentNumber: 8,
						...(type === "VIDEO"
							? { uri: "media.m3u8" }
							: { instreamId: "CC1", forced: true }),
					}),
		},
		refs: mediaRefs,
		expected: {
			name: "English",
			groupId: "group",
			language: "en",
			assocLanguage: "ja",
			characteristics: ["public.accessibility.describes-video"],
			isDefault: false,
			autoselect: true,
			...(type === "VTT"
				? {
						uri: "media.m3u8",
						vttUrl: "https://example.test/sub.vtt",
						forced: true,
					}
				: {
						segmentPath: "video/",
						startSegmentNumber: 0,
						endSegmentNumber: 8,
						encodingId: "enc-id",
						muxingId: "muxing-id",
						streamId: "stream-id",
						drmId: "drm-id",
						...(type === "VIDEO"
							? { uri: "media.m3u8" }
							: { instreamId: "CC1", forced: true }),
					}),
		},
	})),
	{
		kind: "CREATE_HLS_STREAM_INFO",
		suffix: "/hls/manifest-id/streams",
		payload: {
			audioGroups: {
				droppingMode: "AUDIO",
				groups: [{ name: "audio", priority: 1 }],
			},
			video: "video",
			audio: "audio-tracks",
			subtitles: "caption-tracks",
			closedCaptions: "NONE",
			segmentPath: "video/",
			uri: "video.m3u8",
			forceFrameRateAttribute: false,
			forceVideoRangeAttribute: true,
			startSegmentNumber: 0,
			endSegmentNumber: 5,
		},
		refs: mediaRefs,
		expected: {
			audioGroups: {
				droppingMode: "AUDIO",
				groups: [{ name: "audio", priority: 1 }],
			},
			forceFrameRateAttribute: false,
			forceVideoRangeAttribute: true,
			startSegmentNumber: 0,
			endSegmentNumber: 5,
			video: "video",
			audio: "audio-tracks",
			subtitles: "caption-tracks",
			closedCaptions: "NONE",
			segmentPath: "video/",
			encodingId: "enc-id",
			muxingId: "muxing-id",
			streamId: "stream-id",
			drmId: "drm-id",
		},
	},
	...(["MEDIA", "STREAM"] as const).map((target) => ({
		kind: "CREATE_HLS_CUSTOM_TAG" as const,
		suffix: `/hls/manifest-id/${target === "MEDIA" ? "media/media-id" : "streams/stream-info-id"}/custom-tags`,
		payload: {
			target,
			positionMode: "KEYFRAME",
			data: "#EXT-X-CUSTOM:VALUE=1",
		},
		refs: {
			manifestId: "manifest",
			mediaId: "media",
			streamInfoId: "stream-info",
			keyframeId: "cue",
		},
		expected: {
			positionMode: "KEYFRAME",
			keyframeId: "cue-id",
			data: "#EXT-X-CUSTOM:VALUE=1",
		},
	})),
];

async function assertWireCase(test: WireCase) {
	const { calls, sdk } = setup();
	const op: CompiledOperation = {
		step: "test",
		kind: test.kind,
		payload: test.payload,
		refs: test.refs,
	};
	const ids = new Map(
		Object.values(test.refs)
			.flat()
			.map((key) => [key, `${key}-id`]),
	);
	const result = await executeStep(op, {
		sdk,
		ids,
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
	});
	expect(calls).toHaveLength(1);
	expect(calls[0]?.path).toBe(`/v1/encoding/manifests${test.suffix}`);
	expect(calls[0]?.body).toMatchObject(test.expected);
	const snapshot = structuredClone(result.request);
	const entry: StepLogEntry = {
		...op,
		status: "DONE",
		request: result.request,
	};
	const curl = curlForStep(entry);
	expect(curl.ok).toBe(true);
	if (!curl.ok) throw new Error(curl.code);
	expect(curl.command).toContain(`https://api.bitmovin.com${calls[0]?.path}`);
	const body = curl.command.match(/--data '([\s\S]*)'$/)?.[1];
	expect(body).toBeDefined();
	expect(JSON.parse(body ?? "{}")).toEqual(calls[0]?.body);
	expect(result.request).toEqual(snapshot);
}

const auditedManifestPaths = [
	"/smooth/default",
	"/hls/manifest-id/media/media-id/custom-tags",
	"/hls/manifest-id/streams/stream-info-id/custom-tags",
	"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/fmp4/drm",
	"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/fmp4/rep-id/contentprotection",
	"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/fmp4/drm/rep-id/contentprotection",
	"/dash/manifest-id/periods/period-id/adaptationsets/aset-id/representations/webm/rep-id/contentprotection",
];
const auditedCases = auditedManifestPaths.map((suffix) => {
	const test = cases.find((row) => row.suffix === suffix);
	if (!test) throw new Error(`Missing manifest case: ${suffix}`);
	return test;
});

describe("manifest detail installed SDK wire paths", () => {
	it("posts the automatically selected V2 generator to both manifest start endpoints", async () => {
		const { calls, sdk } = setup();
		for (const kind of ["START_MANIFEST_HLS", "START_MANIFEST_DASH"] as const) {
			await executeStep(
				{
					step: kind,
					kind,
					payload: { manifestGenerator: "V2" },
					refs: { manifestId: "manifest" },
				},
				{
					sdk,
					ids: new Map([["manifest", "manifest-id"]]),
					resolveCredential: vi.fn(),
					poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
				},
			);
		}
		expect(calls).toEqual([
			{
				path: "/v1/encoding/manifests/hls/manifest-id/start",
				body: { manifestGenerator: "V2" },
			},
			{
				path: "/v1/encoding/manifests/dash/manifest-id/start",
				body: { manifestGenerator: "V2" },
			},
		]);
	});
	it.each([
		"hls",
		"dash",
	] as const)("sends default %s destinations and ownership through the installed SDK", async (kind) => {
		const step = "manifest:default";
		const { calls, sdk } = setup({ jobId: "job-1", currentStep: () => step });
		await executeStep(
			{
				step,
				kind: kind === "hls" ? "CREATE_MANIFEST_HLS" : "CREATE_MANIFEST_DASH",
				payload: {
					generationMode: "DEFAULT",
					manifestName: kind === "hls" ? "index.m3u8" : "index.mpd",
					name: "Default manifest",
					outputPath: "media/default/",
					acl: "PUBLIC_READ",
				},
				refs: { encodingId: "encoding", outputId: "origin" },
			},
			{
				sdk,
				ids: new Map([
					["encoding", "encoding-id"],
					["origin", "origin-id"],
				]),
				resolveCredential: vi.fn(),
				poll: { intervalMs: 1, timeoutMs: 10, sleep: async () => {} },
			},
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			path: `/v1/encoding/manifests/${kind}/default`,
			body: {
				outputs: [
					{
						outputId: "origin-id",
						outputPath: "media/default/",
						acl: [{ permission: "PUBLIC_READ" }],
					},
				],
				customData: { bitovp: { job: "job-1", step } },
			},
		});
	});
	it("sends both manual Smooth filenames in the installed SDK POST", async () => {
		const { calls, sdk } = setup();
		await sdk.createSmoothManifest({
			serverManifestName: "broadcast.ism",
			clientManifestName: "watch.ismc",
			name: "Manual Smooth",
			destination: { outputId: "out", outputPath: "test/" },
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.path).toBe("/v1/encoding/manifests/smooth");
		expect(calls[0]?.body).toMatchObject({
			serverManifestName: "broadcast.ism",
			clientManifestName: "watch.ismc",
		});
	});

	it("dispatches supported manifest writes through their exact installed SDK paths", async () => {
		for (const test of auditedCases) await assertWireCase(test);
	});
	it.each(cases.filter((test) => !auditedCases.includes(test)))(
		"$kind $suffix preserves API fields",
		assertWireCase,
	);

	it("refuses CMAF content protection without a supported local DRM association", async () => {
		const { calls, sdk } = setup();
		await expect(
			sdk.createDashContentProtection(
				{
					manifestId: "manifest",
					periodId: "period",
					adaptationSetId: "adaptation",
					representationId: "representation",
					representationKind: "CMAF",
				},
				{ encodingId: "encoding", muxingId: "muxing", drmId: "drm" },
			),
		).rejects.toThrow(
			"Local CMAF muxings have no supported DRM configuration to attach",
		);
		expect(calls).toHaveLength(0);
	});

	it("serializes Default DASH condition discriminators and encoding IDs", async () => {
		const { calls, sdk } = setup();
		await sdk.createDefaultDashManifest({
			manifestName: "stream.mpd",
			name: "DASH",
			destination: { outputId: "out", outputPath: "test/" },
			version: "V2",
			profile: "LIVE",
			minBufferTime: 3,
			periods: [
				{
					encodingIds: ["encoding-id"],
					adaptationSets: [
						{
							type: "AND",
							conditions: [
								{
									type: "CONDITION",
									attribute: "video.codec",
									operator: "==",
									value: "AV1",
								},
								{
									type: "OR",
									conditions: [
										{
											type: "CONDITION",
											attribute: "video.height",
											operator: ">=",
											value: "720",
										},
									],
								},
							],
						},
					],
				},
			],
		});
		expect(calls[0]?.path).toBe("/v1/encoding/manifests/dash/default");
		expect(calls[0]?.body).toMatchObject({
			profile: "LIVE",
			version: "V2",
			minBufferTime: 3,
			periods: [
				{
					encodingIds: ["encoding-id"],
					adaptationSets: [
						{
							type: "AND",
							conditions: [
								{
									type: "CONDITION",
									attribute: "video.codec",
									operator: "==",
									value: "AV1",
								},
								{
									type: "OR",
									conditions: [
										{
											type: "CONDITION",
											attribute: "video.height",
											operator: ">=",
											value: "720",
										},
									],
								},
							],
						},
					],
				},
			],
		});
		expect(calls[0]?.body).not.toHaveProperty("encodingId");
	});
});
