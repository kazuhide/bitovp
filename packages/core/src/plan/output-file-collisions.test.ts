import { describe, expect, it } from "vitest";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "../wizard/build-plan";
import { compilePlan } from "./compiler";
import {
	outputFileCollisions,
	qcMirrorOutputCollisions,
} from "./output-file-collisions";
import { retainedVodOutputConflict } from "./retained-vod-outputs";
import { type EncodingPlan, encodingPlanSchema } from "./schema";
import { initStepLog } from "./steplog";
import { validatePlan } from "./validate";

/**
 * A plan can be valid in every reference and still write two outputs to one
 * file. These pin where that is caught and — as much — where it is not: a plan
 * whose files only look alike must keep passing.
 */

const IN = "00000000-0000-4000-8000-000000000001";
const OUT = "00000000-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000003";

type Muxing = Record<string, unknown>;

const mp4 = (
	key: string,
	streamKey: string,
	path: string,
	filename: string,
) => ({
	key,
	kind: "MP4",
	streamKey,
	filename,
	destination: { outputKey: "origin", path },
});

function plan(
	muxings: Muxing[],
	extra: Record<string, unknown> = {},
): EncodingPlan {
	return encodingPlanSchema.parse({
		planVersion: 1,
		name: "files",
		bitmovin: {},
		inputs: [{ key: "main", kind: "S3", credentialId: IN, bucket: "in" }],
		outputs: [{ key: "origin", kind: "S3", credentialId: OUT, bucket: "out" }],
		ingest: [
			{
				key: "video",
				inputKey: "main",
				inputPath: "master.mov",
				selectionMode: "VIDEO_RELATIVE",
				position: 0,
			},
		],
		renditions: [
			{
				key: "v1080",
				ingestKey: "video",
				codec: "H264",
				height: 1080,
				bitrate: 8_000_000,
			},
			{
				key: "v540",
				ingestKey: "video",
				codec: "H264",
				height: 540,
				bitrate: 2_000_000,
			},
		],
		muxings,
		manifests: [],
		generation: { timing: "POST_ENCODING" },
		...extra,
	});
}

const collisions = (source: Parameters<typeof outputFileCollisions>[0]) =>
	outputFileCollisions(source).map((issue) => issue.path);

describe("Azure delivery object ownership", () => {
	const first = {
		key: "origin",
		kind: "AZURE",
		credentialId: OUT,
		container: "media",
		expectedAccountName: "firstacct",
	};
	const alias = { ...first, key: "copy", credentialId: OTHER };
	const outputs = [first, alias];
	const destination = { outputKey: "origin", path: "media" };
	const copy = { outputKey: "copy", path: "media/" };
	const paired = (
		left: Muxing,
		right: Muxing,
		extra: Record<string, unknown> = {},
	) =>
		plan(
			[
				{ key: "hd", streamKey: "v1080", destination, ...left },
				{ key: "sd", streamKey: "v540", destination: copy, ...right },
			],
			{ outputs, ...extra },
		);
	const error = expect.objectContaining({
		code: "PLAN_OUTPUT_FILE_COLLISION",
		level: "error",
	});

	it.each([
		["", "media/main.mp4", "media", "main.mp4"],
		["/", "media/main.mp4", "media/", "main.mp4"],
		["/media", "main.mp4", "media", "main.mp4"],
		["", "main.mp4", "/", "main.mp4"],
		["media", "/main.mp4", "media//", "main.mp4"],
	])("reserves the same Azure blob across directory and filename splits %j %j %j %j", (aPath, aFile, bPath, bFile) => {
		const left = {
			kind: "MP4",
			filename: aFile,
			destination: { ...destination, path: aPath },
		};
		const right = {
			kind: "MP4",
			filename: bFile,
			destination: { ...copy, path: bPath },
		};
		for (const source of [paired(left, right), paired(right, left)]) {
			for (const level of ["error", "warning"] as const)
				expect(outputFileCollisions(source, level)).toEqual([error]);
		}
		expect(
			collisions(
				paired(left, right, {
					outputs: [first, { ...alias, expectedAccountName: "otheracct" }],
				}),
			),
		).toEqual([]);
	});
	it("retains literal empty blob components and uses the mirror's own path rules", () => {
		const root = {
			kind: "MP4",
			filename: "media/main.mp4",
			destination: { ...destination, path: "" },
		};
		const nested = {
			kind: "MP4",
			filename: "main.mp4",
			destination: { ...copy, path: "media//" },
		};
		expect(outputFileCollisions(paired(root, nested))).toEqual([
			expect.objectContaining({ level: "warning" }),
		]);
		const backup = { ...first, key: "backup", container: "backup" };
		const fanout = paired(
			root,
			{ ...nested, destination: { ...copy, path: "/media/" } },
			{
				outputs: [
					{ kind: "S3", key: "origin", credentialId: IN, bucket: "b" },
					alias,
					backup,
				],
				deliveryMirrors: [{ outputKey: "backup" }],
			},
		);
		expect(outputFileCollisions(fanout, "warning")).toEqual([error]);
	});
	const formats = {
		FMP4: {},
		CMAF: {},
		TS: {},
		WEBM: {},
		CHUNKED_TEXT: {},
		PACKED_AUDIO: {
			segmentLength: 6,
			segmentNamingTemplate: "audio_%number%.aac",
		},
		SEGMENTED_RAW: { segmentLength: 6, segmentNaming: "audio_%number%.aac" },
		TEXT: { filename: "captions.vtt" },
		MP4: { filename: "movie.mp4" },
		PROGRESSIVE_TS: { filename: "movie.ts" },
		PROGRESSIVE_MOV: { filename: "movie.mov" },
		PROGRESSIVE_WEBM: { filename: "movie.webm" },
		PROGRESSIVE_WAV: { filename: "music.wav" },
		BROADCAST_TS: { filename: "movie.ts" },
		MP3: { filename: "music.mp3" },
		MXF: { filename: "movie.mxf" },
	} satisfies Record<EncodingPlan["muxings"][number]["kind"], Muxing>;

	it.each(
		Object.entries(formats),
	)("checks %s on the actual account and container, including retry", (kind, fields) => {
		const muxing = { kind, ...fields };
		const source = paired(muxing, muxing);
		expect(outputFileCollisions(source, "warning")).toMatchObject([
			{
				level: "error",
				code:
					kind === "SEGMENTED_RAW"
						? "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION"
						: "PLAN_OUTPUT_FILE_COLLISION",
			},
		]);
		for (const other of [
			{ ...alias, expectedAccountName: "otheracct" },
			{ ...alias, container: "other" },
		])
			expect(
				collisions(paired(muxing, muxing, { outputs: [first, other] })),
			).toEqual([]);
		expect(
			collisions(
				paired(muxing, { ...muxing, destination: { ...copy, path: "other" } }),
			),
		).toEqual([]);
	});

	it.each([
		["parts/17/seg_17.ts", true],
		["parts/17/seg_18.ts", false],
		["parts//17/seg_17.ts", false],
		["parts/17/seg_17.TS", false],
	] as const)("matches the actual segment language against %s", (filename, overlap) => {
		const source = paired(
			{ kind: "TS", segmentNaming: "parts/%number%/seg_%number%.ts" },
			{ kind: "MP4", filename },
		);
		for (const muxings of [source.muxings, [...source.muxings].reverse()])
			expect(outputFileCollisions({ ...source, muxings })).toEqual(
				overlap ? [error] : [],
			);
	});

	it("uses effective init and segment templates and ignores retained progressive WebM fields", () => {
		const fragmented = {
			kind: "FMP4",
			initSegmentNameTemplate: "init-{rand_chars:3}.mp4",
			segmentNamingTemplate: "alt-%number%.m4s",
		};
		for (const filename of ["init-a0Z.mp4", "alt-2.m4s"])
			expect(
				outputFileCollisions(paired(fragmented, { kind: "MP4", filename })),
			).toEqual([error]);
		for (const filename of ["init.mp4", "segment_7.m4s"])
			expect(collisions(paired(fragmented, { kind: "MP4", filename }))).toEqual(
				[],
			);
		const progressive = { kind: "WEBM", progressive: true };
		expect(collisions(paired({ kind: "WEBM" }, progressive))).toEqual([]);
		expect(
			outputFileCollisions(
				paired(progressive, { kind: "MP4", filename: "output.webm" }),
			),
		).toEqual([error]);
	});

	const crossed = ["video/{bitrate}/200000", "video/100000/{bitrate}"] as const;
	const title = {
		renditions: ["v1080", "v540"].map((key, i) => ({
			key,
			ingestKey: "video",
			codec: "H264",
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			height: i ? 540 : 1080,
			bitrate: null,
		})),
		perTitle: { h264Configuration: { minBitrate: 100000, maxBitrate: 400000 } },
	};
	const perTitleFiles = (a: string, b: string) =>
		paired(
			{
				kind: "MP4",
				filename: "main.mp4",
				destination: { ...destination, path: a },
			},
			{ kind: "MP4", filename: "main.mp4", destination: { ...copy, path: b } },
			title,
		);
	const leftId = "80000000-0000-4000-a000-000000000001";
	const rightId = "80000000-0000-4000-a000-000000000002";

	it.each([
		[...crossed, true],
		["{bitrate}/{bitrate}/200000", "100000/100000/{bitrate}", true],
		["{bitrate}/{bitrate}/200000", "100000/300000/{bitrate}", false],
		["{bitrate}/{height}/200000", "100000/1080/{bitrate}", true],
		["{bitrate}/{height}/200000", "100000/540/{bitrate}", false],
		["v/{bitrate}", "v/{bitrate}", true],
		["v/{height}p_{bitrate}", "v/{height}p_{bitrate}", false],
		["v/{uuid}_{uuid}", "v/{uuid}_{uuid}", false],
		[`v/{uuid}-{uuid}/${rightId}`, `v/${leftId}-${leftId}/{uuid}`, true],
		[`v/{uuid}-{uuid}/${rightId}`, `v/${leftId}-${rightId}/{uuid}`, false],
		["v/{bitrate}/separate", "v/100000/{bitrate}", false],
		["v/{bitrate}//200000", "v/100000/{bitrate}", false],
	] as const)("compares independent Per-Title folders %s and %s in both orders", (a, b, conflicts) => {
		const fixture = perTitleFiles(a, b);
		for (const muxings of [fixture.muxings, [...fixture.muxings].reverse()]) {
			const source = { ...fixture, muxings };
			const expected = conflicts ? [error] : [];
			expect(
				validatePlan(source).filter((issue) => issue.level === "error"),
			).toEqual(expected);
			expect(outputFileCollisions(source, "warning")).toEqual(expected);
		}
	});

	it("keeps copies of one flexible result in the same UUID namespace", () => {
		const source = perTitleFiles("video/{uuid}", "video/{uuid}");
		const flexible = encodingPlanSchema.parse({
			...source,
			renditions: source.renditions.map((r) => ({
				...r,
				mode: "PER_TITLE_TEMPLATE",
				height: null,
			})),
		});
		expect(outputFileCollisions(flexible)).toEqual([]);
		expect(
			outputFileCollisions({
				...flexible,
				muxings: flexible.muxings.map((m) => ({ ...m, streamKey: "v1080" })),
			}),
		).toEqual([error]);
	});

	it.each([
		["parts/1/seg_1.m4s", true],
		["parts/1/seg_2.m4s", false],
	] as const)("binds repeated segment indices across intersecting folders for %s", (filename, conflict) => {
		const source = paired(
			{
				kind: "FMP4",
				destination: { ...destination, path: crossed[0] },
				segmentNaming: "parts/%number%/seg_%number%.m4s",
			},
			{ kind: "MP4", filename, destination: { ...copy, path: crossed[1] } },
			title,
		);
		expect(outputFileCollisions(source)).toEqual(conflict ? [error] : []);
	});

	it("checks independent Per-Title results again on a common delivery mirror", () => {
		const source = encodingPlanSchema.parse({
			...perTitleFiles(...crossed),
			outputs: [
				first,
				{ ...alias, expectedAccountName: "otheracct" },
				{ ...first, key: "backup", container: "archive" },
			],
		});
		expect(outputFileCollisions(source)).toEqual([]);
		expect(
			outputFileCollisions({
				...source,
				deliveryMirrors: [{ outputKey: "backup" }],
			}),
		).toEqual([error]);
	});

	it.each([
		"init-a0Z.mp4",
		"alt-2.m4s",
	])("checks Per-Title DRM naming templates against a second rendition's %s", (filename) => {
		const source = paired(
			{
				kind: "FMP4",
				destination: undefined,
				initSegmentNameTemplate: "init-{rand_chars:3}.mp4",
				segmentNamingTemplate: "alt-%number%.m4s",
			},
			{ kind: "MP4", filename, destination: { ...copy, path: crossed[1] } },
			{
				...title,
				drm: [
					{
						key: "encrypted",
						kind: "FAIRPLAY",
						muxingKey: "hd",
						credentialId: IN,
						iv: "0".repeat(32),
						uri: "skd://key",
						destination: { ...destination, path: crossed[0] },
					},
				],
			},
		);
		expect(outputFileCollisions(source)).toEqual([error]);
	});

	it("reserves the same result directories for BIF supplements and HLS variants", () => {
		const fixture = (a: string, b: string) =>
			plan(
				[
					{
						kind: "MP4",
						key: "hd",
						streamKey: "v1080",
						filename: "video_150000.m3u8",
						destination: { ...destination, path: a },
					},
				],
				{
					...title,
					outputs,
					supplements: [
						{
							key: "index",
							kind: "BIF",
							renditionKey: "v540",
							width: 160,
							distance: 3,
							filename: "video_150000.m3u8",
							destination: { ...copy, path: b },
						},
					],
					manifests: [
						{
							key: "hls",
							kind: "HLS",
							destination: { ...copy, path: "video/100000/200000" },
						},
					],
				},
			);
		expect(collisions(fixture(...crossed))).toEqual([
			"manifests[0]",
			"supplements[0].destination",
		]);
		expect(collisions(fixture("video/{uuid}", "video/{uuid}"))).toEqual([]);
	});

	it("compares a DRM-only FMP4 destination with a clear writer", () => {
		const source = paired(
			{ kind: "FMP4", destination: undefined },
			{ kind: "MP4", filename: "init.mp4" },
			{
				drm: [
					{
						key: "protected",
						kind: "FAIRPLAY",
						muxingKey: "hd",
						credentialId: IN,
						iv: "0".repeat(32),
						uri: "skd://key",
						destination,
					},
				],
			},
		);
		expect(outputFileCollisions(source)).toEqual([error]);
	});

	it("keeps conditional writers only when their conditions prove exclusivity", () => {
		const base = paired({ kind: "FMP4" }, { kind: "FMP4" });
		const conditional = (operator: string) =>
			encodingPlanSchema.parse({
				...base,
				renditions: base.renditions.map((r, i) => ({
					...r,
					conditions: {
						attribute: "HEIGHT",
						operator: i ? operator : "LESS_THAN",
						value: "1080",
					},
				})),
			});
		expect(collisions(conditional("GREATER_THAN_OR_EQUAL"))).toEqual([]);
		expect(outputFileCollisions(conditional("LESS_THAN"))).toEqual([error]);
	});

	it.each([
		{ kind: "DASH", manifestName: "init.mp4" },
		{ kind: "HLS", manifestName: "segment_77.m4s" },
		{ kind: "SMOOTH", clientManifestName: "init.mp4" },
		{ kind: "SMOOTH", serverManifestName: "segment_0.m4s" },
	])("reserves the declared manifest file for $kind", (manifest) => {
		const source = plan(
			[{ kind: "FMP4", key: "hd", streamKey: "v1080", destination }],
			{ outputs, manifests: [{ key: "main", ...manifest, destination: copy }] },
		);
		expect(outputFileCollisions(source)).toEqual([error]);
		expect(
			outputFileCollisions(
				encodingPlanSchema.parse({ ...source, qc: { only: true, vmaf: true } }),
			),
		).toEqual([]);
	});

	it("resolves generated HLS children relative to the nested master", () => {
		const main = {
			kind: "HLS",
			key: "main",
			destination: copy,
			manifestName: "nested/stream.m3u8",
		};
		const source = (path: string) =>
			plan(
				[
					{
						kind: "TS",
						key: "hd",
						streamKey: "v1080",
						segmentNaming: "video_%number%.m3u8",
						destination: { ...destination, path },
					},
				],
				{ outputs, manifests: [main] },
			);
		expect(outputFileCollisions(source("media/nested"))).toEqual([error]);
		expect(collisions(source("media"))).toEqual([]);
	});

	it.each([
		["asset.json", "asset_ja.json"],
		["asset.scene.json", "asset.scene_ja.json"],
		["summary", "summary_ja"],
	])("reserves every localized description of %s on the actual Azure destination", (filename, localized) => {
		const candidate = (name: string, account = first.expectedAccountName) =>
			plan([mp4("main", "v1080", "media", name)], {
				outputs: [first, { ...alias, expectedAccountName: account }],
				aiSceneAnalysis: {
					assetDescription: { filename, destination: copy },
					outputLanguageCodes: ["ja", "en", "ja"],
				},
			});
		expect(outputFileCollisions(candidate(localized))).toEqual([error]);
		expect(outputFileCollisions(candidate(filename))).toEqual([error]);
		expect(outputFileCollisions(candidate(localized, "differentacct"))).toEqual(
			[],
		);
		expect(outputFileCollisions(candidate("asset_en.json"))).toEqual([]);
		expect(outputFileCollisions(candidate("asset_fr.json"))).toEqual([]);
	});
	it("checks generated and ordinary file writers on shared Azure storage", () => {
		const source = (filename: string) =>
			plan([mp4("main", "v1080", "media", filename)], {
				outputs,
				supplements: [
					{
						kind: "WEBVTT_SIDECAR",
						key: "cc",
						inputKey: "main",
						inputPath: "captions.vtt",
						segmentation: { segmentLength: 6 },
						destination: copy,
					},
				],
				thumbnails: [
					{
						key: "preview",
						streamKey: "v1080",
						width: 100,
						interval: 5,
						pattern: "snap_%number%.jpg",
						destination: copy,
					},
				],
				sprites: [
					{
						key: "timeline",
						streamKey: "v1080",
						width: 100,
						distance: 4,
						imagesPerFile: 8,
						filename: "tiles.jpg",
						vttName: "index.vtt",
						destination: copy,
					},
				],
			});
		for (const filename of [
			"fileSequence1.webvtt",
			"snap_2.jpg",
			"tiles.jpg",
			"index.vtt",
		])
			expect(outputFileCollisions(source(filename))).toEqual([error]);
		expect(collisions(source("captions.vtt"))).toEqual([]);
	});

	it.each([
		["still_3_0.jpg", true],
		["still_25_5.jpg", true],
		["still_3.jpg", true],
		["still_3_%number%.jpg", true],
		["still_3_.jpg", false],
		["still_3__0.jpg", false],
		["still_3_0_1.jpg", false],
	] as const)("compares thumbnail positions with a sprite writing %s over the same Azure account", (filename, expected) => {
		const source = plan([mp4("main", "v1080", "media", "main.mp4")], {
			outputs,
			thumbnails: [
				{
					key: "still",
					streamKey: "v1080",
					width: 100,
					positions: [3, 25.5],
					pattern: "still_%number%.jpg",
					destination,
				},
			],
			sprites: [
				{
					key: "tile",
					streamKey: "v540",
					width: 100,
					distance: 3,
					imagesPerFile: 1,
					filename,
					destination: copy,
				},
			],
		});
		expect(collisions(source)).toEqual(expected ? ["sprites[0].filename"] : []);
		expect(
			collisions({
				...source,
				outputs: source.outputs.map((output) =>
					output.key === "copy"
						? { ...output, expectedAccountName: "otheracct" }
						: output,
				),
			}),
		).toEqual([]);
	});

	it("reserves runtime HLS Per-Title variants and preserves independent output directories", () => {
		const template = paired(
			{ kind: "FMP4", destination: { ...destination, path: "video/{uuid}" } },
			{ kind: "MP4", filename: "video_480000.m3u8" },
			{
				manifests: [
					{ kind: "HLS", key: "master", destination, videoMuxingKind: "FMP4" },
				],
			},
		);
		const source = encodingPlanSchema.parse({
			...template,
			renditions: template.renditions.map((r) =>
				r.key === "v1080"
					? { ...r, mode: "PER_TITLE_TEMPLATE", height: null, bitrate: null }
					: r,
			),
		});
		expect(outputFileCollisions(source)).toEqual([error]);
		expect(collisions({ ...source, manifests: [] })).toEqual([]);
	});

	it("reserves manifest-to-manifest aliases, shared delivery mirrors and the AI object's own storage", () => {
		const output = { ...first, key: "backup", container: "backup" };
		const dash = { kind: "DASH", key: "dash", destination };
		const hls = {
			kind: "HLS",
			key: "hls",
			manifestName: "stream.mpd",
			destination: copy,
		};
		const assetDescription = { filename: "stream.mpd", destination: copy };
		const independent = [
			first,
			{ ...alias, expectedAccountName: "otheracct" },
			output,
		];
		const deliveryMirrors = [{ outputKey: "backup" }];
		const fixture = (settings: Record<string, unknown>) =>
			plan([mp4("movie", "v1080", "elsewhere", "film.mp4")], {
				outputs,
				manifests: [dash, hls],
				...settings,
			});
		expect(outputFileCollisions(fixture({}))).toEqual([error]);
		expect(collisions(fixture({ outputs: independent }))).toEqual([]);
		expect(
			outputFileCollisions(fixture({ outputs: independent, deliveryMirrors })),
		).toEqual([error]);
		expect(
			collisions(
				fixture({
					outputs: independent,
					deliveryMirrors,
					manifests: [dash],
					aiSceneAnalysis: { assetDescription },
				}),
			),
		).toEqual([]);
		expect(
			outputFileCollisions(
				fixture({ manifests: [dash], aiSceneAnalysis: { assetDescription } }),
			),
		).toEqual([error]);
	});
});

describe("compiler-generated QC mirrors", () => {
	const file = mp4("full", "v1080", "media/qc", "v1080.mp4");
	const collision = expect.objectContaining({
		code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
		level: "error",
		message: expect.stringContaining("media/qc/v1080.mp4"),
	});

	it.each([
		{ vmaf: true },
		{ vmaf: false, psnr: true },
		{ vmaf: false, banding: true },
	])("rejects an implicit mirror that would overwrite its own delivery for %o", (metrics) => {
		const source = plan([file], { qc: { ...metrics, mirrorPath: "media" } });
		expect(validatePlan(source)).toContainEqual(collision);
		expect(outputFileCollisions(source, "warning")).toContainEqual(collision);
	});

	it("only reserves the files that will be written", () => {
		for (const qc of [
			{ vmaf: true, only: true, mirrorPath: "media" },
			{ vmaf: false, mirrorPath: "media" },
			{ vmaf: true, mirrorPath: "other" },
			{ vmaf: true },
		])
			expect(collisions(plan([file], { qc }))).toEqual([]);
	});

	const primary = mp4("full", "v1080", "media", "full.mp4");
	const alias = {
		...mp4("proxy", "v540", "media/qc", "v1080.mp4"),
		destination: { outputKey: "alias", path: "/media//qc/" },
	};
	const origin = {
		key: "origin",
		kind: "S3",
		credentialId: OUT,
		bucket: "media",
	};
	const second = { ...origin, key: "alias", credentialId: OTHER };
	const qc = { vmaf: true };
	it.each([
		"description",
		"supplement",
	] as const)("protects the QC file against a retained QC-only %s write", (kind) => {
		const destination = { outputKey: "origin", path: "analysis/qc" };
		const target = { filename: "v1080.mp4", destination };
		const source = plan([primary], {
			qc: { only: true, vmaf: true, mirrorPath: "analysis" },
			...(kind === "description"
				? { aiSceneAnalysis: { assetDescription: target } }
				: {
						supplements: [
							{
								key: "scrub",
								kind: "BIF",
								renditionKey: "v1080",
								width: 240,
								distance: 3,
								...target,
							},
						],
					}),
		});
		// Admission rejects these combinations. Historical jobs re-use
		// their compiled steps and check collisions without full validation.
		expect(validatePlan(source)).toContainEqual(
			expect.objectContaining({
				code:
					kind === "description"
						? "PLAN_QC_ONLY_FORBIDDEN_RESOURCE"
						: "PLAN_SUPPLEMENT_QC_ONLY",
			}),
		);
		const compiled = compilePlan(source);
		expect(
			compiled.find((op) => op.step === "qc-muxing:v1080")?.payload,
		).toMatchObject({ filename: target.filename, outputPath: "analysis/qc/" });
		if (kind === "description") {
			expect(
				compiled.find((op) => op.kind === "START_ENCODING")?.payload,
			).toMatchObject({
				aiSceneAnalysis: {
					features: { assetDescription: { filename: target.filename } },
				},
			});
		} else {
			expect(
				compiled.find((op) => op.step === "supplement:scrub")?.payload,
			).toMatchObject({ supplement: { filename: target.filename } });
		}
		const issue = expect.objectContaining({
			level: "error",
			code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
			path:
				kind === "description"
					? "aiSceneAnalysis.assetDescription.filename"
					: "supplements[0].destination",
		});
		expect(qcMirrorOutputCollisions(source)).toContainEqual(issue);
		expect(retainedVodOutputConflict(source, initStepLog(compiled))).toEqual(
			issue,
		);
		expect(
			collisions(
				encodingPlanSchema.parse({
					...source,
					qc: { ...source.qc, mirrorPath: "separate" },
				}),
			),
		).toEqual([]);
	});

	it("checks QC-only descriptions on copies and leaves dropped delivery outputs unclaimed", () => {
		const destination = { outputKey: "alias", path: "media/qc" };
		const source = plan([file], {
			qc: { only: true, vmaf: true, mirrorPath: "media" },
			outputs: [origin, { ...second, bucket: "different" }],
			aiSceneAnalysis: {
				assetDescription: { filename: "v1080.mp4", destination },
			},
		});
		expect(collisions(source)).toEqual([]);
		expect(
			collisions({ ...source, deliveryMirrors: [{ outputKey: "alias" }] }),
		).toEqual(["aiSceneAnalysis.assetDescription.filename"]);
	});
	it("reserves a retained QC-only supplement on Azure for copies and other ancillary writes", () => {
		const extra = {
			key: "extra",
			kind: "AZURE",
			credentialId: OTHER,
			container: "clips",
			expectedAccountName: "firstacct",
		};
		const target = {
			filename: "sample.bif",
			destination: { outputKey: "extra", path: "tracks" },
		};
		const source = plan([primary], {
			qc: { only: true, vmaf: true, mirrorPath: "analysis" },
			outputs: [origin, extra, { ...extra, key: "backup", credentialId: OUT }],
			supplements: [
				{
					key: "scrub",
					kind: "BIF",
					renditionKey: "v1080",
					width: 240,
					distance: 3,
					...target,
				},
			],
		});
		expect(collisions(source)).toEqual([]);
		expect(
			collisions({ ...source, deliveryMirrors: [{ outputKey: "backup" }] }),
		).toContain("deliveryMirrors[0].outputKey");
		expect(
			collisions(
				encodingPlanSchema.parse({
					...source,
					aiSceneAnalysis: { assetDescription: target },
				}),
			),
		).toHaveLength(1);
	});
	it("reserves the default mirror directory through storage aliases and delivery fan-out", () => {
		for (const outputs of [
			[origin, second],
			[origin, { ...second, kind: "S3_ROLE_BASED" }],
			[origin, { ...second, kind: "GENERIC_S3" }],
			[
				{ ...origin, kind: "GCS" },
				{ ...second, kind: "GCS_SERVICE_ACCOUNT" },
			],
		])
			expect(
				outputFileCollisions(plan([primary, alias], { outputs, qc })),
			).toContainEqual(collision);
		for (const other of [
			{ ...second, bucket: "elsewhere" },
			{ ...second, kind: "GCS" },
		]) {
			const outputs = [origin, other];
			expect(collisions(plan([primary, alias], { outputs, qc }))).toEqual([]);
			expect(
				outputFileCollisions(
					plan([primary, alias], {
						outputs: [
							...outputs,
							{ ...origin, key: "backup", bucket: "backup" },
						],
						deliveryMirrors: [{ outputKey: "backup" }],
						qc,
					}),
				),
			).toContainEqual(collision);
		}
	});

	it("distinguishes Azure accounts by their pins even when credentials differ", () => {
		const first = {
			key: "origin",
			kind: "AZURE",
			credentialId: OUT,
			container: "media",
			expectedAccountName: "firstacct",
		};
		const second = { ...first, key: "alias", credentialId: OTHER };
		expect(
			outputFileCollisions(
				plan([primary, alias], { outputs: [first, second], qc }),
			),
		).toContainEqual(collision);
		expect(
			collisions(
				plan([primary, alias], {
					outputs: [first, { ...second, expectedAccountName: "secondacct" }],
					qc,
				}),
			),
		).toEqual([]);
	});

	it.each([
		["media/{height}p/{bitrate}/qc", "media/360p/{bitrate}", true],
		["media/360p/{bitrate}/qc", "media/{height}p/{bitrate}", true],
		["media/720p/{bitrate}/qc", "media/{height}p/{bitrate}", false],
		["media/{height}p/{bitrate}/qc", "media/720p/{bitrate}", false],
		// An observer does not know the generated bitrate. The keys need to
		// be distinguishable even if only the delivery file was captured.
		["media/{bitrate}/100000/qc", "media/200000/{bitrate}", true],
		["media/{bitrate}/100000/qc", "media/100000/{bitrate}", true],
		["media/{width}/{uuid}/qc", "media/640/{uuid}", true],
		["media/{width}/{uuid}/qc", "media/1280/{uuid}", false],
	] as const)("compares expanded fixed Per-Title writers %s and %s", (path, mirrorPath, conflicts) => {
		const source = plan(
			[
				{
					key: "video-mux",
					kind: "FMP4",
					streamKey: "v360",
					initSegmentName: "v360.mp4",
					destination: { outputKey: "origin", path },
				},
			],
			{
				renditions: [
					{
						key: "v360",
						ingestKey: "video",
						codec: "H264",
						mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
						height: 360,
						width: 640,
						bitrate: null,
					},
				],
				perTitle: {
					h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
				},
				qc: { vmaf: true, mirrorPath },
			},
		);
		const errors = validatePlan(source).filter(
			(issue) => issue.level === "error",
		);
		expect(errors.map((issue) => issue.code)).toEqual(
			conflicts ? ["PLAN_QC_MIRROR_OUTPUT_COLLISION"] : [],
		);
	});

	it.each([
		["{bitrate}/100000", "200000/{bitrate}", true],
		["{bitrate}", "{uuid}", true],
		["{uuid}/{bitrate}/100000", "{uuid}/200000/{bitrate}", true],
		[
			"{height}p_{bitrate}_{uuid}/{bitrate}/100000",
			"{height}p_{bitrate}_{uuid}/200000/{bitrate}",
			true,
		],
		["v{bitrate}", "v{uuid}", true],
		["{uuid}", "mixed_{height}_{bitrate}", true],
		["{bitrate}", "audio-{uuid}", false],
		["bit-{bitrate}", "id-{uuid}", false],
		["{uuid}", "nested/{bitrate}", false],
		["{bitrate}/100000", "200000/extra/{bitrate}", false],
	] as const)("compares independently observable QC keys %s and %s in both directions", (left, right, conflicts) => {
		for (const [delivery, mirror] of [
			[left, right],
			[right, left],
		] as const) {
			for (const fixed of [true, false]) {
				const source = plan(
					[mp4("video", "vpt", `media/${delivery}/qc`, "vpt.mp4")],
					{
						renditions: [
							{
								key: "vpt",
								codec: "H264",
								ingestKey: "video",
								height: fixed ? 360 : null,
								bitrate: null,
								mode: fixed
									? "PER_TITLE_TEMPLATE_FIXED_RESOLUTION"
									: "PER_TITLE_TEMPLATE",
							},
						],
						perTitle: {
							h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
						},
						qc: { vmaf: true, mirrorPath: `media/${mirror}` },
					},
				);
				const issues = validatePlan(source).filter(
					(issue) => issue.code === "PLAN_QC_MIRROR_OUTPUT_COLLISION",
				);
				expect(issues, `delivery=${delivery}, fixed=${fixed}`).toHaveLength(
					conflicts ? 1 : 0,
				);
			}
		}
	});

	it.each([
		true,
		false,
	])("keeps multiple Per-Title results separate when qc.only is %s", (only) => {
		const input = (mirrorPath: string, fixed = false) =>
			plan([mp4("full", "v1080", "media/{bitrate}", "delivery.mp4")], {
				renditions: [
					{
						key: "v1080",
						ingestKey: "video",
						codec: "H264",
						mode: fixed
							? "PER_TITLE_TEMPLATE_FIXED_RESOLUTION"
							: "PER_TITLE_TEMPLATE",
						height: fixed ? 1080 : null,
						bitrate: null,
					},
				],
				perTitle: {
					h264Configuration: { minBitrate: 100_000, maxBitrate: 200_000 },
				},
				qc: { vmaf: true, only, mirrorPath },
			});
		expect(collisions(input("copies"))).toEqual(["qc.mirrorPath"]);
		expect(collisions(input("copies", true))).toEqual([]);
		for (const name of ["{bitrate}", "{uuid}"])
			expect(collisions(input(name))).toEqual([]);
	});

	it("checks flexible results against concrete supplemental names without treating a standard brace as a variable", () => {
		const source = plan([primary], {
			qc: { vmaf: true, mirrorPath: "analysis/{height}/{bitrate}" },
			aiSceneAnalysis: {
				assetDescription: {
					filename: "v1080.mp4",
					destination: { outputKey: "origin", path: "analysis/720/100000/qc" },
				},
			},
		});
		expect(outputFileCollisions(source)).toEqual([]);
		const dynamic = encodingPlanSchema.parse({
			...source,
			renditions: source.renditions.map((r) =>
				r.key === "v1080"
					? { ...r, mode: "PER_TITLE_TEMPLATE", height: null, bitrate: null }
					: r,
			),
			perTitle: {
				h264Configuration: {
					minBitrate: 100000,
					maxBitrate: 200000,
					autoRepresentations: {},
				},
			},
		});
		expect(collisions(dynamic)).toEqual([
			"aiSceneAnalysis.assetDescription.filename",
		]);
	});

	it("checks localized descriptions against QC mirrors even outside Azure", () => {
		const source = plan([mp4("main", "v1080_ja", "media", "delivery.mp4")], {
			qc: { vmaf: true },
			aiSceneAnalysis: {
				assetDescription: {
					filename: "v1080.mp4",
					destination: { outputKey: "origin", path: "media/qc" },
				},
				outputLanguageCodes: ["ja"],
			},
		});
		const video = source.renditions[0];
		if (!video) throw new Error("missing video fixture");
		video.key = "v1080_ja";
		expect(collisions(source)).toEqual([
			"aiSceneAnalysis.assetDescription.filename",
		]);
	});
	it("protects a QC mirror from a thumbnail with a fractional position in a nested target", () => {
		const source = plan([primary], {
			qc: { vmaf: true, mirrorPath: "analysis/still_25_5" },
			thumbnails: [
				{
					key: "still",
					streamKey: "v1080",
					width: 100,
					positions: [25.5],
					pattern: "still_%number%/qc/v1080.mp4",
					destination: { outputKey: "origin", path: "analysis" },
				},
			],
		});
		expect(collisions(source)).toEqual(["thumbnails[0].pattern"]);
		expect(
			collisions(
				encodingPlanSchema.parse({
					...source,
					qc: { vmaf: true, mirrorPath: "analysis/still_25__5" },
				}),
			),
		).toEqual([]);
	});

	it("reserves supplemental, image and AI outputs but keeps separate names available", () => {
		const destination = { outputKey: "origin", path: "analysis/qc" };
		const source = plan([primary], {
			qc: { vmaf: true, mirrorPath: "analysis" },
			supplements: [
				{
					key: "scrub",
					kind: "BIF",
					renditionKey: "v1080",
					width: 240,
					distance: 3,
					filename: "v1080.mp4",
					destination,
				},
				{
					key: "captions",
					kind: "SCC_CONVERSION",
					inputKey: "main",
					inputPath: "cc.scc",
					filename: "v1080.mp4",
					destination,
				},
			],
			aiSceneAnalysis: {
				assetDescription: { filename: "v1080.mp4", destination },
			},
			thumbnails: [
				{
					key: "preview",
					streamKey: "v1080",
					width: 120,
					interval: 5,
					pattern: "v%number%.mp4",
					destination,
				},
			],
			sprites: [
				{
					key: "sprite",
					streamKey: "v1080",
					width: 120,
					distance: 5,
					imagesPerFile: 8,
					filename: "v1080.mp4",
					vttName: "v1080.mp4",
					destination,
				},
			],
		});
		expect(collisions(source)).toEqual([
			"supplements[0].destination",
			"supplements[1].destination",
			"thumbnails[0].pattern",
			"sprites[0].filename",
			"sprites[0].vttName",
			"aiSceneAnalysis.assetDescription.filename",
		]);
		expect(
			collisions(
				encodingPlanSchema.parse({
					...source,
					qc: { vmaf: true, mirrorPath: "other" },
				}),
			),
		).toEqual([]);
	});

	it("reserves the AI object's own storage and QC copies without inventing AI copies", () => {
		const outputs = [
			origin,
			second,
			{ ...origin, key: "isolated", bucket: "other" },
			{ ...origin, key: "backup", bucket: "backup" },
		];
		for (const outputKey of ["origin", "alias", "backup", "isolated"]) {
			const source = plan([primary], {
				outputs,
				qc,
				deliveryMirrors: [{ outputKey: "backup" }],
				aiSceneAnalysis: {
					assetDescription: {
						filename: "v1080.mp4",
						destination: { outputKey, path: "media/qc" },
					},
				},
			});
			expect(collisions(source)).toEqual(
				outputKey === "isolated"
					? []
					: ["aiSceneAnalysis.assetDescription.filename"],
			);
		}
	});

	it("checks provider-generated segment names and encrypted outputs", () => {
		const segment = {
			key: "segments",
			kind: "FMP4",
			streamKey: "v540",
			segmentNaming: "v%number%.mp4",
			destination: { outputKey: "origin", path: "media/qc" },
		};
		expect(
			outputFileCollisions(plan([primary, segment], { qc })),
		).toContainEqual(collision);
		const drm = [
			{
				key: "encrypted",
				kind: "FAIRPLAY",
				muxingKey: "proxy",
				credentialId: OTHER,
				iv: "0".repeat(32),
				uri: "skd://key",
				destination: { outputKey: "origin", path: "media/qc" },
			},
		];
		expect(
			outputFileCollisions(
				plan([primary, mp4("proxy", "v540", "other", "v1080.mp4")], {
					qc,
					drm,
				}),
			),
		).toContainEqual(collision);
	});
});

describe("Segmented RAW output ownership", () => {
	it.each([
		"an extra muxing on one AAC rendition",
		"two AAC renditions",
	] as const)("blocks default segment name overlap for %s", (layout) => {
		const sharedFolder =
			layout === "two AAC renditions" ? { path: "aac/shared/" } : {};
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			name: "Segmented AAC export",
			videos: [],
			inputFiles: DEFAULT_WIZARD_STATE.inputFiles.map((input) => ({
				...input,
				credentialId: IN,
				bucket: "input",
				path: "clip.mp4",
			})),
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: OUT,
				bucket: "output",
			},
			manifests: { hls: false, dash: false },
			audios: [
				{
					codec: "AAC",
					bitrate: 128_000,
					rate: 48_000,
					muxing: { kind: "SEGMENTED_RAW", ...sharedFolder },
					...(layout === "an extra muxing on one AAC rendition" && {
						extraMuxings: [
							{ kind: "SEGMENTED_RAW", key: "alternate", segmentLength: 11 },
						],
					}),
				},
			],
		};
		if (layout === "two AAC renditions")
			state.audios.push({
				codec: "AAC",
				bitrate: 96_000,
				rate: 48_000,
				muxing: { kind: "SEGMENTED_RAW", ...sharedFolder },
			});
		const fixture = encodingPlanSchema.parse(buildPlan(state));
		expect(
			fixture.muxings.map((muxing) =>
				muxing.kind === "SEGMENTED_RAW" ? muxing.segmentNaming : undefined,
			),
		).toEqual(["audio_%number%.aac", "audio_%number%.aac"]);
		expect(fixture.muxings[1]?.destination?.path).toBe(
			fixture.muxings[0]?.destination?.path,
		);
		expect(
			validatePlan(fixture).filter(({ level }) => level === "error"),
		).toEqual([
			expect.objectContaining({
				code: "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION",
				path: "muxings[1].destination.path",
			}),
		]);
		const second = fixture.muxings[1];
		if (second?.kind !== "SEGMENTED_RAW")
			throw new Error("Missing alternate RAW writer");
		second.segmentNaming = "alternate_%number%.aac";
		expect(
			validatePlan(fixture).filter(({ level }) => level === "error"),
		).toEqual([]);
	});

	it.each([
		["FMP4", "0", "seg", "m4s"],
		["TS", "12", "audio", "aac"],
	] as const)("expands %s naming tokens inside the folder of a Segmented RAW storage object", (kind, number, name, extension) => {
		const state: WizardState = {
			...DEFAULT_WIZARD_STATE,
			name: "Numbered segment folders",
			inputFiles: DEFAULT_WIZARD_STATE.inputFiles.map((input) => ({
				...input,
				credentialId: IN,
				bucket: "input",
				path: "clip.mp4",
			})),
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId: OUT,
				bucket: "output",
				basePath: "out",
			},
			videos: [
				{
					height: 540,
					bitrate: 2_000_000,
					muxing: {
						kind,
						path: "",
						segmentNaming: `parts/%number%/${name}_%number%.${extension}`,
					},
				},
			],
			audios: [
				{
					codec: "AAC",
					bitrate: 128_000,
					rate: 48_000,
					muxing: {
						kind: "SEGMENTED_RAW",
						path: `parts/${number}/`,
						segmentNaming: `${name}_%number%.${extension}`,
					},
				},
			],
			manifests: { hls: false, dash: false },
		};
		const errors = () =>
			validatePlan(encodingPlanSchema.parse(buildPlan(state))).filter(
				({ level }) => level === "error",
			);
		const peer = state.videos[0]?.muxing;
		const raw = state.audios[0]?.muxing;
		if (!peer || !raw) throw new Error("Missing packaging fixture");
		expect(errors()).toEqual([
			expect.objectContaining({
				code: "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION",
				path: "muxings[1].destination.path",
			}),
		]);
		raw.path = `parts//${number}/`;
		expect(errors()).toEqual([]);
		raw.path = `parts/./${number}/`;
		expect(errors()).toEqual([]);
		raw.path = `parts/${number}/`;
		peer.path = "parts/%number%/";
		peer.segmentNaming = `${name}_%number%.${extension}`;
		expect(errors()).toEqual([]);
		raw.path = peer.path;
		expect(errors()).toContainEqual(
			expect.objectContaining({ code: "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION" }),
		);
	});

	it("checks numbered RAW segment languages and physical output aliases", () => {
		const raw = {
			key: "raw-first",
			kind: "SEGMENTED_RAW",
			streamKey: "v1080",
			segmentLength: 6,
			segmentNaming: "clip_%number%.aac",
			destination: { outputKey: "origin", path: "delivery//audio/" },
		};
		const fixture = (name: string, path: string) =>
			plan(
				[
					raw,
					{
						...raw,
						key: "raw-second",
						segmentNaming: name,
						destination: { outputKey: "backup", path },
					},
				],
				{
					outputs: [
						{ key: "origin", kind: "S3", credentialId: OUT, bucket: "media" },
						{ key: "backup", kind: "S3", credentialId: OTHER, bucket: "media" },
					],
				},
			);
		expect(
			outputFileCollisions(fixture("clip_1%number%.aac", "delivery//audio")),
		).toContainEqual(
			expect.objectContaining({
				code: "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION",
				level: "error",
			}),
		);
		expect(
			outputFileCollisions(fixture("clip_1%number%.aac", "delivery/audio")),
		).toEqual([]);
	});
});

describe("two outputs written to one file", () => {
	it("is an error on the second muxing, naming the file and the first", () => {
		const issues = outputFileCollisions(
			plan([
				mp4("full", "v1080", "exports/", "clip.mp4"),
				mp4("proxy", "v540", "exports/", "clip.mp4"),
			]),
		);
		expect(issues).toEqual([
			{
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: "error",
				path: "muxings[1].filename",
				message:
					'muxing "proxy" writes "exports/clip.mp4", the file that muxing "full" writes — one would replace the other. Give each file its own name or folder.',
			},
		]);
	});

	it("stops the plan in validation", () => {
		const errors = (source: EncodingPlan) =>
			validatePlan(source)
				.filter((issue) => issue.level === "error")
				.map((issue) => issue.code);
		expect(
			errors(
				plan([
					mp4("full", "v1080", "exports/", "clip.mp4"),
					mp4("proxy", "v540", "exports/", "clip.mp4"),
				]),
			),
		).toEqual(["PLAN_OUTPUT_FILE_COLLISION"]);
		expect(
			errors(
				plan([
					mp4("full", "v1080", "exports/", "clip.mp4"),
					mp4("proxy", "v540", "exports/", "clip-540p.mp4"),
				]),
			),
		).toEqual([]);
	});

	it("names every earlier muxing a third one collides with", () => {
		const [first, second] = outputFileCollisions(
			plan(
				[
					mp4("a", "v1080", "exports", "clip.mp4"),
					mp4("b", "v540", "exports", "clip.mp4"),
					mp4("c", "v360", "exports", "clip.mp4"),
				],
				{
					renditions: [
						{
							key: "v1080",
							ingestKey: "video",
							codec: "H264",
							height: 1080,
							bitrate: 8e6,
						},
						{
							key: "v540",
							ingestKey: "video",
							codec: "H264",
							height: 540,
							bitrate: 2e6,
						},
						{
							key: "v360",
							ingestKey: "video",
							codec: "H264",
							height: 360,
							bitrate: 1e6,
						},
					],
				},
			),
		);
		expect(first?.path).toBe("muxings[1].filename");
		expect(second?.path).toBe("muxings[2].filename");
		expect(second?.message).toContain(
			'the file that muxing "a" and muxing "b" write — one would replace the other',
		);
	});

	it("reads a folder with and without its closing slash as one folder", () => {
		expect(
			outputFileCollisions(
				plan([
					mp4("full", "v1080", "exports", "clip.mp4"),
					mp4("proxy", "v540", "exports/", "clip.mp4"),
				]),
			).map((issue) => [issue.path, issue.level]),
		).toEqual([["muxings[1].filename", "error"]]);
	});

	it.each([
		["./exports", "exports"],
		["exports//", "/exports"],
		["exports/tmp/..", "exports"],
		// One closing slash closes the folder. A second is part of the spelling.
		["exports//", "exports"],
		["exports//", "exports/"],
	])("warns, and does not refuse, when %j and %j may be one folder", (one, other) => {
		// Whether the storage normalises a path is not measured: if it does, these
		// are one file; if it does not, they are two and the plan works as written.
		const source = plan([
			mp4("full", "v1080", one, "clip.mp4"),
			mp4("proxy", "v540", other, "clip.mp4"),
		]);
		expect(outputFileCollisions(source)).toEqual([
			{
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: "warning",
				path: "muxings[1].filename",
				message:
					'muxing "proxy" writes "exports/clip.mp4", the file that muxing "full" writes, if the storage reads the two spellings of that path as one — one would then replace the other. Spell the path one way, or give each file its own name or folder.',
			},
		]);
		expect(
			validatePlan(source).filter((issue) => issue.level === "error"),
		).toEqual([]);
	});

	it("does not read a path that is only a slash as the empty path", () => {
		// The schema keeps neither out, and a leading slash is a matter of spelling.
		const root = (one: string, other: string) =>
			outputFileCollisions(
				plan([
					mp4("full", "v1080", one, "clip.mp4"),
					mp4("proxy", "v540", other, "clip.mp4"),
				]),
			).map((issue) => issue.level);
		expect(root("/", "")).toEqual(["warning"]);
		expect(root("/", "/")).toEqual(["error"]);
		expect(root("", "")).toEqual(["error"]);
	});

	it("is certain as soon as one earlier output spells the path the same way", () => {
		const issues = outputFileCollisions(
			plan(
				[
					mp4("a", "v1080", "./exports", "clip.mp4"),
					mp4("b", "v540", "exports", "clip.mp4"),
					mp4("c", "v360", "exports", "clip.mp4"),
				],
				{
					renditions: [1080, 540, 360].map((height) => ({
						key: `v${height}`,
						ingestKey: "video",
						codec: "H264",
						height,
						bitrate: height * 4000,
					})),
				},
			),
		);
		expect(issues.map((issue) => [issue.path, issue.level])).toEqual([
			["muxings[1].filename", "warning"],
			["muxings[2].filename", "error"],
		]);
		// It names the output it is certain of, and not the one it is unsure of.
		expect(issues[1]?.message).toBe(
			'muxing "c" writes "exports/clip.mp4", the file that muxing "b" writes — one would replace the other. Give each file its own name or folder.',
		);
	});

	describe("a muxing that reaches the file under two spellings", () => {
		const cenc = (key: string, muxingKey: string, path: string) => ({
			key,
			kind: "FAIRPLAY" as const,
			muxingKey,
			credentialId: OTHER,
			iv: "0".repeat(32),
			uri: "skd://key",
			destination: { outputKey: "origin", path },
		});
		// Its own copy spelled one way, its encrypted copy the other.
		const twoWays = mp4("full", "v1080", "./exports", "clip.mp4");
		const plain = mp4("proxy", "v540", "exports", "clip.mp4");
		const drm = [cenc("d1", "full", "exports")];
		const levels = (muxings: Muxing[]) =>
			outputFileCollisions({ ...plan(muxings), drm }).map((issue) => [
				issue.path,
				issue.level,
			]);

		it("is compared under both, so the order of the muxings does not decide", () => {
			// Only its first spelling was kept, and a muxing listed after it that
			// spelled the path as its second was let through with a warning.
			expect(levels([twoWays, plain])).toEqual([
				["muxings[0].filename", "warning"],
				["muxings[1].filename", "error"],
			]);
			expect(levels([plain, twoWays])).toEqual([
				["muxings[1].filename", "error"],
			]);
		});

		it("says which of the two the other muxing certainly replaces", () => {
			expect(
				outputFileCollisions({ ...plan([plain, twoWays]), drm })[0]?.message,
			).toBe(
				'muxing "full" writes "exports/clip.mp4", the file that muxing "proxy" writes — one would replace the other. Give each file its own name or folder.',
			);
		});

		it("is certain of its own third output when that spells the path as the second did", () => {
			const alone = plan([twoWays]);
			expect(
				outputFileCollisions({ ...alone, drm }).map((issue) => issue.level),
			).toEqual(["warning"]);
			expect(
				outputFileCollisions({
					...alone,
					drm: [...drm, cenc("d2", "full", "exports")],
				}),
			).toEqual([
				{
					code: "PLAN_OUTPUT_FILE_COLLISION",
					level: "error",
					path: "muxings[0].filename",
					message:
						'muxing "full" writes "exports/clip.mp4" from two of its outputs — one would replace the other. Give each file its own name or folder.',
				},
			]);
		});
	});

	it("is a warning on a re-run, which reproduces what the job already wrote", () => {
		const source = plan([
			mp4("full", "v1080", "exports/", "clip.mp4"),
			mp4("proxy", "v540", "exports/", "clip.mp4"),
		]);
		expect(
			outputFileCollisions(source, "warning").map((issue) => issue.level),
		).toEqual(["warning"]);
		const rerun = validatePlan(source, { demoteFileOutputRails: true }).filter(
			(issue) => issue.code === "PLAN_OUTPUT_FILE_COLLISION",
		);
		expect(rerun.map((issue) => issue.level)).toEqual(["warning"]);
		// The message is the certain one: only the level is lowered.
		expect(rerun[0]?.message).toContain("one would replace the other");
	});

	it("follows the bytes: an output listed under a second key is the same bucket", () => {
		const alias = (bucket: string, credentialId = OUT) =>
			plan(
				[
					mp4("full", "v1080", "exports", "clip.mp4"),
					{
						...mp4("proxy", "v540", "exports", "clip.mp4"),
						destination: { outputKey: "second", path: "exports" },
					},
				],
				{
					outputs: [
						{ key: "origin", kind: "S3", credentialId: OUT, bucket: "out" },
						{ key: "second", kind: "S3", credentialId, bucket },
					],
				},
			);
		// An S3 bucket name is global, whoever's credentials reach it.
		expect(collisions(alias("out", OTHER))).toEqual(["muxings[1].filename"]);
		expect(collisions(alias("elsewhere"))).toEqual([]);
	});

	it("follows the bytes: a delivery mirror receives every destination's files", () => {
		const mirrored = plan(
			[
				mp4("full", "v1080", "exports", "clip.mp4"),
				{
					...mp4("proxy", "v540", "exports", "clip.mp4"),
					destination: { outputKey: "second", path: "exports" },
				},
			],
			{
				outputs: [
					{ key: "origin", kind: "S3", credentialId: OUT, bucket: "out" },
					{ key: "second", kind: "S3", credentialId: OUT, bucket: "elsewhere" },
				],
			},
		);
		expect(collisions(mirrored)).toEqual([]);
		expect(
			collisions({ ...mirrored, deliveryMirrors: [{ outputKey: "second" }] }),
		).toEqual(["muxings[1].filename"]);
	});

	it("counts a file written through a DRM configuration", () => {
		const encrypted = (key: string, streamKey: string) => ({
			key,
			kind: "MP4",
			streamKey,
			filename: "clip.mp4",
		});
		const drm = (key: string, muxingKey: string, path: string) => ({
			key,
			kind: "FAIRPLAY" as const,
			muxingKey,
			credentialId: OTHER,
			iv: "0".repeat(32),
			uri: "skd://key",
			destination: { outputKey: "origin", path },
		});
		const base = plan([encrypted("full", "v1080"), encrypted("proxy", "v540")]);
		expect(
			collisions({
				...base,
				drm: [drm("d1", "full", "drm"), drm("d2", "proxy", "drm")],
			}),
		).toEqual(["muxings[1].filename"]);
		// One muxing, encrypted twice into two folders, is not a collision with itself.
		expect(
			collisions({
				...base,
				drm: [
					drm("d1", "full", "drm/a"),
					drm("d2", "full", "drm/b"),
					drm("d3", "proxy", "drm/c"),
				],
			}),
		).toEqual([]);
	});

	it("counts one muxing that writes the same file from two of its outputs", () => {
		const drm = (key: string, path: string) => ({
			key,
			kind: "FAIRPLAY" as const,
			muxingKey: "full",
			credentialId: OTHER,
			iv: "0".repeat(32),
			uri: "skd://key",
			destination: { outputKey: "origin", path },
		});
		const clear = plan([mp4("full", "v1080", "exports", "clip.mp4")]);
		// Its own copy and its encrypted copy, under the one name the muxing has.
		expect(
			outputFileCollisions({ ...clear, drm: [drm("d1", "exports/")] }),
		).toEqual([
			{
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: "error",
				path: "muxings[0].filename",
				message:
					'muxing "full" writes "exports/clip.mp4" from two of its outputs — one would replace the other. Give each file its own name or folder.',
			},
		]);
		// Two encrypted copies into one folder.
		const encrypted = plan([
			{ key: "full", kind: "MP4", streamKey: "v1080", filename: "clip.mp4" },
		]);
		expect(
			collisions({ ...encrypted, drm: [drm("d1", "drm"), drm("d2", "drm")] }),
		).toEqual(["muxings[0].filename"]);
		expect(
			collisions({ ...clear, drm: [drm("d1", "exports/encrypted")] }),
		).toEqual([]);
	});

	it("covers every kind that writes one file", () => {
		expect(
			collisions(
				plan([
					mp4("full", "v1080", "exports", "output.webm"),
					{
						key: "web",
						kind: "WEBM",
						progressive: true,
						streamKey: "v540",
						destination: { outputKey: "origin", path: "exports" },
					},
				]),
			),
		).toEqual(["muxings[1].filename"]);
	});
});

describe("files that only look alike", () => {
	it.each([
		[
			"the same name in two folders",
			[
				mp4("full", "v1080", "exports/1080", "clip.mp4"),
				mp4("proxy", "v540", "exports/540", "clip.mp4"),
			],
		],
		[
			"a folder whose name starts like the other's",
			[
				mp4("full", "v1080", "exports", "clip.mp4"),
				mp4("proxy", "v540", "exports2", "clip.mp4"),
			],
		],
		[
			"names that differ only in case",
			[
				mp4("full", "v1080", "exports", "Clip.mp4"),
				mp4("proxy", "v540", "exports", "clip.mp4"),
			],
		],
		[
			// The provider gives the placeholder a value per output.
			"a folder with a placeholder",
			[
				mp4("full", "v1080", "exports/{uuid}", "clip.mp4"),
				mp4("proxy", "v540", "exports/{uuid}", "clip.mp4"),
			],
		],
		[
			"a name with a placeholder",
			[
				mp4("full", "v1080", "exports", "clip_{bitrate}.mp4"),
				mp4("proxy", "v540", "exports", "clip_{bitrate}.mp4"),
			],
		],
		[
			// Segments are named by the provider; this rule is about single files.
			"segmented output sharing a folder",
			[
				{
					key: "full",
					kind: "FMP4",
					streamKey: "v1080",
					destination: { outputKey: "origin", path: "exports" },
				},
				{
					key: "proxy",
					kind: "FMP4",
					streamKey: "v540",
					destination: { outputKey: "origin", path: "exports" },
				},
			],
		],
	] satisfies [string, Muxing[]][])("passes %s", (_case, muxings) => {
		expect(collisions(plan(muxings))).toEqual([]);
	});

	it("passes a measurement-only job, which writes none of its muxings", () => {
		const twice = plan([
			mp4("full", "v1080", "exports", "clip.mp4"),
			mp4("proxy", "v540", "exports", "clip.mp4"),
		]);
		expect(
			collisions(
				encodingPlanSchema.parse({ ...twice, qc: { vmaf: true, only: true } }),
			),
		).toEqual([]);
	});
});

describe("outputs that depend on the source", () => {
	const video = (key: string, height: number, operator?: string) => ({
		key,
		ingestKey: "video",
		codec: "H264",
		height,
		bitrate: height * 4000,
		...(operator
			? { conditions: { attribute: "HEIGHT", operator, value: "1080" } }
			: {}),
	});
	const audio = {
		key: "a192",
		ingestKey: "video",
		codec: "AAC",
		bitrate: 192_000,
		rate: 48_000,
		conditions: {
			attribute: "AUDIOSTREAMCOUNT",
			operator: "GREATER_THAN",
			value: "0",
		},
	};
	const sameName = [
		mp4("full", "v1080", "exports", "clip.mp4"),
		mp4("proxy", "v540", "exports", "clip.mp4"),
	];

	it("passes two that are each written only when their condition holds", () => {
		// One name for whichever of the two the source calls for.
		expect(
			collisions(
				plan(sameName, {
					renditions: [
						video("v1080", 1080, "GREATER_THAN_OR_EQUAL"),
						video("v540", 540, "LESS_THAN"),
					],
				}),
			),
		).toEqual([]);
	});

	it("passes two that each hold a stream with a condition beside one without", () => {
		// Whether such a file is written at all is the provider's choice
		// (`streamConditionsMode`), which no plan of this app sets.
		const guarded = plan(
			sameName.map((muxing) => ({
				...muxing,
				additionalStreamKeys: ["a192"],
			})),
			{ renditions: [video("v1080", 1080), video("v540", 540), audio] },
		);
		expect(collisions(guarded)).toEqual([]);
		// The same two files without the condition are certain.
		expect(
			collisions({
				...guarded,
				renditions: guarded.renditions.map(
					({ conditions: _conditions, ...rendition }) => rendition,
				) as typeof guarded.renditions,
			}),
		).toEqual(["muxings[1].filename"]);
	});
});

describe("protected outputs with expanded filenames", () => {
	const protectedTs = {
		key: "video-ts",
		kind: "TS",
		streamKey: "v1080",
	};
	const aes = (muxingKey: string, outputKey = "origin", path = "media/") => ({
		key: `${muxingKey}-aes`,
		kind: "AES",
		muxingKey,
		method: "AES_128",
		credentialId: OTHER,
		keyFileUri: "media.key",
		destination: { outputKey, path },
	});
	const clashes = (plan: EncodingPlan) =>
		validatePlan(plan).filter(
			(issue) => issue.code === "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
		);

	it.each([
		["secure/300000/", OUT, true, "secure/{bitrate}/"],
		["audio/300000/", OUT, false, "secure/{bitrate}/"],
		["secure/300000/", OTHER, false, "secure/{bitrate}/"],
		["secure/audio/", OUT, false, "secure/{uuid}/"],
		[
			"secure/80000000-0000-4000-a000-000000000006/",
			OUT,
			true,
			"secure/{uuid}/",
		],
		[
			"secure/80000000-0000-4000-a000-000000000006/",
			OTHER,
			false,
			"secure/{uuid}/",
		],
	] as const)("compares a Per-Title SAMPLE-AES key against a fixed Packed Audio key at %s", (audioPath, audioCredential, overlaps, videoPath) => {
		const fixture = plan(
			[
				{ key: "video-fmp4", kind: "FMP4", streamKey: "v1080" },
				{
					key: "packed",
					kind: "PACKED_AUDIO",
					streamKey: "a128",
					segmentLength: 4,
					segmentNaming: "audio_%number%.aac",
				},
			],
			{
				ingest: [
					{
						key: "video",
						inputKey: "main",
						inputPath: "master.mov",
						selectionMode: "VIDEO_RELATIVE",
						position: 0,
					},
					{
						key: "audio",
						inputKey: "main",
						inputPath: "master.mov",
						selectionMode: "AUDIO_RELATIVE",
						position: 0,
					},
				],
				renditions: [
					{
						key: "v1080",
						ingestKey: "video",
						codec: "H264",
						height: null,
						bitrate: null,
						mode: "PER_TITLE_TEMPLATE",
					},
					{
						key: "a128",
						ingestKey: "audio",
						codec: "AAC",
						bitrate: 128000,
						rate: 48000,
					},
				],
				perTitle: { h264Configuration: { autoRepresentations: {} } },
				drm: [
					{
						...aes("video-fmp4", "origin", videoPath),
						method: "SAMPLE_AES",
						keyFileUri: "content.key",
					},
					{
						...aes("packed", "origin", audioPath),
						credentialId: audioCredential,
						keyFileUri: "content.key",
					},
				],
				manifests: [
					{
						key: "hls",
						kind: "HLS",
						drmKind: "AES",
						videoMuxingKind: "FMP4",
						audioMuxingKind: "PACKED_AUDIO",
						destination: { outputKey: "origin", path: "" },
					},
				],
			},
		);
		const errors = validatePlan(fixture).filter(
			({ level }) => level === "error",
		);
		expect(errors.map(({ code }) => code)).toEqual(
			overlaps ? ["PLAN_AES_KEY_FILE_COLLISION"] : [],
		);
	});

	it.each([
		["seg_1%number%.ts", true],
		["seg_%number%_alt.ts", false],
	] as const)("compares an encrypted TS segment policy with %s", (segmentNaming, overlaps) => {
		const fixture = plan(
			[
				protectedTs,
				{ ...protectedTs, key: "second-ts", streamKey: "v540", segmentNaming },
			],
			{ drm: [aes("video-ts"), aes("second-ts")] },
		);
		expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
	});

	it.each([
		["seg_1.ts", true],
		["seg_word.ts", false],
		["seg_%number%.ts", false],
	] as const)("compares TS segments with the progressive literal %s across physical aliases", (filename, overlaps) => {
		const progressive = {
			kind: "PROGRESSIVE_TS",
			key: "progressive-ts",
			streamKey: "v540",
			filename,
			destination: { outputKey: "alias", path: "media/./segments" },
		};
		const outputs = [
			{ key: "origin", kind: "S3", credentialId: OUT, bucket: "exports" },
			{ key: "alias", kind: "S3", credentialId: OTHER, bucket: "exports" },
		];
		const segmented = {
			...protectedTs,
			segmentNaming: "segments/seg_%number%.ts",
		};
		for (const muxings of [
			[segmented, progressive],
			[progressive, segmented],
		]) {
			const fixture = plan(muxings, { outputs, drm: [aes("video-ts")] });
			expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
		}
	});

	it("detects a collision caused only by the common mirror", () => {
		const progressive = {
			kind: "PROGRESSIVE_TS",
			key: "progressive-ts",
			streamKey: "v540",
			filename: "seg_1.ts",
			destination: { outputKey: "other", path: "media" },
		};
		const fixture = plan([protectedTs, progressive], {
			outputs: [
				{ key: "origin", kind: "S3", credentialId: OUT, bucket: "exports" },
				{ key: "other", kind: "S3", credentialId: OUT, bucket: "other" },
				{ key: "mirror", kind: "S3", credentialId: OUT, bucket: "common" },
			],
			drm: [aes("video-ts")],
		});
		expect(clashes(fixture)).toHaveLength(0);
		expect(
			clashes({ ...fixture, deliveryMirrors: [{ outputKey: "mirror" }] }),
		).toHaveLength(1);
	});

	it.each([
		["segmentNamingTemplate", true],
		["segmentNaming", false],
	] as const)("expands a TS random token only in %s", (field, overlaps) => {
		const progressive = {
			kind: "PROGRESSIVE_TS",
			key: "progressive-ts",
			streamKey: "v540",
			filename: "seg_10_Ab1.ts",
			destination: { outputKey: "origin", path: "media" },
		};
		const fixture = plan(
			[
				{ ...protectedTs, [field]: "seg_%number%_{rand_chars:3}.ts" },
				progressive,
			],
			{ drm: [aes("video-ts")] },
		);
		expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
	});

	it("checks template-only Packed Audio writers without reserving an unused literal default", () => {
		const fixture = plan(
			[
				{
					key: "packed",
					streamKey: "a96",
					kind: "PACKED_AUDIO",
					segmentLength: 4,
					segmentNamingTemplate: "spoken-%number%.aac",
					destination: { outputKey: "origin", path: "media/" },
				},
			],
			{
				ingest: [
					{
						key: "audio",
						inputKey: "main",
						inputPath: "master.mov",
						selectionMode: "AUDIO_RELATIVE",
						position: 0,
					},
				],
				renditions: [
					{
						key: "a96",
						ingestKey: "audio",
						codec: "AAC",
						bitrate: 96_000,
						rate: 48_000,
					},
				],
				drm: [aes("packed")],
			},
		);
		expect(clashes(fixture)).toEqual([
			expect.objectContaining({
				path: "drm[0].destination.path",
				message: expect.stringContaining("spoken-%number%.aac"),
			}),
		]);
		expect(
			clashes({
				...fixture,
				drm: fixture.drm.map((row) => ({
					...row,
					destination: { outputKey: "origin", path: "media/aes/" },
				})),
			}),
		).toHaveLength(0);
	});

	it("ignores retained segment/init fields on a progressive WebM writer", () => {
		const fixture = plan(
			[
				protectedTs,
				{
					kind: "WEBM",
					key: "webm",
					streamKey: "v540",
					progressive: true,
					filename: "video.webm",
					segmentNaming: "seg_%number%.ts",
					initSegmentName: "seg_1.ts",
					destination: { outputKey: "origin", path: "media" },
				},
			],
			{ drm: [aes("video-ts")] },
		);
		expect(clashes(fixture)).toHaveLength(0);
	});

	it("compares an effective fMP4 init template with a progressive MP4 file", () => {
		const fragmented = {
			key: "fragmented",
			kind: "FMP4",
			streamKey: "v1080",
			initSegmentName: "unused.mp4",
			initSegmentNameTemplate: "init-{rand_chars:3}.mp4",
		};
		const fixture = (filename: string) =>
			plan([fragmented, mp4("progressive", "v540", "media/", filename)], {
				drm: [aes("fragmented")],
			});
		expect(clashes(fixture("init-Ab1.mp4"))).toHaveLength(1);
		expect(clashes(fixture("unused.mp4"))).toHaveLength(0);
	});
	it.each([
		{ kind: "FMP4", segmentNaming: "seg_1%number%.ts" },
		{ kind: "CMAF", segmentNaming: "seg_1%number%.ts" },
		{ kind: "WEBM", segmentNaming: "seg_1%number%.ts" },
		{ kind: "CHUNKED_TEXT", segmentNamingTemplate: "seg_1%number%.ts" },
		{
			kind: "SEGMENTED_RAW",
			segmentLength: 4,
			segmentNaming: "seg_1%number%.ts",
		},
	] as const)("reserves actual segment names for a clear $kind writer alongside AES TS", (clear) => {
		const fixture = plan(
			[
				protectedTs,
				{
					...clear,
					key: "clear-output",
					streamKey: "v540",
					destination: { outputKey: "origin", path: "media/" },
				},
			],
			{ drm: [aes("video-ts")] },
		);
		expect(clashes(fixture)).toHaveLength(1);
	});

	it("keeps literal destination tokens intact on fixed-ladder muxings", () => {
		const fixedPath = "media/{uuid}/%number%";
		const fixture = plan(
			[
				protectedTs,
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v540",
					filename: "seg_1.ts",
					destination: { outputKey: "origin", path: fixedPath },
				},
			],
			{ drm: [aes("video-ts", "origin", fixedPath)] },
		);
		expect(clashes(fixture)).toHaveLength(1);
		const disjoint = plan(
			[
				protectedTs,
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v540",
					filename: "seg_1.ts",
					destination: { outputKey: "origin", path: "media/rendition/5" },
				},
			],
			{ drm: [aes("video-ts", "origin", fixedPath)] },
		);
		expect(clashes(disjoint)).toHaveLength(0);
	});

	it("retains distinct Per-Title writers and checks copies of one muxing", () => {
		const path = "media/{uuid}/";
		const fixture = plan(
			[protectedTs, { ...protectedTs, key: "second-ts", streamKey: "v540" }],
			{
				drm: [
					aes("video-ts", "origin", path),
					aes("second-ts", "origin", path),
				],
			},
		);
		const perTitle = encodingPlanSchema.parse({
			...fixture,
			renditions: fixture.renditions.map((rendition) => ({
				...rendition,
				mode: "PER_TITLE_TEMPLATE",
			})),
		});
		expect(clashes(perTitle)).toHaveLength(0);
		expect(
			clashes(
				encodingPlanSchema.parse({
					...perTitle,
					muxings: perTitle.muxings.map((muxing) =>
						muxing.key === "video-ts"
							? { ...muxing, destination: { outputKey: "origin", path } }
							: muxing,
					),
				}),
			),
		).toHaveLength(1);
	});

	it("blocks collisions between muxings of one Per-Title rendition", () => {
		const path = "media/{bitrate}/";
		const fixture = plan(
			[
				protectedTs,
				{
					...protectedTs,
					key: "secondary-ts",
					segmentNaming: "seg_1%number%.ts",
					destination: { outputKey: "origin", path },
				},
			],
			{ drm: [aes("video-ts", "origin", path)] },
		);
		const perTitle = encodingPlanSchema.parse({
			...fixture,
			renditions: fixture.renditions.map((rendition) =>
				rendition.key === "v1080"
					? { ...rendition, mode: "PER_TITLE_TEMPLATE" }
					: rendition,
			),
		});
		expect(clashes(perTitle)).toHaveLength(1);
	});

	it.each([
		[
			"separate bitrates",
			"media/{bitrate}/100000/",
			"media/200000/{bitrate}/",
			true,
		],
		[
			"normalized destination aliases",
			"media/unused/../{bitrate}/100000/",
			"media/200000/{bitrate}/",
			true,
		],
		[
			"compatible field constraints",
			"media/{bitrate}/100000/",
			"media/100000/{bitrate}/",
			true,
		],
		[
			"disjoint directory prefixes",
			"clear/{bitrate}/100000/",
			"protected/200000/{bitrate}/",
			false,
		],
		[
			"same result UUID",
			"media/result-{uuid}/{bitrate}/100000/",
			"media/result-{uuid}/200000/{bitrate}/",
			false,
		],
		[
			"same result UUID and bitrate",
			"media/{uuid}/{bitrate}/100000/",
			"media/{uuid}/100000/{bitrate}/",
			true,
		],
		[
			"wizard compound result directory",
			"media/{height}p_{bitrate}_{uuid}/{bitrate}/100000/",
			"media/{height}p_{bitrate}_{uuid}/200000/{bitrate}/",
			false,
		],
		[
			"compound result identifier at the start",
			"media/{uuid}_{bitrate}_{height}p/{bitrate}/100000/",
			"media/{uuid}_{bitrate}_{height}p/200000/{bitrate}/",
			false,
		],
		[
			"numeric fields around a compound result identifier",
			"media/{height}p_{uuid}_{width}/{bitrate}/100000/",
			"media/{height}p_{uuid}_{width}/200000/{bitrate}/",
			false,
		],
		[
			"compound identifier after a mixed numeric boundary",
			"media/{height}0p_{bitrate}0_{uuid}/{bitrate}/100000/",
			"media/{height}0p_{bitrate}0_{uuid}/200000/{bitrate}/",
			false,
		],
		[
			"compatible compound result paths",
			"media/{height}p_{bitrate}_{uuid}/{bitrate}/100000/",
			"media/{height}p_{bitrate}_{uuid}/100000/{bitrate}/",
			true,
		],
		[
			"ambiguous adjacent numeric fields",
			"media/{height}{bitrate}/{bitrate}/100000/",
			"media/{height}{bitrate}/1100000/{bitrate}/",
			true,
		],
		[
			"fixed-width UUID after adjacent bitrate",
			"media/{height}p_{bitrate}{uuid}/{bitrate}/100000/",
			"media/{height}p_{bitrate}{uuid}/200000/{bitrate}/",
			false,
		],
		[
			"repeated UUID around a decimal bitrate",
			"media/{uuid}_{bitrate}_{uuid}/{bitrate}/100000/",
			"media/{uuid}_{bitrate}_{uuid}/200000/{bitrate}/",
			false,
		],
		[
			"repeated UUID without separators",
			"media/{uuid}{bitrate}{uuid}01/{bitrate}/100000/",
			"media/{uuid}{bitrate}{uuid}01/200000/{bitrate}/",
			false,
		],
		[
			"compatible paths with a repeated UUID",
			"media/{uuid}_{bitrate}_{uuid}/{bitrate}/100000/",
			"media/{uuid}_{bitrate}_{uuid}/100000/{bitrate}/",
			true,
		],
		[
			"repeated UUIDs between dimensional fields",
			"media/{height}{uuid}{bitrate}{uuid}{width}/{bitrate}/100000/",
			"media/{height}{uuid}{bitrate}{uuid}{width}/200000/{bitrate}/",
			false,
		],
		[
			"repeated UUIDs between equal height fields",
			"media/{height}{uuid}{bitrate}{uuid}{height}/{bitrate}/100000/",
			"media/{height}{uuid}{bitrate}{uuid}{height}/200000/{bitrate}/",
			false,
		],
		[
			"aligned UUIDs with differing decimal layouts and literal hyphens",
			"media/result--{height}{uuid}{bitrate}{uuid}{width}/{bitrate}/100000/",
			"media/result--{width}{uuid}{bitrate}{uuid}{height}/200000/{bitrate}/",
			false,
		],
		[
			"aligned second UUID after one literal canonical UUID",
			"media/{height}{uuid}{bitrate}{uuid}{width}/{bitrate}/100000/",
			"media/{height}80000000-0000-4000-a000-000000000007{bitrate}{uuid}{width}/200000/{bitrate}/",
			false,
		],
		[
			"nonaligned UUIDs around literal canonical UUIDs",
			"media/{uuid}_anchor_80000000-0000-4000-a000-000000000006/{bitrate}/100000/",
			"media/80000000-0000-4000-a000-000000000007_anchor_{uuid}/200000/{bitrate}/",
			true,
		],
		[
			"same bitrate in a delimited numeric compound",
			"media/{height}p_{bitrate}/{bitrate}/100000/",
			"media/{height}p_{bitrate}/200000/{bitrate}/",
			false,
		],
		[
			"same bitrate required by the key",
			"media/{bitrate}/r/{bitrate}/100000/",
			"media/{bitrate}/r/200000/{bitrate}/",
			false,
		],
	] as const)("checks $0 for flexible results in both writer directions", (_case, first, second, conflicts) => {
		for (const [clear, encrypted] of [
			[first, second],
			[second, first],
		] as const) {
			const base = plan(
				[{ ...protectedTs, destination: { outputKey: "origin", path: clear } }],
				{
					drm: [aes("video-ts", "origin", encrypted)],
					perTitle: {
						h264Configuration: {
							minBitrate: 100_000,
							maxBitrate: 1_100_000,
							minBitrateStepSize: 2,
							maxBitrateStepSize: 11,
							autoRepresentations: {},
						},
					},
				},
			);
			const fixture = encodingPlanSchema.parse({
				...base,
				renditions: base.renditions.map((rendition) =>
					rendition.key === "v1080"
						? {
								...rendition,
								mode: "PER_TITLE_TEMPLATE",
								height: null,
								bitrate: null,
							}
						: rendition,
				),
			});
			expect(clashes(fixture)).toHaveLength(conflicts ? 1 : 0);
		}
	});

	it.each([
		{ name: "required resolution only", settings: {}, conflict: false },
		{
			name: "automatic results",
			settings: { autoRepresentations: {} },
			conflict: true,
		},
		{
			name: "forced extra result",
			settings: {
				fixedResolutionAndBitrateConfiguration: {
					forcedRenditionAboveHighestFixedRepresentation: 1,
				},
			},
			conflict: true,
		},
		{
			name: "ambiguous forced count",
			settings: { fixedResolutionAndBitrateConfiguration: {} },
			conflict: true,
		},
	])("uses result identity only for $name", ({ settings, conflict }) => {
		const base = plan(
			[
				{
					...protectedTs,
					destination: { outputKey: "origin", path: "media/{bitrate}/100000/" },
				},
			],
			{
				drm: [aes("video-ts", "origin", "media/200000/{bitrate}/")],
				perTitle: {
					h264Configuration: {
						minBitrate: 100_000,
						maxBitrate: 200_000,
						...settings,
					},
				},
			},
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
							height: 360,
							bitrate: null,
						}
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(conflict ? 1 : 0);
	});

	it.each([
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "job/{height}p/{bitrate}/",
			otherFolder: "job/360p/{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
			width: 640,
			height: null,
			folder: "job/{width}w/{bitrate}/",
			otherFolder: "job/640w/{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "job/{height}p/{bitrate}/",
			otherFolder: "job/540p/{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: 640,
			height: null,
			folder: "job/{height}p/{bitrate}/",
			otherFolder: "job/360p/{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE",
			width: undefined,
			height: 360,
			folder: "job/{height}p/{bitrate}/",
			otherFolder: "job/540p/{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE",
			width: undefined,
			height: null,
			folder: "job/{bitrate}/",
			otherFolder: "job/clear-{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}/",
			otherFolder: "media/4{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "job/{height}p/under/../{bitrate}/",
			otherFolder: "job/360p/1{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}{bitrate}/",
			otherFolder: "media/400000{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}4/",
			otherFolder: "media/5{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}4/",
			otherFolder: "media/4{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}/400000/",
			otherFolder: "media/500000/{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "media/{bitrate}/400000/",
			otherFolder: "media/400000/{bitrate}/",
			conflict: true,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "job/{bitrate}4/{bitrate}5/",
			otherFolder: "job/4{bitrate}/5{bitrate}/",
			conflict: false,
		},
		{
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			width: undefined,
			height: 360,
			folder: "job/{bitrate}4/{bitrate}4/",
			otherFolder: "job/4{bitrate}/4{bitrate}/",
			conflict: true,
		},
	])("compares $folder and $otherFolder for $mode with height $height", ({
		mode,
		width,
		height,
		folder,
		otherFolder,
		conflict,
	}) => {
		const base = plan(
			[{ ...protectedTs, destination: { outputKey: "origin", path: folder } }],
			{
				drm: [aes("video-ts", "origin", otherFolder)],
				perTitle: { h264Configuration: {} },
			},
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? { ...rendition, mode, height, width, bitrate: null }
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(conflict ? 1 : 0);
	});

	it("checks the resolved directory when a nested name walks above it", () => {
		const directory = "job/{bitrate}/";
		const base = plan(
			[
				protectedTs,
				{
					...protectedTs,
					key: "clear",
					segmentNaming: "../400000/seg_%number%.ts",
					destination: { outputKey: "origin", path: directory },
				},
			],
			{ drm: [aes("video-ts", "origin", directory)] },
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE",
							bitrate: null,
							height: null,
						}
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(1);
	});

	it("matches a subfolder written from the storage root and from a destination", () => {
		const base = plan(
			[
				{ ...protectedTs, segmentNaming: "../../media/seg_%number%.ts" },
				{
					...protectedTs,
					key: "clear",
					segmentNaming: "../../seg_%number%.ts",
					destination: { outputKey: "origin", path: "media/job/{bitrate}/" },
				},
			],
			{ drm: [aes("video-ts", "origin", "job/{bitrate}/")] },
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE",
							bitrate: null,
							height: null,
						}
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(1);
	});

	it.each([
		["", "seg_Ab12_1_2.ts", false],
		["", "seg_Ab12_1_1.ts", true],
		["nested/../", "seg_Ab12_1_2.ts", false],
		["nested/../", "seg_Ab12_1_1.ts", true],
	] as const)("binds shared numbers in random TS template %s against %s", (prefix, filename, overlaps) => {
		const path = "job/{bitrate}/";
		const base = plan(
			[
				{
					...protectedTs,
					segmentNamingTemplate: `${prefix}seg_{rand_chars:4}_%number%_%number%.ts`,
				},
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v1080",
					filename,
					destination: { outputKey: "origin", path },
				},
			],
			{ drm: [aes("video-ts", "origin", path)] },
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE",
							bitrate: null,
							height: null,
						}
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
	});

	it.each([
		[
			"media/{bitrate}/",
			"media/{bitrate}/sub/",
			"nested/../sub/seg_%number%_%number%.ts",
			"seg_1_2.ts",
			false,
		],
		[
			"media/{bitrate}/",
			"media/{bitrate}/sub/",
			"nested/../sub/seg_%number%_%number%.ts",
			"seg_1_1.ts",
			true,
		],
		[
			"job/{bitrate}4/",
			"job/4{bitrate}/",
			"nested/../seg_%number%_%number%.ts",
			"seg_1_2.ts",
			false,
		],
		[
			"job/{bitrate}4/",
			"job/4{bitrate}/",
			"nested/../seg_%number%_%number%.ts",
			"seg_1_1.ts",
			true,
		],
		[
			"job/{bitrate}/",
			"job/{bitrate}/1/",
			"%number%/seg_%number%.ts",
			"seg_2.ts",
			false,
		],
		[
			"job/{bitrate}/",
			"job/{bitrate}/1/",
			"%number%/seg_%number%.ts",
			"seg_1.ts",
			true,
		],
		[
			"job/{bitrate}/",
			"job/{bitrate}/400000/",
			"{bitrate}/seg_%number%.ts",
			"seg_1.ts",
			false,
		],
	] as const)("retains filename provenance below %s vs %s for %s and %s", (folder, otherFolder, segmentNaming, filename, overlaps) => {
		const base = plan(
			[
				{ ...protectedTs, segmentNaming },
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v1080",
					filename,
					destination: { outputKey: "origin", path: otherFolder },
				},
			],
			{ drm: [aes("video-ts", "origin", folder)] },
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			renditions: base.renditions.map((rendition) =>
				rendition.key === "v1080"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE",
							bitrate: null,
							height: null,
						}
					: rendition,
			),
		});
		expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
	});

	it.each([
		["seg_1_2.ts", false],
		["seg_1_1.ts", true],
	] as const)("binds repeated segment numbers before comparing literal %s", (filename, overlaps) => {
		const fixture = plan(
			[
				{ ...protectedTs, segmentNaming: "seg_%number%_%number%.ts" },
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v540",
					filename,
					destination: { outputKey: "origin", path: "media" },
				},
			],
			{ drm: [aes("video-ts")] },
		);
		expect(clashes(fixture)).toHaveLength(overlaps ? 1 : 0);
	});

	const atLeast1080 = {
		attribute: "HEIGHT",
		operator: "GREATER_THAN_OR_EQUAL",
		value: "1080",
	};
	const below1080 = { ...atLeast1080, operator: "LESS_THAN" };
	const atMost1080 = { ...atLeast1080, operator: "LESS_THAN_OR_EQUAL" };
	const differentAttribute = {
		attribute: "WIDTH",
		operator: "LESS_THAN",
		value: "1920",
	};
	const insideBox = {
		type: "AND",
		conditions: [below1080, differentAttribute],
	};
	const outsideBox = {
		type: "OR",
		conditions: [
			atLeast1080,
			{ ...differentAttribute, operator: "GREATER_THAN_OR_EQUAL" },
		],
	};
	const overlapsBox = {
		...outsideBox,
		conditions: [
			atLeast1080,
			{
				...differentAttribute,
				operator: "GREATER_THAN_OR_EQUAL",
				value: "1919",
			},
		],
	};

	it.each([
		{
			name: "complementary conditions",
			otherCondition: below1080,
			conflict: false,
		},
		{
			name: "overlap at the boundary",
			otherCondition: atMost1080,
			conflict: true,
		},
		{
			name: "different inputs",
			otherCondition: below1080,
			otherSource: "alternate",
			conflict: true,
		},
		{
			name: "disjoint AND branch",
			otherCondition: {
				type: "AND",
				conditions: [below1080, differentAttribute],
			},
			conflict: false,
		},
		{
			name: "unproven OR branch",
			otherCondition: {
				type: "OR",
				conditions: [below1080, differentAttribute],
			},
			conflict: true,
		},
		{
			name: "required track under DROP_MUXING",
			otherCondition: below1080,
			multitrack: "DROP_MUXING",
			conflict: false,
		},
		{
			name: "optional track under DROP_STREAM",
			otherCondition: below1080,
			multitrack: "DROP_STREAM",
			conflict: true,
		},
		{
			name: "condition and its inverse",
			leftCondition: insideBox,
			otherCondition: outsideBox,
			conflict: false,
		},
		{
			name: "overlapping thresholds in compound conditions",
			leftCondition: insideBox,
			otherCondition: overlapsBox,
			conflict: true,
		},
		{
			name: "one exact height and its exclusion",
			leftCondition: { type: "AND", conditions: [atLeast1080, atMost1080] },
			otherCondition: { ...atLeast1080, operator: "NOT_EQUAL" },
			conflict: false,
		},
		{
			name: "a two-value height range and one excluded height",
			leftCondition: {
				type: "AND",
				conditions: [atLeast1080, { ...atMost1080, value: "1081" }],
			},
			otherCondition: { ...atLeast1080, operator: "NOT_EQUAL" },
			conflict: true,
		},
	])("checks conditional writer exclusion for $name", ({
		leftCondition,
		otherCondition,
		otherSource,
		multitrack,
		conflict,
	}) => {
		const base = plan(
			[
				multitrack
					? {
							...protectedTs,
							additionalStreamKeys: ["a96"],
							streamConditionsMode: multitrack,
						}
					: protectedTs,
				{
					kind: "PROGRESSIVE_TS",
					key: "file",
					streamKey: "v540",
					filename: "seg_1.ts",
					destination: { outputKey: "origin", path: "media" },
				},
			],
			{ drm: [aes("video-ts")] },
		);
		const fixture = encodingPlanSchema.parse({
			...base,
			ingest: [
				...base.ingest,
				{ ...base.ingest[0], key: "alternate", inputPath: "alternate.mov" },
				{ ...base.ingest[0], key: "audio", selectionMode: "AUDIO_RELATIVE" },
			],
			renditions: [
				...base.renditions.map((rendition) =>
					rendition.key === "v1080"
						? { ...rendition, conditions: leftCondition ?? atLeast1080 }
						: {
								...rendition,
								ingestKey: otherSource ?? rendition.ingestKey,
								conditions: otherCondition,
							},
				),
				{
					key: "a96",
					ingestKey: "audio",
					codec: "AAC",
					bitrate: 96_000,
					rate: 48_000,
				},
			],
		});
		expect(clashes(fixture)).toHaveLength(conflict ? 1 : 0);
		expect(
			clashes({ ...fixture, muxings: [...fixture.muxings].reverse() }),
		).toHaveLength(conflict ? 1 : 0);
	});
});
