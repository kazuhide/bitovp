import { describe, expect, it } from "vitest";
import { compilePlan } from "./compiler";
import { hlsChildEntries, hlsIframeUris } from "./hls-media-defaults";
import { encodingPlanSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

function fixture(uri = "main-video.m3u8") {
	const input = loadPlan("fixed-bitrate-hls-on-aws");
	const video = input.renditions.find((r) => r.key === "v360");
	if (!video) throw new Error("Missing video fixture");
	Object.assign(video, { hlsVariantUri: uri });
	return encodingPlanSchema.parse(input);
}

function hls(plan: ReturnType<typeof fixture>) {
	const manifest = plan.manifests.find((m) => m.kind === "HLS");
	if (manifest?.kind !== "HLS") throw new Error("Missing HLS fixture");
	return manifest;
}

describe("explicit HLS video playlist URI", () => {
	it("reserves a later explicit name before assigning automatic video names", () => {
		const plan = fixture();
		const first = plan.renditions.find((r) => r.key === "v360");
		const other = plan.renditions.find((r) => r.key === "v540");
		if (!first || !other) throw new Error("Missing video fixtures");
		delete first.hlsVariantUri;
		other.hlsVariantUri = "video_300000.m3u8";
		const entries = hlsChildEntries(plan, hls(plan));
		expect(entries.find((entry) => entry.renditionKey === "v360")?.uri).toBe(
			"video_300000_1.m3u8",
		);
		expect(entries.find((entry) => entry.renditionKey === "v540")?.uri).toBe(
			"video_300000.m3u8",
		);
	});
	it("refuses two explicit video writers rather than renaming either", () => {
		const plan = fixture();
		const other = plan.renditions.find((r) => r.key === "v540");
		if (!other) throw new Error("Missing video fixture");
		other.hlsVariantUri = "main-video.m3u8";
		expect(
			hlsChildEntries(plan, hls(plan)).filter(
				(entry) => entry.uri === "main-video.m3u8",
			),
		).toHaveLength(2);
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_VIDEO_URI_COLLISION",
		);
	});
	it("refuses the group token on an ordinary master", () => {
		expect(
			validatePlan(fixture("main-{group}.m3u8")).map((issue) => issue.code),
		).toContain("PLAN_HLS_VIDEO_URI_GROUP_UNAVAILABLE");
	});
	it("rejects the video override on an audio rendition", () => {
		const plan = fixture();
		const audio = plan.renditions.find((r) => r.codec === "AAC");
		if (!audio) throw new Error("Missing audio fixture");
		audio.hlsVariantUri = "audio-video.m3u8";
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_VIDEO_URI_NON_VIDEO",
		);
	});
	it("does not require an unused variant label when a group pattern supplies the filename", () => {
		const plan = fixture("main-{group}.m3u8");
		hls(plan).variantsPerAudioGroup = true;
		for (const r of plan.renditions) {
			if (r.codec === "AAC")
				r.hlsMedia = { groupId: r.key, name: r.key, uri: `${r.key}.m3u8` };
			if (r.codec === "H264" && r.key !== "v360") r.hlsVariantLabel = r.key;
		}
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
	});
	it.each([
		true,
		false,
	])("keeps actual playlist destinations distinct across masters (same folder=%s)", (sameFolder) => {
		const plan = fixture();
		const manifest = hls(plan);
		plan.manifests.push({
			...structuredClone(manifest),
			key: "second",
			manifestName: "second.m3u8",
			destination: {
				...manifest.destination,
				path: sameFolder ? manifest.destination.path : "",
			},
		});
		expect(
			validatePlan(plan).some(
				(issue) => issue.code === "PLAN_HLS_VIDEO_URI_COLLISION",
			),
		).toBe(sameFolder);
	});
	it.each([
		["S3", "deliver//vod/", "deliver/vod/", false],
		["S3", "deliver//vod/", "deliver//vod/", true],
		["SFTP", "/deliver//vod/", "/deliver/vod/", true],
	] as const)("checks %s video child identity between %s and %s", (kind, firstPath, secondPath, overlaps) => {
		const plan = fixture();
		const first = hls(plan);
		const origin = plan.outputs[0];
		if (!origin) throw new Error("Missing output fixture");
		if (kind === "SFTP") {
			plan.outputs = [
				{
					key: origin.key,
					kind,
					credentialId: origin.credentialId,
					name: "SFTP delivery",
				},
			];
		}
		first.destination.path = firstPath;
		plan.manifests.push({
			...first,
			key: "second",
			manifestName: "second.m3u8",
			destination: { ...first.destination, path: secondPath },
		});
		const parsed = encodingPlanSchema.parse(plan);
		const issues = validatePlan(parsed).filter(
			({ level }) => level === "error",
		);
		if (overlaps) {
			expect(issues).toContainEqual(
				expect.objectContaining({
					code: "PLAN_HLS_VIDEO_URI_COLLISION",
					path: "manifests[1]",
					message: expect.stringContaining('"main-video.m3u8"'),
				}),
			);
		} else {
			expect(issues).toEqual([]);
			expect(
				compilePlan(parsed)
					.filter(
						({ step }) =>
							step === "hls-variant:hls:v360" ||
							step === "hls-variant:second:v360",
					)
					.map(({ payload }) => payload.uri),
			).toEqual(["main-video.m3u8", "main-video.m3u8"]);
		}
	});
	it("reports one duplicate playlist per writer when NetStorage policies find different prior writers", () => {
		const plan = fixture();
		const first = hls(plan);
		const origin = plan.outputs[0];
		if (!origin) throw new Error("Missing output fixture");
		plan.outputs = [
			{
				kind: "AKAMAI_NETSTORAGE",
				key: origin.key,
				credentialId: origin.credentialId,
				name: "NetStorage delivery",
			},
		];
		first.destination.path = "/12345/deliver//";
		for (const key of ["second", "third"]) {
			plan.manifests.push({
				...first,
				key,
				manifestName: `${key}.m3u8`,
				destination: { ...first.destination, path: "/12345/deliver/" },
			});
		}
		expect(
			validatePlan(encodingPlanSchema.parse(plan))
				.filter(
					({ code, message }) =>
						code === "PLAN_HLS_VIDEO_URI_COLLISION" &&
						message.includes('"main-video.m3u8"'),
				)
				.map(({ path }) => path),
		).toEqual(["manifests[1]", "manifests[2]"]);
	});
	it.each([
		["deliver//vod/nested/", "main-video.m3u8", true],
		["deliver/vod/nested/", "main-video.m3u8", false],
		["deliver//vod/nested/", "%6dain-video.m3u8", false],
	] as const)("compares a nested-master child against the literal CENC output %s%s", (path, filename, overlaps) => {
		const plan = fixture();
		const manifest = hls(plan);
		const muxing = plan.muxings.find(({ key }) => key === "v360");
		if (muxing?.kind !== "FMP4") throw new Error("Missing video muxing");
		manifest.destination.path = "deliver//vod/";
		manifest.manifestName = "nested/master.m3u8";
		muxing.initSegmentName = filename;
		plan.drm.push({
			key: "encrypted",
			kind: "CENC",
			muxingKey: muxing.key,
			credentialId: "00000000-0000-4000-8000-000000000001",
			kid: "0123456789abcdef0123456789abcdef",
			encryptionMode: "CTR",
			destination: { outputKey: manifest.destination.outputKey, path },
		});
		expect(
			validatePlan(plan).some(
				({ code }) => code === "PLAN_HLS_VIDEO_URI_COLLISION",
			),
		).toBe(overlaps);
	});
	it("resolves an escaped audio child to the same canonical object as the explicit video child", () => {
		const plan = fixture();
		const audio = plan.renditions.find(({ key }) => key === "a128");
		if (!audio) throw new Error("Missing audio fixture");
		audio.hlsMedia = {
			groupId: "audio",
			name: "English",
			uri: "%6dain-video.m3u8",
		};
		expect(validatePlan(encodingPlanSchema.parse(plan))).toContainEqual(
			expect.objectContaining({
				code: "PLAN_HLS_VIDEO_URI_COLLISION",
				path: "manifests[0]",
			}),
		);
	});
	it("preserves the exact filename in compiler, child inventory and YAML", () => {
		const plan = fixture();
		expect(validatePlan(plan).filter((i) => i.level === "error")).toEqual([]);
		expect(
			compilePlan(plan).find((op) => op.step === "hls-variant:hls:v360")
				?.payload.uri,
		).toBe("main-video.m3u8");
		expect(hlsChildEntries(plan, hls(plan))).toContainEqual(
			expect.objectContaining({ renditionKey: "v360", uri: "main-video.m3u8" }),
		);
		expect(planToEncodingTemplateYaml(plan)).toContain("uri: main-video.m3u8");
	});
	it.each([
		"../video.m3u8",
		"/video.m3u8",
		"https://example.invalid/video.m3u8",
		"sub/video.m3u8",
		"sub\\video.m3u8",
		"video.m3u8?x=1",
		"video.m3u8#x",
		"%2e%2e.m3u8",
		"video_{height}.m3u8",
		"video\n.m3u8",
	])("rejects unsafe or unsupported filename %s", (uri) => {
		expect(() => fixture(uri)).toThrow();
	});
	it("rejects an override on a Per-Title template instead of dropping it", () => {
		const plan = fixture();
		const video = plan.renditions.find((r) => r.key === "v360");
		if (video?.codec !== "H264") throw new Error("Missing H264 fixture");
		video.mode = "PER_TITLE_TEMPLATE";
		expect(validatePlan(plan).map((i) => i.code)).toContain(
			"PLAN_HLS_VIDEO_URI_PER_TITLE",
		);
		expect(() => planToEncodingTemplateYaml(plan)).toThrow(
			/HLS video playlist URI/,
		);
	});
	it("expands only the audio-group token for a multi-audio master", () => {
		const plan = fixture("main-{group}.m3u8");
		const manifest = hls(plan);
		manifest.variantsPerAudioGroup = true;
		for (const r of plan.renditions) {
			if (r.codec === "AAC")
				r.hlsMedia = { groupId: r.key, name: r.key, uri: `${r.key}.m3u8` };
			if (r.codec === "H264") r.hlsVariantLabel = r.key;
		}
		expect(
			hlsChildEntries(plan, manifest)
				.filter((e) => e.renditionKey === "v360")
				.map((e) => e.uri),
		).toEqual(["main-a128.m3u8", "main-a64.m3u8"]);
	});
	it("refuses literal overrides shared by multiple audio-group writers", () => {
		const plan = fixture();
		hls(plan).variantsPerAudioGroup = true;
		expect(validatePlan(plan).map((i) => i.code)).toContain(
			"PLAN_HLS_VIDEO_URI_GROUP_REQUIRED",
		);
	});
	it.each([
		"master.m3u8",
		"audio_128000.m3u8",
	])("refuses a playlist that overwrites %s", (uri) => {
		const plan = fixture(uri);
		hls(plan).manifestName = "master.m3u8";
		expect(validatePlan(plan).map((i) => i.code)).toContain(
			"PLAN_HLS_VIDEO_URI_COLLISION",
		);
	});
	it("keeps generated I-frame names separate from the explicit video name", () => {
		const plan = fixture("main-{group}.m3u8");
		const manifest = hls(plan);
		manifest.variantsPerAudioGroup = true;
		manifest.iframePlaylists = true;
		for (const r of plan.renditions) {
			if (r.codec === "AAC")
				r.hlsMedia = { groupId: r.key, name: r.key, uri: `${r.key}.m3u8` };
			if (r.codec === "H264") r.hlsVariantLabel = r.key;
		}
		expect(hlsIframeUris(plan, manifest).get("v360")).toBe(
			"video_v360_360p_300000_iframe.m3u8",
		);
	});
	it("renames only the generated I-frame when an explicit video name reserves it", () => {
		const plan = fixture("video_v360_360p_300000_{group}.m3u8");
		const manifest = hls(plan);
		manifest.variantsPerAudioGroup = true;
		manifest.iframePlaylists = true;
		for (const r of plan.renditions) {
			if (r.codec === "AAC")
				r.hlsMedia = { groupId: "iframe", name: r.key, uri: `${r.key}.m3u8` };
			if (r.codec === "H264") r.hlsVariantLabel = r.key;
		}
		expect(
			hlsChildEntries(plan, manifest).find((e) => e.renditionKey === "v360")
				?.uri,
		).toBe("video_v360_360p_300000_iframe.m3u8");
		expect(hlsIframeUris(plan, manifest).get("v360")).toBe(
			"video_v360_360p_300000_iframe_1.m3u8",
		);
	});
	it("rejects a group value that would turn the expanded filename into a path", () => {
		const plan = fixture("main-{group}.m3u8");
		hls(plan).variantsPerAudioGroup = true;
		for (const r of plan.renditions)
			if (r.codec === "AAC")
				r.hlsMedia = {
					groupId: "unsafe/group",
					name: r.key,
					uri: `${r.key}.m3u8`,
				};
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_VIDEO_URI_GROUP_UNSAFE",
		);
	});
});

describe("explicit I-frame playlist filenames", () => {
	function iframePlan(filename: string) {
		const plan = fixture("main-{group}.m3u8");
		const manifest = hls(plan);
		manifest.variantsPerAudioGroup = true;
		manifest.iframePlaylists = true;
		manifest.iframeFilename = filename;
		for (const r of plan.renditions) {
			if (r.codec === "AAC")
				r.hlsMedia = { groupId: r.key, name: r.key, uri: `${r.key}.m3u8` };
			if (r.codec === "H264") r.hlsVariantLabel = r.key;
		}
		return plan;
	}

	it("expands the rendition token into one explicit POST filename per video leg", () => {
		const plan = iframePlan("trick-{rendition}.m3u8");
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		expect(
			compilePlan(plan)
				.filter((op) => op.kind === "CREATE_HLS_IFRAME_PLAYLIST")
				.map((op) => op.payload.filename),
		).toEqual(["trick-v360.m3u8", "trick-v540.m3u8"]);
	});

	it("permits a literal filename for one video and rejects it for multiple writers", () => {
		const plan = iframePlan("trick.m3u8");
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_IFRAME_FILENAME_COLLISION",
		);
		plan.muxings = plan.muxings.filter((muxing) => muxing.key !== "v540");
		plan.renditions = plan.renditions.filter(
			(rendition) => rendition.key !== "v540",
		);
		expect(
			validatePlan(plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		expect(hlsIframeUris(plan, hls(plan)).get("v360")).toBe("trick.m3u8");
		hls(plan).iframeFilename = "a128.m3u8";
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_IFRAME_FILENAME_COLLISION",
		);
		hls(plan).iframePlaylists = false;
		expect(validatePlan(plan).map((issue) => issue.code)).toContain(
			"PLAN_HLS_IFRAME_FILENAME_UNUSED",
		);
	});
});
