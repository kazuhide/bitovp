import { describe, expect, it } from "vitest";
import {
	PER_TITLE_ATTRIBUTION_VERSION,
	PER_TITLE_SCHEMA_VERSION,
	type PerTitleResultsSnapshot,
} from "../plan/per-title-results";
import { encodingPlanSchema } from "../plan/schema";
import { validatePlan } from "../plan/validate";
import { perTitleRungsFromSnapshot } from "../vmaf/per-title-population";
import { enumerateBandingQcTargets, enumerateQcTargets } from "../vmaf/targets";
import { compileExpectedArtefacts } from "./expected";
import { perTitleActualPopulations } from "./per-title-actual";

type ResultStream = PerTitleResultsSnapshot["streams"][number];

const output = (outputId: string, outputPath: string) => ({
	outputId,
	outputPath,
});

const snapshot = (
	streams: ResultStream[],
	overrides: Partial<PerTitleResultsSnapshot> = {},
): PerTitleResultsSnapshot => ({
	capturedAt: "2026-08-31T00:00:00.000Z",
	schemaVersion: PER_TITLE_SCHEMA_VERSION,
	attributionVersion: PER_TITLE_ATTRIBUTION_VERSION,
	streams,
	scan: {
		streamsListed: streams.length + 2,
		templatesListed: 2,
		templatesDeclared: 2,
		resultsCaptured: streams.length,
		muxingsListed: streams.reduce((n, stream) => n + stream.muxings.length, 0),
		complete: true,
		codecConfigErrors: 0,
		unattributed: streams.filter(
			(stream) => stream.templateRendition === undefined,
		).length,
	},
	...overrides,
});

const result = (
	streamId: string,
	templateRendition: string | undefined,
	muxings: ResultStream["muxings"],
): ResultStream => ({
	streamId,
	mode: "PER_TITLE_RESULT",
	...(templateRendition !== undefined ? { templateRendition } : {}),
	codecType: "H264",
	params: {},
	muxings,
});

const qc = (
	muxingId: string,
	filename: string,
	variant: string,
	outputs = [output("provider-origin", `video/${variant}/qc/`)],
): ResultStream["muxings"][number] => ({
	muxingId,
	muxingType: "MP4",
	filename,
	outputs,
	drm: [],
});

describe("perTitleActualPopulations", () => {
	const providers = { origin: "provider-origin" };
	const plan = encodingPlanSchema.parse({
		planVersion: 1,
		name: "QC population",
		bitmovin: {},
		generation: { timing: "POST_ENCODING" },
		inputs: [
			{
				key: "main",
				kind: "S3",
				bucket: "input",
				credentialId: "00000000-0000-4000-8000-000000000001",
			},
		],
		outputs: [
			{
				key: "origin",
				kind: "S3",
				bucket: "output",
				credentialId: "00000000-0000-4000-8000-000000000002",
			},
		],
		ingest: [
			{
				key: "video",
				inputKey: "main",
				inputPath: "input.mp4",
				selectionMode: "VIDEO_RELATIVE",
			},
		],
		renditions: [
			{
				key: "vpt",
				ingestKey: "video",
				codec: "H264",
				mode: "PER_TITLE_TEMPLATE",
				height: null,
				bitrate: null,
			},
		],
		muxings: [
			{
				kind: "MP4",
				key: "video",
				streamKey: "vpt",
				filename: "delivery.mp4",
				destination: { outputKey: "origin", path: "media/{bitrate}/qc" },
			},
		],
		qc: { vmaf: true, mirrorPath: "analysis/{height}/{bitrate}" },
	});
	const measured = (id: string, bitrate: number) =>
		result(id, "vpt", [
			qc(`${id}-delivery`, "delivery.mp4", "", [
				output("provider-origin", `media/${bitrate}/qc/`),
			]),
			qc(`${id}-mirror`, "vpt.mp4", "", [
				output("provider-origin", `analysis/360/${bitrate}/qc/`),
			]),
		]);

	it.each([
		["{height}p", "360p", "720p"],
		["{width}w", "640w", "1280w"],
	] as const)("uses the same fixed %s to prove delivery disjointness, select the QC mirror and verify its variant", (variable, mine, other) => {
		const fixed = (delivery: string) =>
			encodingPlanSchema.parse({
				...plan,
				renditions: [
					{
						...plan.renditions[0],
						mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
						height: 360,
						width: 640,
					},
				],
				perTitle: {
					h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
				},
				muxings: [
					{
						...plan.muxings[0],
						filename: "vpt.mp4",
						destination: {
							outputKey: "origin",
							path: `media/${delivery}/{bitrate}/qc`,
						},
					},
				],
				qc: {
					vmaf: true,
					banding: true,
					mirrorPath: `media/${variable}/{bitrate}`,
				},
			});
		const source = fixed(other);
		expect(
			validatePlan(source).filter((issue) => issue.level === "error"),
		).toEqual([]);
		expect(validatePlan(fixed(mine))).toContainEqual(
			expect.objectContaining({ code: "PLAN_QC_MIRROR_OUTPUT_COLLISION" }),
		);
		const delivery = qc("delivery", "vpt.mp4", "", [
			output("provider-origin", `media/${other}/150000/qc/`),
		]);
		const mirror = qc("mirror", "vpt.mp4", "", [
			output("provider-origin", `media/${mine}/150000/qc/`),
		]);
		const full = snapshot([result("s1", "vpt", [delivery, mirror])]);
		const missing = snapshot([result("s1", "vpt", [delivery])]);
		const targets = [
			...enumerateQcTargets(source),
			...enumerateBandingQcTargets(source),
		];
		expect(targets).toHaveLength(2);
		for (const target of targets) {
			const selected = { ...target, providerOutputId: "provider-origin" };
			expect(perTitleRungsFromSnapshot(full, selected)).toMatchObject([
				{ variant: `${mine}/150000`, providerResult: { muxingId: "mirror" } },
			]);
			expect(perTitleRungsFromSnapshot(missing, selected)).toMatchObject([
				{ missing: true },
			]);
		}
		expect(compileExpectedArtefacts(source).qc?.mirrors[0]?.dir.pattern).toBe(
			`media/${mine}/{bitrate}/qc/`,
		);
		expect(
			perTitleActualPopulations(
				{ origin: "step", snapshot: full },
				source,
				providers,
			),
		).toMatchObject({
			status: "complete",
			qc: [{ variant: `${mine}/150000`, mirrors: [{ muxingId: "mirror" }] }],
			deliveryMuxings: [{ muxingId: "delivery" }],
		});
		expect(
			perTitleActualPopulations(
				{ origin: "step", snapshot: missing },
				source,
				providers,
			),
		).toMatchObject({
			status: "complete",
			qc: [{ mirrors: [] }],
			deliveryMuxings: [{ muxingId: "delivery" }],
		});
	});

	it.each([
		["{bitrate}/100000", "200000/{bitrate}", "200000/100000"],
		["200000/{bitrate}", "{bitrate}/100000", "200000/100000"],
		["{bitrate}", "{uuid}", "200000"],
		["{uuid}", "{bitrate}", "200000"],
	])("cannot verify a legacy delivery %s through an overlapping QC template %s", (delivery, mirror, resolved) => {
		const source = encodingPlanSchema.parse({
			...plan,
			renditions: [
				{
					...plan.renditions[0],
					mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
					height: 360,
				},
			],
			perTitle: {
				h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
			},
			muxings: [
				{
					...plan.muxings[0],
					filename: "vpt.mp4",
					destination: { outputKey: "origin", path: `media/${delivery}/qc` },
				},
			],
			qc: { vmaf: true, mirrorPath: `media/${mirror}` },
		});
		const lone = qc("delivery", "vpt.mp4", "", [
			output("provider-origin", `media/${resolved}/qc/`),
		]);
		const capture = snapshot([result("s1", "vpt", [lone])]);
		expect(
			perTitleActualPopulations(
				{ origin: "step", snapshot: capture },
				source,
				providers,
			),
		).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/ambiguous QC mirror/i),
		});
	});

	it("keeps a delivery MP4 on another provider output when it shares the exact QC key", () => {
		const source = encodingPlanSchema.parse({
			...plan,
			outputs: [
				...plan.outputs,
				{ ...plan.outputs[0], key: "delivery", bucket: "other-output" },
			],
			muxings: [
				...plan.muxings,
				{
					...plan.muxings[0],
					key: "other",
					filename: "vpt.mp4",
					destination: {
						outputKey: "delivery",
						path: "analysis/{height}/{bitrate}/qc",
					},
				},
			],
		});
		expect(
			validatePlan(source).filter(
				(issue) => issue.code === "PLAN_QC_MIRROR_OUTPUT_COLLISION",
			),
		).toEqual([]);
		const path = "analysis/360/150000/qc/";
		const delivery = qc("delivery", "vpt.mp4", "", [
			output("provider-delivery", path),
		]);
		const mirror = qc("mirror", "vpt.mp4", "", [
			output("provider-origin", path),
		]);
		const view = {
			origin: "step" as const,
			snapshot: snapshot([result("s1", "vpt", [delivery, mirror])]),
		};
		const bound = { ...providers, delivery: "provider-delivery" };
		expect(perTitleActualPopulations(view, source, bound)).toMatchObject({
			status: "complete",
			qc: [{ mirrors: [{ muxingId: "mirror", outputId: "provider-origin" }] }],
			deliveryMuxings: [
				{ muxingId: "delivery", legs: [{ outputId: "provider-delivery" }] },
			],
		});
		for (const ids of [{}, { ...bound, origin: "provider-delivery" }]) {
			expect(perTitleActualPopulations(view, source, ids)).toMatchObject({
				status: "incomplete",
				reason: expect.stringMatching(/provider output identity/),
			});
		}
		const missing = {
			...view,
			snapshot: snapshot([result("s1", "vpt", [delivery])]),
		};
		expect(perTitleActualPopulations(missing, source, bound)).toMatchObject({
			qc: [{ mirrors: [] }],
			deliveryMuxings: [{ muxingId: "delivery" }],
		});
	});
	it("keeps clear and encrypted delivery legs separate from planned primary and copy outputs", () => {
		const source = encodingPlanSchema.parse({
			...plan,
			outputs: [
				...plan.outputs,
				{ ...plan.outputs[0], key: "copy", bucket: "other-bucket" },
			],
			deliveryMirrors: [{ outputKey: "copy" }],
		});
		const path = "analysis/360/150000/qc/";
		const mirror = {
			...qc("mirror", "vpt.mp4", "", [
				output("provider-copy", path),
				output("provider-other", path),
				output("provider-origin", path),
			]),
			drm: [
				{
					drmId: "drm",
					drmType: "CENC",
					outputs: [output("provider-origin", path)],
				},
			],
		};
		const view = {
			origin: "step" as const,
			snapshot: snapshot([result("s1", "vpt", [mirror])]),
		};
		expect(
			perTitleActualPopulations(view, source, {
				...providers,
				copy: "provider-copy",
			}),
		).toMatchObject({
			status: "complete",
			qc: [
				{
					mirrors: [
						{ outputId: "provider-copy" },
						{ outputId: "provider-origin" },
					],
				},
			],
			deliveryMuxings: [
				{
					muxingId: "mirror",
					legs: [
						{ outputId: "provider-other" },
						{ outputId: "provider-origin", drmId: "drm" },
					],
				},
			],
		});
		expect(perTitleActualPopulations(view, source, providers)).toMatchObject({
			status: "incomplete",
		});
	});
	it("identifies QC-only templates without delivery muxings", () => {
		const expected = compileExpectedArtefacts(
			encodingPlanSchema.parse({ ...plan, qc: { ...plan.qc, only: true } }),
		);
		expect(expected.muxings).toEqual([]);
		expect(expected.qc?.perTitleRenditionKeys).toEqual(["vpt"]);
	});
	it("joins same-height QC scores to the same multi-directory RESULT variants while keeping delivery under qc separate", () => {
		const capture = snapshot([measured("s1", 150000), measured("s2", 240000)]);
		const [target] = enumerateQcTargets(plan);
		if (!target) throw Error("missing target");
		const scored = perTitleRungsFromSnapshot(capture, {
			...target,
			providerOutputId: "provider-origin",
		});
		const actual = perTitleActualPopulations(
			{ origin: "step", snapshot: capture },
			plan,
			providers,
		);
		if (actual.status !== "complete") throw Error(actual.reason);
		expect(scored.map((r) => r.variant)).toEqual(["360/150000", "360/240000"]);
		expect(actual.qc.map((unit) => unit.variant)).toEqual(
			scored.map((r) => r.variant),
		);
		expect(
			actual.qc.map((unit) => unit.mirrors.map((m) => m.muxingId)),
		).toEqual([["s1-mirror"], ["s2-mirror"]]);
		expect(actual.deliveryMuxings.map((m) => m.muxingId)).toEqual([
			"s1-delivery",
			"s2-delivery",
		]);
	});

	it("cannot verify two RESULTs that wrote the same QC object", () => {
		const capture = snapshot([measured("s1", 150000), measured("s2", 150000)]);
		expect(
			perTitleActualPopulations(
				{ origin: "step", snapshot: capture },
				plan,
				providers,
			),
		).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/ambiguous/i),
		});
	});

	it("retains sanitized RESULT codec parameters and prefers applied dimensions", () => {
		const actual = perTitleActualPopulations({
			origin: "step",
			snapshot: snapshot([
				{
					...result("stream-a", "template-a", []),
					params: { width: 640, height: 360, bitrate: 200_000, rate: 24 },
					appliedSettings: { width: 320, height: 180 },
				},
				{
					...result("stream-b", "template-a", []),
					params: { width: 960, height: 540, bitrate: 800_000, rate: 30 },
				},
			]),
		});
		expect(actual).toMatchObject({
			status: "complete",
			results: [
				{ video: { width: 320, height: 180, bitrate: 200_000, fps: 24 } },
				{ video: { width: 960, height: 540, bitrate: 800_000, fps: 30 } },
			],
		});
	});

	it.each([
		0,
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		"180",
		null,
	])("does not promote invalid RESULT parameters into media expectations (%s)", (value) => {
		const actual = perTitleActualPopulations({
			origin: "snapshot",
			snapshot: snapshot([
				{
					...result("stream-a", "template-a", []),
					params: { width: value, height: value, bitrate: value, rate: value },
				},
			]),
		});
		expect(actual.status).toBe("complete");
		if (actual.status !== "complete") return;
		expect(actual.results[0]).not.toHaveProperty("video");
	});

	it("derives one QC unit per RESULT rung while keeping every delivery output leg", () => {
		const actual = perTitleActualPopulations({
			origin: "step",
			snapshot: snapshot([
				result("stream-a", "template-a", [
					qc("qc-a", "template-a.mp4", "360p_400000_a", [
						output("provider-origin", "video/360p_400000_a/qc/"),
						output("provider-mirror", "video/360p_400000_a/qc/"),
					]),
					{
						muxingId: "mux-a",
						muxingType: "FMP4",
						outputs: [
							output("provider-origin", "video/360p_400000_a/dash/"),
							output("provider-mirror", "video/360p_400000_a/dash/"),
						],
						drm: [],
					},
				]),
				result("stream-b", "template-b", [
					qc("qc-b", "template-b.mp4", "720p_1800000_b"),
					{
						muxingId: "mux-b",
						muxingType: "FMP4",
						outputs: [output("provider-origin", "video/720p_1800000_b/dash/")],
						drm: [],
					},
				]),
			]),
		});

		expect(actual.status).toBe("complete");
		if (actual.status !== "complete") return;
		expect(actual.results).toEqual([
			{
				streamId: "stream-a",
				templateRendition: "template-a",
				codecType: "H264",
			},
			{
				streamId: "stream-b",
				templateRendition: "template-b",
				codecType: "H264",
			},
		]);
		expect(
			actual.qc.map(({ streamId, variant, mirrors }) => ({
				streamId,
				variant,
				mirrors: mirrors.length,
				filename: mirrors[0]?.filename,
			})),
		).toEqual([
			{
				streamId: "stream-a",
				variant: "360p_400000_a",
				mirrors: 2,
				filename: "template-a.mp4",
			},
			{
				streamId: "stream-b",
				variant: "720p_1800000_b",
				mirrors: 1,
				filename: "template-b.mp4",
			},
		]);
		expect(
			actual.deliveryMuxings.map(({ muxingId, legs }) => ({
				muxingId,
				legs: legs.map((leg) => [leg.outputId, leg.resolvedPath]),
			})),
		).toEqual([
			{
				muxingId: "mux-a",
				legs: [
					["provider-mirror", "video/360p_400000_a/dash/"],
					["provider-origin", "video/360p_400000_a/dash/"],
				],
			},
			{
				muxingId: "mux-b",
				legs: [["provider-origin", "video/720p_1800000_b/dash/"]],
			},
		]);
	});

	it("does not collapse direct, DRM-only, or clear-plus-DRM fan-out", () => {
		const actual = perTitleActualPopulations({
			origin: "snapshot",
			snapshot: snapshot([
				result("stream-a", "template-a", [
					qc("qc-a", "template-a.mp4", "360p_a"),
					{
						muxingId: "two-direct",
						muxingType: "FMP4",
						outputs: [
							output("out-a", "direct/a/"),
							output("out-b", "direct/a/"),
						],
						drm: [],
					},
					{
						muxingId: "two-drm",
						muxingType: "FMP4",
						outputs: [],
						drm: [
							{
								drmId: "cenc-a",
								drmType: "CENC",
								outputs: [output("out-a", "drm/a/")],
							},
							{
								drmId: "fairplay-b",
								drmType: "FAIRPLAY",
								outputs: [output("out-b", "drm/b/")],
							},
						],
					},
					{
						muxingId: "clear-and-drm",
						muxingType: "FMP4",
						outputs: [output("out-a", "both/clear/")],
						drm: [
							{
								drmId: "cenc-b",
								drmType: "CENC",
								outputs: [output("out-b", "both/drm/")],
							},
						],
					},
				]),
			]),
		});

		expect(actual.status).toBe("complete");
		if (actual.status !== "complete") return;
		const legs = Object.fromEntries(
			actual.deliveryMuxings.map((muxing) => [
				muxing.muxingId,
				muxing.legs.map((leg) => ({
					outputId: leg.outputId,
					drmId: leg.drmId ?? "clear",
				})),
			]),
		);
		expect(legs).toEqual({
			"two-direct": [
				{ outputId: "out-a", drmId: "clear" },
				{ outputId: "out-b", drmId: "clear" },
			],
			"two-drm": [
				{ outputId: "out-a", drmId: "cenc-a" },
				{ outputId: "out-b", drmId: "fairplay-b" },
			],
			"clear-and-drm": [
				{ outputId: "out-a", drmId: "clear" },
				{ outputId: "out-b", drmId: "cenc-b" },
			],
		});
	});

	it("classifies a truncated, legacy, or identity-incomplete snapshot as UNVERIFIED", () => {
		const healthy = result("stream-a", "template-a", [
			qc("qc-a", "template-a.mp4", "360p_a"),
		]);
		const truncated = perTitleActualPopulations({
			origin: "step",
			snapshot: snapshot([healthy], {
				scan: {
					...snapshot([healthy]).scan,
					complete: false,
				},
			}),
		});
		const legacy = perTitleActualPopulations({
			origin: "snapshot",
			snapshot: snapshot([healthy], {
				schemaVersion: undefined,
				attributionVersion: undefined,
			}),
		});
		const noOutputId = perTitleActualPopulations({
			origin: "step",
			snapshot: snapshot([
				result("stream-a", "template-a", [
					{
						...qc("qc-a", "template-a.mp4", "360p_a"),
						outputs: [{ outputPath: "video/360p_a/qc/" }],
					},
				]),
			]),
		});

		expect(truncated).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/complete=false/),
		});
		expect(legacy).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/legacy.*version/i),
		});
		expect(noOutputId).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/outputId/),
		});
	});

	it("keeps an unattributed RESULT in both populations so the engine can fail it explicitly", () => {
		const actual = perTitleActualPopulations({
			origin: "step",
			snapshot: snapshot([
				result("unattributed", undefined, [
					qc("qc-u", "unknown.mp4", "360p_u"),
					{
						muxingId: "mux-u",
						muxingType: "FMP4",
						outputs: [output("out-a", "video/360p_u/")],
						drm: [],
					},
				]),
			]),
		});

		expect(actual.status).toBe("complete");
		if (actual.status !== "complete") return;
		expect(actual.results).toEqual([
			{ streamId: "unattributed", codecType: "H264" },
		]);
		expect(actual.qc[0]).toMatchObject({ streamId: "unattributed" });
		expect(actual.deliveryMuxings[0]).toMatchObject({
			streamId: "unattributed",
			muxingId: "mux-u",
		});
	});
});
