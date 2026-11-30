import {
	compileExpectedArtefacts,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { expect, it } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { parseDashText, parseHlsText } from "./adapters";
import { type EngineDeps, verifyArtefacts } from "./engine";

const credentialId = "00000000-0000-4000-8000-000000000010";
const firstUri = "audio.m3u8";
const first = { key: "a128", group: "first", uri: firstUri };
const second = { key: "a64", group: "second" };
function fixture(uri: string, alias: boolean) {
	const children = [first, { ...second, uri }];
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: children.map(({ key, group, uri }) => ({
			...base.renditions.find((rendition) => rendition.key === key),
			hlsMedia: { groupId: group, name: group, uri },
		})),
		muxings: children.map(({ key }) => ({
			kind: "TS",
			key,
			streamKey: key,
			segmentLength: 6,
			segmentNaming: "seg_%number%.ts",
		})),
		drm: children.map(({ key, group }) => ({
			kind: "AES",
			method: "AES_128",
			key: `${key}-aes`,
			muxingKey: key,
			credentialId,
			keyFileUri: "audio.key",
			destination: { outputKey: "origin", path: `job/${group}/` },
		})),
		manifests: [
			{
				kind: "HLS",
				key: "hls",
				drmKind: "AES",
				audioMuxingKind: "TS",
				destination: { outputKey: "origin", path: "job/" },
			},
		],
	});
	const media = (group: string) =>
		[
			"#EXTM3U",
			"#EXT-X-VERSION:4",
			"#EXT-X-TARGETDURATION:6",
			'#EXT-X-KEY:METHOD=AES-128,URI="audio.key"',
			"#EXTINF:6,",
			`${group}/seg_0.ts`,
			"#EXT-X-ENDLIST",
			"",
		].join("\n");
	const objects = new Map([
		[
			"job/stream.m3u8",
			[
				"#EXTM3U",
				"#EXT-X-VERSION:4",
				...children.map(
					({ group, uri }) =>
						`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${group}",NAME="${group}",URI="${uri}"`,
				),
				"",
			].join("\n"),
		],
		["job/first/seg_0.ts", "first ciphertext"],
		["job/second/seg_0.ts", "second ciphertext"],
		[`job/${firstUri}`, media(alias ? "second" : "first")],
	]);
	if (!alias) objects.set("job/other.m3u8", media("second"));
	return { plan, deps: mockedStorage(objects) };
}

function mockedStorage(objects: Map<string, string>): EngineDeps {
	const unexpectedProbe = async () => {
		throw new Error("Ciphertext must not be decoded");
	};
	return {
		listAll: async (_output, prefix) =>
			[...objects.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.map(([key, content]) => ({ key, size: content.length })),
		readText: async (_output, key) => {
			const text = objects.get(key);
			if (text === undefined) throw new Error("Missing test object");
			return text;
		},
		fetchObject: unexpectedProbe,
		fetchConcatenated: unexpectedProbe,
		probe: unexpectedProbe,
		scanBoxes: unexpectedProbe,
		parseHls: parseHlsText,
		parseDash: parseDashText,
	};
}

it.each([
	"%61udio.m3u8",
	"./audio.m3u8",
	"audio.m3u8",
])("rejects two AES writers sharing %s and detects the legacy collision with only the later playlist", async (uri) => {
	const { plan, deps } = fixture(uri, true);
	const report = await verifyArtefacts(compileExpectedArtefacts(plan), deps);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "manifest:hls:aes-child-routes",
			verdict: "FAIL",
			detail: expect.stringContaining("job/audio.m3u8"),
		}),
	);
	expect(
		report.checks.filter(
			({ id, verdict }) =>
				id.endsWith(":aes-segment-target") && verdict === "PASS",
		),
	).toEqual([]);
	// The authored names and groups still match independently of storage routing.
	const authoredUris = report.checks.filter(({ id }) =>
		/^manifest:hls:media:.*:uri$/.test(id),
	);
	expect(authoredUris.map(({ verdict }) => verdict)).toEqual(["PASS", "PASS"]);
	const issues = validatePlan(plan).filter(({ level }) => level === "error");
	expect(issues).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining("job/audio.m3u8"),
		}),
	);
});

it.each([
	"other.m3u8",
	"./other.m3u8",
	"%6Fther.m3u8",
])("independently verifies distinct encrypted child playlists including %s", async (uri) => {
	const { plan, deps } = fixture(uri, false);
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const report = await verifyArtefacts(compileExpectedArtefacts(plan), deps);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(
		report.checks.filter(
			({ id, verdict }) =>
				id.endsWith(":aes-segment-target") && verdict === "PASS",
		),
	).toHaveLength(2);
});

function perTitleFixture(
	audioUri: string,
	generatedUri = "video_400000.m3u8",
	audioVariant = true,
) {
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: [
			{
				...base.renditions[0],
				mode: "PER_TITLE_TEMPLATE",
				height: null,
				bitrate: null,
			},
			{
				...base.renditions[2],
				hlsMedia: { groupId: "audio", name: "Main", uri: audioUri },
			},
		],
		muxings: ["v360", "a128"].map((key) => ({
			kind: "TS",
			key,
			streamKey: key,
			segmentLength: 6,
			segmentNaming: "seg_%number%.ts",
		})),
		drm: [
			{ key: "video-aes", muxingKey: "v360", path: "job/video/{bitrate}/" },
			{ key: "audio-aes", muxingKey: "a128", path: "job/audio/" },
		].map(({ path, ...drm }) => ({
			...drm,
			kind: "AES",
			method: "AES_128",
			credentialId,
			keyFileUri: "content.key",
			destination: { outputKey: "origin", path },
		})),
		manifests: [
			{
				kind: "HLS",
				key: "hls",
				drmKind: "AES",
				videoMuxingKind: "TS",
				audioMuxingKind: "TS",
				audioVariantStreams: true,
				destination: { outputKey: "origin", path: "job/" },
			},
		],
		generation: { timing: "POST_ENCODING" },
		perTitle: { h264Configuration: { autoRepresentations: {} } },
	});
	const master = [
		"#EXTM3U",
		"#EXT-X-VERSION:4",
		`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",URI="${audioUri}"`,
		...(audioVariant
			? [
					'#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2",AUDIO="audio",CLOSED-CAPTIONS=NONE',
					audioUri,
				]
			: []),
		'#EXT-X-STREAM-INF:BANDWIDTH=376000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="audio",CLOSED-CAPTIONS=NONE',
		generatedUri,
		"",
	].join("\n");
	const media = (segment: string) =>
		[
			"#EXTM3U",
			"#EXT-X-VERSION:4",
			"#EXT-X-TARGETDURATION:6",
			'#EXT-X-KEY:METHOD=AES-128,URI="content.key"',
			"#EXTINF:6,",
			segment,
			"#EXT-X-ENDLIST",
			"",
		].join("\n");
	const audioKey = decodeURIComponent(
		new URL(audioUri, "https://objects.invalid/job/stream.m3u8").pathname.slice(
			1,
		),
	);
	const audioSegment = `${"../".repeat(audioKey.split("/").length - 2)}audio/seg_0.ts`;
	const objects = new Map([
		["job/stream.m3u8", master],
		["job/video/400000/seg_0.ts", "video ciphertext"],
		["job/audio/seg_0.ts", "audio ciphertext"],
		["job/video_400000.m3u8", media("video/400000/seg_0.ts")],
		[audioKey, media(audioSegment)],
	]);
	return { plan, objects, deps: mockedStorage(objects) };
}

it.each([
	["%76ideo_400000.m3u8", "video_400000.m3u8", true],
	["./video_400000.m3u8", "./video_400000.m3u8", true],
	["video_400000.m3u8", "video_400000.m3u8", false],
])("rejects authored audio %s sharing generated video %s (audio variant emitted: %s)", async (audioUri, generatedUri, audioVariant) => {
	const { plan, deps } = perTitleFixture(audioUri, generatedUri, audioVariant);
	const report = await verifyArtefacts(compileExpectedArtefacts(plan), deps);
	expect(report.failed).toBeGreaterThan(0);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "manifest:hls:aes-child-routes",
			verdict: "FAIL",
			detail: expect.stringContaining("job/video_400000.m3u8"),
		}),
	);
	expect(
		report.checks.filter(
			({ id, verdict }) =>
				id.endsWith(":aes-segment-target") && verdict === "PASS",
		),
	).toEqual([]);
	expect(
		report.checks
			.filter(({ id }) => /^manifest:hls:media:.*:uri$/.test(id))
			.map(({ verdict }) => verdict),
	).toEqual(["PASS"]);
	expect(validatePlan(plan)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining("job/video_400000.m3u8"),
		}),
	);
});

it.each([
	"audio.m3u8",
	"nested/video_400000.m3u8",
	"video_0400000.m3u8",
])("allows a generated video playlist alongside distinct authored audio %s", async (audioUri) => {
	const { plan, deps } = perTitleFixture(audioUri);
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const report = await verifyArtefacts(compileExpectedArtefacts(plan), deps);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
	expect(
		report.checks.filter(
			({ id, verdict }) =>
				id.endsWith(":aes-segment-target") && verdict === "PASS",
		),
	).toHaveLength(2);
});

it("reserves generated AES names against the generating master itself", () => {
	const { plan } = perTitleFixture("audio.m3u8");
	const master = plan.manifests[0];
	if (master?.kind !== "HLS") throw new Error("Missing HLS fixture");
	master.manifestName = "video_400000.m3u8";
	expect(validatePlan(plan)).toContainEqual(
		expect.objectContaining({
			code: "PLAN_HLS_MEDIA_URI_COLLISION",
			message: expect.stringContaining("job/video_400000.m3u8"),
		}),
	);
});

it.each([
	{ label: "same output", placement: "shared", path: "job/", conflict: true },
	{ label: "storage alias", placement: "alias", path: "job/", conflict: true },
	{
		label: "delivery mirror",
		placement: "mirror",
		path: "job/",
		conflict: true,
	},
	{
		label: "other storage",
		placement: "independent",
		path: "job/",
		conflict: false,
	},
	{
		label: "other folder",
		placement: "alias",
		path: "job/fmp4/",
		conflict: false,
	},
])("reserves the generated playlist against another master's authored URI on $label", ({
	placement,
	path,
	conflict,
}) => {
	const { plan } = perTitleFixture("audio.m3u8");
	const output = plan.outputs[0];
	if (output?.kind !== "S3") throw new Error("Missing S3 fixture");
	const outputKey = placement === "shared" ? output.key : "other";
	const copy = {
		...output,
		key: "other",
		bucket: placement === "alias" ? output.bucket : "other-bucket",
	};
	const mirror = { ...output, key: "mirror", bucket: "shared-mirror-bucket" };
	const next = encodingPlanSchema.parse({
		...plan,
		outputs: [
			...plan.outputs,
			...(outputKey === "other" ? [copy] : []),
			...(placement === "mirror" ? [mirror] : []),
		],
		deliveryMirrors:
			placement === "mirror" ? [{ outputKey: mirror.key }] : undefined,
		renditions: [
			...plan.renditions,
			{ ...base.renditions[1], hlsVariantUri: "video_400000.m3u8" },
			{
				...base.renditions[3],
				hlsMedia: {
					groupId: "other-audio",
					name: "Other",
					uri: "other-audio.m3u8",
				},
			},
		],
		muxings: [
			...plan.muxings,
			...base.muxings
				.filter(({ key }) => key === "v540" || key === "a64")
				.map((muxing) => ({
					...muxing,
					destination: { outputKey, path: `${path}${muxing.key}/` },
				})),
		],
		manifests: [
			...plan.manifests,
			{
				kind: "HLS",
				key: "another",
				manifestName: "another.m3u8",
				videoMuxingKind: "FMP4",
				audioMuxingKind: "FMP4",
				audioGroupId: "other-audio",
				destination: { outputKey, path },
			},
		],
	});
	const errors = validatePlan(next).filter(({ level }) => level === "error");
	const collisions = errors.filter(
		({ code, message }) =>
			code === "PLAN_HLS_MEDIA_URI_COLLISION" &&
			message.includes("job/video_400000.m3u8"),
	);
	expect(errors).toEqual(collisions);
	expect(collisions).toHaveLength(conflict ? 1 : 0);
});

it.each([
	{ resolution: "1280x720", codecs: "avc1.64001e,mp4a.40.2", failures: [] },
	{
		resolution: "960x540",
		codecs: "avc1.64001e,mp4a.40.2",
		failures: ["manifest:hls:variant:v540:resolution"],
	},
	{
		resolution: undefined,
		codecs: "mp4a.40.2",
		failures: ["manifest:hls:variant:v540:codec"],
	},
])("identifies a width-only fixed writer with RESOLUTION $resolution and CODECS $codecs", async ({
	resolution,
	codecs,
	failures,
}) => {
	const { plan, objects, deps } = perTitleFixture("audio.m3u8");
	const next = encodingPlanSchema.parse({
		...plan,
		renditions: [
			...plan.renditions,
			{
				...base.renditions[1],
				height: null,
				width: 1280,
				hlsVariantUri: "fixed-width.m3u8",
			},
		],
		muxings: [
			...plan.muxings,
			{
				kind: "TS",
				key: "v540",
				streamKey: "v540",
				segmentLength: 6,
				segmentNaming: "seg_%number%.ts",
			},
		],
		drm: [
			...plan.drm,
			{
				...plan.drm[0],
				key: "fixed-aes",
				muxingKey: "v540",
				destination: { outputKey: "origin", path: "job/fixed/" },
			},
		],
	});
	const master = objects.get("job/stream.m3u8");
	const generated = objects.get("job/video_400000.m3u8");
	if (!master || !generated) throw new Error("Missing playlist fixture");
	objects.set(
		"job/stream.m3u8",
		[
			master,
			`#EXT-X-STREAM-INF:BANDWIDTH=650000,${resolution ? `RESOLUTION=${resolution},` : ""}CODECS="${codecs}",AUDIO="audio",CLOSED-CAPTIONS=NONE`,
			"fixed-width.m3u8",
			"",
		].join("\n"),
	);
	objects.set(
		"job/fixed-width.m3u8",
		generated.replace("video/400000/", "fixed/"),
	);
	objects.set("job/fixed/seg_0.ts", "fixed ciphertext");
	const report = await verifyArtefacts(compileExpectedArtefacts(next), deps);
	expect(
		report.checks
			.filter(({ verdict }) => verdict === "FAIL")
			.map(({ id }) => id),
	).toEqual(failures);
	if (failures.length === 0)
		expect(report.checks).toContainEqual(
			expect.objectContaining({
				id: "manifest:hls:child:fixed-width-m3u8:aes-segment-target",
				verdict: "PASS",
			}),
		);
});
