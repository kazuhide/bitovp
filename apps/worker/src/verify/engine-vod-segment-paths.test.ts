import {
	compileExpectedArtefacts,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json";
import { type EngineDeps, verifyArtefacts } from "./engine";

const credentialId = "00000000-0000-4000-8000-000000000010";
const literalDirectory = "job/{rand_chars:4}/";
const expandedDirectory = "job/abcd/";
const tsSegment = "segment_0.ts";
const fmp4Segment = "job/video/segment_0.m4s";

function expected(
	muxing: Record<string, unknown>,
	drm: Record<string, unknown>[] = [],
	perTitle = false,
) {
	const video = base.renditions.find(({ key }) => key === "v360");
	if (!video) throw new Error("Missing test rendition");
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: [
			perTitle
				? {
						...video,
						bitrate: null,
						mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
					}
				: video,
		],
		muxings: [{ key: "video", streamKey: "v360", segmentLength: 6, ...muxing }],
		drm,
		manifests: [],
		...(perTitle ? { perTitle: { h264Configuration: {} } } : {}),
	});
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	return compileExpectedArtefacts(plan);
}

function expectedTs(clearDir: string, aesDir: string, perTitle = false) {
	return expected(
		{
			kind: "TS",
			segmentNaming: "segment_%number%.ts",
			destination: { outputKey: "origin", path: clearDir },
		},
		[
			{
				kind: "AES",
				key: "video-aes",
				muxingKey: "video",
				method: "AES_128",
				credentialId,
				keyFileUri: "video.key",
				destination: { outputKey: "origin", path: aesDir },
			},
		],
		perTitle,
	);
}

function expectedFmp4(initSegmentName: string) {
	return expected({
		kind: "FMP4",
		destination: { outputKey: "origin", path: "job/video/" },
		initSegmentName,
		segmentNaming: "segment_%number%.m4s",
	});
}

function world(keys: string[], encryptedKey?: string) {
	const fetchConcatenated = vi.fn(async (_outputKey: string, keys: string[]) =>
		keys.join("+"),
	);
	const probe = vi.fn(async (path: string) => {
		if (path === encryptedKey || path === fmp4Segment)
			throw new Error(
				"The sample requires decryption or its initialization segment",
			);
		return {
			width: 640,
			height: 360,
			fps: 24,
			videoCodec: "h264",
			durationSec: 6,
		};
	});
	const deps: EngineDeps = {
		listAll: async (_outputKey, prefix) =>
			keys
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key, size: 128 })),
		fetchConcatenated,
		probe,
		fetchObject: vi.fn(),
		readText: vi.fn(),
		parseHls: vi.fn(),
		parseDash: vi.fn(),
		scanBoxes: vi.fn(),
	};
	return { deps, fetchConcatenated, probe };
}

it("probes the authored literal clear directory and verifies its separately named AES copy", async () => {
	const clear = literalDirectory + tsSegment;
	const encrypted = expandedDirectory + tsSegment;
	const fixture = world([clear, encrypted], encrypted);
	const report = await verifyArtefacts(
		expectedTs(literalDirectory, expandedDirectory),
		fixture.deps,
	);

	expect(fixture.probe.mock.calls).toEqual([[clear]]);
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "muxing:video:segments", verdict: "PASS" }),
			expect.objectContaining({
				id: "drm:video-aes:segments:origin",
				verdict: "PASS",
			}),
		]),
	);
});

it("does not substitute ciphertext for a missing literal clear directory", async () => {
	const encrypted = expandedDirectory + tsSegment;
	const fixture = world([encrypted], encrypted);
	const report = await verifyArtefacts(
		expectedTs(literalDirectory, expandedDirectory),
		fixture.deps,
	);

	expect(fixture.probe).not.toHaveBeenCalled();
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "muxing:video", verdict: "FAIL" }),
			expect.objectContaining({
				id: "drm:video-aes:segments:origin",
				verdict: "PASS",
			}),
		]),
	);
});

it("does not substitute clear media for a missing literal AES directory", async () => {
	const clear = expandedDirectory + tsSegment;
	const fixture = world([clear]);
	const report = await verifyArtefacts(
		expectedTs(expandedDirectory, literalDirectory),
		fixture.deps,
	);

	expect(fixture.probe.mock.calls).toEqual([[clear]]);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:video-aes:segments:origin",
			verdict: "FAIL",
		}),
	);
});

it("expands Per-Title directory variables while keeping a neighboring random filename token literal", async () => {
	const rungTemplate = "{height}p_{bitrate}_{uuid}/";
	const rung = "360p_400000_actual/";
	const clear = expandedDirectory + rung + tsSegment;
	const encrypted = literalDirectory + rung + tsSegment;
	const fixture = world([clear, encrypted], encrypted);
	const expected = expectedTs(
		expandedDirectory + rungTemplate,
		literalDirectory + rungTemplate,
		true,
	);
	const report = await verifyArtefacts(expected, fixture.deps);

	expect(fixture.probe.mock.calls).toEqual([[clear]]);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:video-aes:segments:origin",
			verdict: "PASS",
		}),
	);

	const missing = await verifyArtefacts(expected, world([clear]).deps);
	expect(missing.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:video-aes:segments:origin",
			verdict: "FAIL",
		}),
	);
});

it("assembles an fMP4 segment with its declared nested initialization object", async () => {
	const init = "job/video/headers/init.mp4";
	const decoy = "job/video/archive/headers/init.mp4";
	const fixture = world([decoy, init, fmp4Segment]);
	const report = await verifyArtefacts(
		expectedFmp4("headers/init.mp4"),
		fixture.deps,
	);

	expect(fixture.fetchConcatenated.mock.calls).toEqual([
		["origin", [init, fmp4Segment]],
	]);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
});

it.each([
	"init.mp4",
	"headers/init.mp4",
])("does not use another directory's initialization object for %s", async (name) => {
	const decoy = `job/video/archive/${name}`;
	const fixture = world([decoy, fmp4Segment]);
	const report = await verifyArtefacts(expectedFmp4(name), fixture.deps);

	expect(
		fixture.fetchConcatenated.mock.calls.flatMap(([, keys]) => keys),
	).not.toContain(decoy);
	expect(report.checks).toContainEqual(
		expect.objectContaining({ id: "muxing:video:init", verdict: "FAIL" }),
	);
});

it("probes only clear Per-Title segments under their literal path tokens", async () => {
	const rungTemplate = "{height}p_{bitrate}_{uuid}/";
	const rung = "360p_400000_actual/";
	const clear = literalDirectory + rung + tsSegment;
	const encrypted = expandedDirectory + rung + tsSegment;
	const fixture = world([clear, encrypted], encrypted);
	const report = await verifyArtefacts(
		expectedTs(
			literalDirectory + rungTemplate,
			expandedDirectory + rungTemplate,
			true,
		),
		fixture.deps,
	);

	expect(fixture.probe.mock.calls).toEqual([[clear]]);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "muxing:video:360p_400000_actual:segments",
			verdict: "PASS",
		}),
	);
});

it("probes the declared nested fMP4 paths within a Per-Title rung", async () => {
	const prefix = "job/video/360p_400000_actual/";
	const init = `${prefix}headers/init.mp4`;
	const segment = `${prefix}segments/segment_0.m4s`;
	const decoy = `${prefix}archive/headers/init.mp4`;
	const fixture = world([decoy, init, segment]);
	const report = await verifyArtefacts(
		expected(
			{
				kind: "FMP4",
				destination: {
					outputKey: "origin",
					path: "job/video/{height}p_{bitrate}_{uuid}/",
				},
				initSegmentName: "headers/init.mp4",
				segmentNaming: "segments/segment_%number%.m4s",
			},
			[],
			true,
		),
		fixture.deps,
	);

	expect(fixture.fetchConcatenated.mock.calls).toEqual([
		["origin", [init, segment]],
	]);
	expect(report.checks.filter(({ verdict }) => verdict === "FAIL")).toEqual([]);
});

it.each([
	["{bitrate}/", "400000/"],
	["{height}/{bitrate}/", "360/400000/"],
	["{width}/{bitrate}/", "640/400000/"],
])("does not match AES directory %s to the prefixed clear copy", async (tokens, expandedPath) => {
	const clear = `job/clear-${expandedPath}${tsSegment}`;
	const protectedKey = `job/${expandedPath}${tsSegment}`;
	const plan = expectedTs(`job/clear-${tokens}`, `job/${tokens}`, true);
	const loneClear = await verifyArtefacts(plan, world([clear]).deps);
	expect(loneClear.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:video-aes:segments:origin",
			verdict: "FAIL",
		}),
	);
	const fixture = world([clear, protectedKey], protectedKey);
	const both = await verifyArtefacts(plan, fixture.deps);
	expect(
		both.checks.find(({ id }) => id === "drm:video-aes:segments:origin"),
	).toEqual(
		expect.objectContaining({
			verdict: "PASS",
			detail: expect.stringContaining("1 AES-128 media object"),
		}),
	);
	expect(fixture.probe.mock.calls).toEqual([[clear]]);
});

it("counts fixed Per-Title rungs separately when destinations share only a listing prefix", async () => {
	const video = base.renditions.find(({ key }) => key === "v360");
	if (!video) throw new Error("Missing test rendition");
	const writers = [
		{ key: "low", bitrate: 300000 },
		{ key: "high", bitrate: 600000 },
	];
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: writers.map(({ key, bitrate }) => ({
			...video,
			key,
			bitrate: null,
			perTitleSettings: { minBitrate: bitrate, maxBitrate: bitrate },
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
		})),
		muxings: writers.map(({ key }) => ({
			kind: "TS",
			key,
			streamKey: key,
			segmentLength: 6,
			destination: { outputKey: "origin", path: `job/{bitrate}/${key}/` },
			segmentNaming: "segment_%number%.ts",
		})),
		drm: [],
		manifests: [],
		perTitle: { h264Configuration: {} },
	});
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const fixture = world(
		writers.map(({ key, bitrate }) => `job/${bitrate}/${key}/${tsSegment}`),
	);
	const report = await verifyArtefacts(
		compileExpectedArtefacts(plan),
		fixture.deps,
	);
	expect(report.checks.filter(({ id }) => id.endsWith(":rungs"))).toEqual(
		writers.map(({ key }) =>
			expect.objectContaining({
				id: `muxing:${key}:rungs`,
				verdict: "PASS",
				detail: expect.stringContaining("at least 1 rung directory"),
			}),
		),
	);
});

it.each([
	{ low: "job/300000/low/clip.mp4", accepted: true },
	{ low: undefined, accepted: false },
	{ low: "job/300000/low/archive/clip.mp4", accepted: false },
	{ low: "job/300000/low/old-clip.mp4", accepted: false },
])("verifies the exact whole-file path of each fixed Per-Title rung ($low)", async ({
	low,
	accepted,
}) => {
	const video = base.renditions.find(({ key }) => key === "v360");
	if (!video) throw new Error("Missing test rendition");
	const writers = [
		{ key: "low", bitrate: 300000 },
		{ key: "high", bitrate: 600000 },
	];
	const plan = encodingPlanSchema.parse({
		...base,
		renditions: writers.map(({ key, bitrate }) => ({
			...video,
			key,
			bitrate: null,
			perTitleSettings: { minBitrate: bitrate, maxBitrate: bitrate },
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
		})),
		muxings: writers.map(({ key }) => ({
			kind: "MP4",
			key,
			streamKey: key,
			destination: { outputKey: "origin", path: `job/{bitrate}/${key}/` },
			filename: "clip.mp4",
		})),
		drm: [],
		manifests: [],
		perTitle: { h264Configuration: {} },
	});
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	const high = "job/600000/high/clip.mp4";
	const fixture = world(low ? [low, high] : [high]);
	const report = await verifyArtefacts(
		compileExpectedArtefacts(plan),
		fixture.deps,
	);

	expect(fixture.probe.mock.calls).toEqual(
		accepted ? [[low], [high]] : [[high]],
	);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "muxing:high:600000/high:file",
			verdict: "PASS",
		}),
	);
	expect(
		report.checks.some(
			({ id, verdict }) =>
				(id === "muxing:low" || id.startsWith("muxing:low:")) &&
				verdict === "FAIL",
		),
	).toBe(!accepted);
});
