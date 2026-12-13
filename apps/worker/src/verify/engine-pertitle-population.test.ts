import type {
	ExpectedArtefacts,
	ExpectedMuxing,
	PerTitleActualPopulations,
} from "@bitovp/core";
import {
	compileExpectedArtefacts,
	instantiateWatchPlan,
	PER_TITLE_ATTRIBUTION_VERSION,
	PER_TITLE_SCHEMA_VERSION,
	perTitleActualPopulations,
	validatePlan,
} from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/vmaf-only-h264.plan.json";
import type { EngineDeps, ObjectEntry } from "./engine";
import { verifyArtefacts } from "./engine";
import { makeForeignKeyFilter } from "./job";
import { vodOutcomeForReport } from "./verification-report";

const pathPattern = (pattern: string) => ({
	pattern,
	prefix: pattern.slice(0, pattern.indexOf("{")),
	templated: true,
});

const muxing = (key: string): ExpectedMuxing => ({
	muxingKey: key,
	streamKey: key,
	renditionKey: key,
	container: "FMP4_SEGMENTED",
	outputKey: "origin",
	dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/"),
	initSegment: "init.mp4",
	segmentNaming: "seg_%number%.m4s",
	segmentLengthSec: 6,
	video: { height: 360, codec: "H264", bitrate: null },
	perTitle: true,
	perTitleMode: "FIXED",
});

const expected = (
	muxings: ExpectedMuxing[],
	overrides: Partial<ExpectedArtefacts> = {},
): ExpectedArtefacts => ({
	planName: "actual population",
	outputKeys: ["origin"],
	muxings,
	manifests: [],
	drm: [],
	thumbnails: [],
	sprites: [],
	multiEncoding: false,
	notes: [],
	...overrides,
});

function engineDeps(
	objects: ObjectEntry[],
	overrides: Partial<EngineDeps>,
): EngineDeps & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		listAll: async (outputKey, prefix) => {
			calls.push(`${outputKey}:${prefix}`);
			return objects.filter((object) => object.key.startsWith(prefix));
		},
		fetchObject: async (_outputKey, key) => key,
		fetchConcatenated: async (_outputKey, keys) => keys.join("+"),
		probe: async () => ({ height: 360, videoCodec: "h264" }),
		scanBoxes: async () => ({ psshSystemIds: [] }),
		readText: async () => "",
		parseHls: async () => ({ variants: [], media: [] }),
		parseDash: async () => ({ representations: [], periods: 0 }),
		...overrides,
	};
}

const twoResults: PerTitleActualPopulations = {
	status: "complete",
	results: [
		{ streamId: "stream-a", templateRendition: "fixed-a" },
		{ streamId: "stream-b", templateRendition: "fixed-b" },
	],
	qc: [
		{
			streamId: "stream-a",
			templateRendition: "fixed-a",
			variant: "360p_400000_a",
			mirrors: [],
		},
		{
			streamId: "stream-b",
			templateRendition: "fixed-b",
			variant: "720p_1800000_b",
			mirrors: [],
		},
	],
	deliveryMuxings: [
		{
			streamId: "stream-a",
			templateRendition: "fixed-a",
			muxingId: "mux-a",
			muxingType: "FMP4",
			legs: [
				{
					streamId: "stream-a",
					templateRendition: "fixed-a",
					muxingId: "mux-a",
					muxingType: "FMP4",
					outputId: "provider-origin",
					resolvedPath: "video/shared/360p_400000_a/",
				},
			],
		},
		{
			streamId: "stream-b",
			templateRendition: "fixed-b",
			muxingId: "mux-b",
			muxingType: "FMP4",
			legs: [
				{
					streamId: "stream-b",
					templateRendition: "fixed-b",
					muxingId: "mux-b",
					muxingType: "FMP4",
					outputId: "provider-origin",
					resolvedPath: "video/shared/720p_1800000_b/",
				},
			],
		},
	],
};

describe("Watch Folder QC proof", () => {
	const now = new Date("2026-04-01T00:00:00Z");
	function watch(basename: string, only = false) {
		const created = instantiateWatchPlan({
			presetBody: {
				...base,
				bitmovin: {
					...base.bitmovin,
					accountId: "00000000-0000-4000-8000-000000000abc",
				},
				renditions: [
					{
						...base.renditions[0],
						key: "v",
						...(only
							? {
									mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
									bitrate: null,
								}
							: {}),
					},
				],
				muxings: [
					{
						key: "media",
						kind: "MP4",
						streamKey: "v",
						filename: "v.mp4",
						destination: {
							outputKey: "origin",
							path: only ? "media/{uuid}" : "media",
						},
					},
				],
				...(only ? { perTitle: { h264Configuration: {} } } : {}),
				qc: { vmaf: true, only, mirrorPath: only ? "review/{uuid}" : "review" },
			},
			objectKey: `in/${basename}.mov`,
			rule: {
				name: "source",
				bucket: "upload",
				prefix: "in/",
				credentialId: "00000000-0000-4000-8000-000000000def",
				outputPrefixTemplate: "out/{basename}-{uuid}",
				labels: [],
			},
			now,
			uuid: "unique",
		});
		if (!created.ok) throw new Error(JSON.stringify(created.issues));
		expect(
			validatePlan(created.plan).filter((issue) => issue.level === "error"),
		).toEqual([]);
		return created.plan;
	}
	it.each([
		"movie{cut}",
		"movie{height}",
	])("checks the exact standard mirror for %s, even for an overbroad listing", async (basename) => {
		const expected = compileExpectedArtefacts(watch(basename));
		const root = `out/${basename}-unique/`;
		const dir = `${root}review/qc/`;
		const key = `${dir}v.mp4`;
		const media = `${root}media/v.mp4`;
		const foreignKeyFilter = makeForeignKeyFilter(expected, now);
		expect(
			foreignKeyFilter("out/movie360-unique/review/qc/v.mp4", {}, "origin"),
		).toBe(true);
		for (const status of ["missing", "stale", "present"]) {
			const probeKeys: string[] = [];
			const listAll = vi.fn(async () => [
				{ key: media, size: 200 },
				{ key: `${dir}nested/v.mp4`, size: 200 },
				{ key: `${dir}another-v.mp4`, size: 200 },
				{ key: "out/movie360-unique/review/qc/v.mp4", size: 200 },
				...(status === "missing"
					? []
					: [
							{
								key,
								size: 200,
								lastModified:
									status === "stale"
										? "2025-01-01T00:00:00Z"
										: now.toISOString(),
							},
						]),
			]);
			const report = await verifyArtefacts(
				expected,
				engineDeps([], {
					foreignKeyFilter,
					listAll,
					fetchConcatenated: async (_output, keys) => {
						probeKeys.push(...keys);
						return keys.join("+");
					},
				}),
			);
			expect(listAll).toHaveBeenCalledWith("origin", dir);
			expect(listAll.mock.calls).not.toContainEqual(["origin", "out/movie"]);
			expect(report.checks).toContainEqual(
				expect.objectContaining({
					id: "qc:mirror:v",
					verdict: status === "present" ? "PASS" : "FAIL",
				}),
			);
			expect(probeKeys.filter((path) => path !== media)).toEqual(
				status === "present" ? [key] : [],
			);
		}
	});
	it("requires complete evidence for a QC-only Per-Title plan, including the exact primary output", async () => {
		const plan = watch("movie{cut}", true);
		const expected = compileExpectedArtefacts(plan);
		const path = "out/movie{cut}-unique/review/result-a/qc/";
		const providerOutputIds = { origin: "primary" };
		const population = perTitleActualPopulations(
			{
				origin: "step",
				snapshot: {
					capturedAt: now.toISOString(),
					schemaVersion: PER_TITLE_SCHEMA_VERSION,
					attributionVersion: PER_TITLE_ATTRIBUTION_VERSION,
					streams: [
						{
							streamId: "stream-a",
							templateRendition: "v",
							mode: "PER_TITLE_RESULT",
							codecType: "H264",
							params: {},
							muxings: [
								{
									muxingId: "mirror",
									muxingType: "MP4",
									filename: "v.mp4",
									outputs: [{ outputId: "primary", outputPath: path }],
									drm: [],
								},
							],
						},
					],
					scan: {
						streamsListed: 2,
						templatesListed: 1,
						templatesDeclared: 1,
						resultsCaptured: 1,
						muxingsListed: 1,
						complete: true,
						codecConfigErrors: 0,
						unattributed: 0,
					},
				},
			},
			plan,
			providerOutputIds,
		);
		if (population.status !== "complete") throw new Error(population.reason);
		const verify = async (
			actual?: PerTitleActualPopulations,
			artifacts = expected,
		) => {
			const deps = engineDeps([{ key: `${path}v.mp4`, size: 200 }], {
				perTitlePopulations: actual,
				providerOutputIds,
				foreignKeyFilter: makeForeignKeyFilter(artifacts, now),
			});
			const report = await verifyArtefacts(artifacts, deps);
			return {
				report,
				verdict: vodOutcomeForReport(report, "watch", true).verdict,
				calls: deps.calls,
			};
		};
		const valid = await verify(population);
		expect(valid.verdict).toBe("PASS");
		expect(valid.report.counts).toMatchObject({ SKIP: 0, WARN: 0, FAIL: 0 });
		expect(valid.calls).toEqual([`origin:${path}`]);
		for (const missing of [
			undefined,
			{ status: "incomplete", reason: "legacy" } as const,
		]) {
			const result = await verify(missing);
			expect(result.verdict).toBe("INVALID");
			expect(result.calls).toEqual([]);
		}
		for (const broken of [
			{ ...population, results: [] },
			{ ...population, qc: [] },
			{ ...population, qc: [...population.qc, ...population.qc] },
			{ ...population, deliveryMuxings: twoResults.deliveryMuxings },
		])
			expect((await verify(broken)).verdict).not.toBe("PASS");
		const additional = structuredClone(expected);
		if (!additional.qc) throw Error("Missing QC expectation");
		additional.qc.requiredPerTitleRenditionKeys = ["v", "required"];
		expect((await verify(population, additional)).verdict).toBe("FAIL");
		for (const patch of [
			{ outputId: "copy" },
			{ resolvedPath: path.replace("{cut}", "X") },
			{ filename: "other.mp4" },
		]) {
			const modified = structuredClone(population);
			const first = modified.qc[0]?.mirrors[0];
			if (!first) throw Error("Missing test mirror");
			Object.assign(first, patch);
			const result = await verify(modified);
			expect(result.verdict).not.toBe("PASS");
			expect(result.calls).toEqual([]);
		}
	});
});

describe("verifyArtefacts — per-title actual RESULT population", () => {
	it("never reports an empty eligible/checked output-leg set as a closed delivery", async () => {
		const flexible = {
			...muxing("flexible"),
			perTitleMode: "TEMPLATE" as const,
		};
		const deps = engineDeps([], {
			perTitlePopulations: {
				status: "complete",
				results: [],
				qc: [],
				deliveryMuxings: [],
			},
			providerOutputIds: { origin: "provider-origin" },
		});
		const report = await verifyArtefacts(expected([flexible]), deps);

		expect(
			report.checks.find((check) => check.id === "pertitle:delivery:closure"),
		).toMatchObject({ verdict: "FAIL" });
	});

	it("does not PASS a flexible template as legitimately pruned while attribution is incomplete", async () => {
		const flexible = {
			...muxing("flexible"),
			perTitleMode: "TEMPLATE" as const,
		};
		const deps = engineDeps([], {
			perTitlePopulations: {
				status: "complete",
				results: [{ streamId: "result-u" }],
				qc: [{ streamId: "result-u", variant: "result-u", mirrors: [] }],
				deliveryMuxings: [],
			},
			providerOutputIds: { origin: "provider-origin" },
		});
		const report = await verifyArtefacts(expected([flexible]), deps);

		expect(
			report.checks.find((check) => check.id === "pertitle:template:flexible"),
		).toMatchObject({ verdict: "SKIP" });
		expect(
			report.checks.find((check) => check.id === "pertitle:delivery:closure"),
		).toMatchObject({ verdict: "FAIL" });
	});

	it("inspects each provider output leg once at its resolved path, never once per shared template prefix", async () => {
		const objects = ["360p_400000_a", "720p_1800000_b"].flatMap((variant) => [
			{ key: `video/shared/${variant}/init.mp4`, size: 100 },
			{ key: `video/shared/${variant}/seg_1.m4s`, size: 1_000 },
		]);
		const deps = engineDeps(objects, {
			perTitlePopulations: twoResults,
			providerOutputIds: { origin: "provider-origin" },
		});
		const report = await verifyArtefacts(
			expected([muxing("fixed-a"), muxing("fixed-b")]),
			deps,
		);

		expect(report.checks.filter((check) => check.verdict === "FAIL")).toEqual(
			[],
		);
		expect(deps.calls).toEqual([
			"origin:video/shared/360p_400000_a/",
			"origin:video/shared/720p_1800000_b/",
		]);
		expect(
			report.checks
				.filter((check) => check.id.startsWith("pertitle:delivery:fixed-"))
				.map((check) => check.id),
		).toEqual([
			"pertitle:delivery:fixed-a:stream-a:mux-a:clear:provider-origin",
			"pertitle:delivery:fixed-b:stream-b:mux-b:clear:provider-origin",
		]);
		expect(
			report.checks.find((check) => check.id === "pertitle:delivery:closure"),
		).toMatchObject({ verdict: "PASS" });
		expect(
			report.checks.find((check) => check.id === "pertitle:delivery:reuse"),
		).toMatchObject({ verdict: "PASS" });
	});

	it("checks readable provider legs and reports an unbound mirror as incomplete", async () => {
		const [material] = twoResults.deliveryMuxings;
		const leg = material?.legs[0];
		if (!leg) throw new Error("Missing delivery fixture");
		const deps = engineDeps(
			[
				{ key: `${leg.resolvedPath}init.mp4`, size: 100 },
				{ key: `${leg.resolvedPath}seg_1.m4s`, size: 1_000 },
			],
			{
				perTitlePopulations: {
					...twoResults,
					results: twoResults.results.slice(0, 1),
					qc: twoResults.qc.slice(0, 1),
					deliveryMuxings: [
						{
							...material,
							legs: [leg, { ...leg, outputId: "provider-archive" }],
						},
					],
				},
				providerOutputIds: {
					origin: "provider-origin",
					archive: "provider-archive",
				},
				unboundDeliveryMirrorOutputKeys: new Set(["archive"]),
			},
		);
		const list = deps.listAll;
		deps.listAll = (output, prefix) => {
			if (output === "archive") throw new Error("Mirror has no storage reader");
			return list(output, prefix);
		};
		const report = await verifyArtefacts(
			expected([muxing("fixed-a")], {
				outputKeys: ["origin", "archive"],
				deliveryMirrorOutputKeys: ["archive"],
			}),
			deps,
		);
		expect(deps.calls).toEqual([`origin:${leg.resolvedPath}`]);
		expect(report.failed).toBe(0);
		expect(report.checks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "pertitle:delivery:fixed-a:stream-a:mux-a:clear:provider-origin",
					verdict: "PASS",
				}),
				expect.objectContaining({
					id: "pertitle:delivery:fixed-a:stream-a:mux-a:clear:provider-archive",
					verdict: "SKIP",
				}),
				expect.objectContaining({
					id: "pertitle:delivery:closure",
					verdict: "SKIP",
				}),
			]),
		);
	});

	it.each([
		false,
		true,
	])("matches the exact captured Per-Title MP4 file (present: %s)", async (present) => {
		const [material] = twoResults.deliveryMuxings;
		const first = material?.legs[0];
		if (!first) throw new Error("Missing delivery fixture");
		const leg = { ...first, muxingType: "MP4" as const, filename: "clip.mp4" };
		const deliveredFile = `${leg.resolvedPath}clip.mp4`;
		const probePaths: string[] = [];
		const deps = engineDeps(
			[
				{ key: `${leg.resolvedPath}old-clip.mp4`, size: 1000 },
				{ key: `${leg.resolvedPath}copy/clip.mp4`, size: 1000 },
				...(present ? [{ key: deliveredFile, size: 1000 }] : []),
			],
			{
				perTitlePopulations: {
					...twoResults,
					results: twoResults.results.slice(0, 1),
					qc: twoResults.qc.slice(0, 1),
					deliveryMuxings: [
						{
							...material,
							muxingType: "MP4",
							filename: "clip.mp4",
							legs: [leg],
						},
					],
				},
				providerOutputIds: { origin: "provider-origin" },
				probe: async (path) => {
					probePaths.push(path);
					return { height: 360, videoCodec: "h264" };
				},
			},
		);
		const report = await verifyArtefacts(
			expected([
				{
					...muxing("fixed-a"),
					container: "MP4_PROGRESSIVE",
					initSegment: undefined,
					segmentNaming: undefined,
					filename: "clip.mp4",
				},
			]),
			deps,
		);
		expect(report.checks).toContainEqual(
			expect.objectContaining({
				id: "muxing:pertitle-delivery:fixed-a:stream-a:mux-a:clear:provider-origin:file",
				verdict: present ? "PASS" : "FAIL",
			}),
		);
		expect(probePaths).toEqual(present ? [deliveredFile] : []);
	});

	it("turns an incomplete snapshot into UNVERIFIED and emits no per-title artefact PASS", async () => {
		const deps = engineDeps([], {
			perTitlePopulations: { status: "incomplete", reason: "legacy snapshot" },
			providerOutputIds: { origin: "provider-origin" },
		});
		const report = await verifyArtefacts(expected([muxing("fixed-a")]), deps);

		expect(deps.calls).toEqual([]);
		expect(report.checks).toContainEqual({
			id: "pertitle:population",
			area: "muxing",
			verdict: "SKIP",
			detail: "UNVERIFIED per-title RESULT population: legacy snapshot",
		});
		expect(
			report.checks.some(
				(check) =>
					check.id.startsWith("pertitle:delivery:") && check.verdict === "PASS",
			),
		).toBe(false);
	});

	it("keeps output-leg closure UNVERIFIED when provider output UUIDs are absent", async () => {
		const deps = engineDeps([], {
			perTitlePopulations: twoResults,
			providerOutputIds: {},
		});
		const report = await verifyArtefacts(
			expected([muxing("fixed-a"), muxing("fixed-b")]),
			deps,
		);

		expect(deps.calls).toEqual([]);
		expect(
			report.checks.find((check) => check.id === "pertitle:delivery:closure"),
		).toMatchObject({
			verdict: "SKIP",
			detail: expect.stringMatching(/^UNVERIFIED output-leg closure/),
		});
		expect(
			report.checks.some(
				(check) =>
					check.id.startsWith("pertitle:delivery:fixed-") &&
					check.verdict === "PASS",
			),
		).toBe(false);
	});

	it.each([
		true,
		false,
	])("checks one QC mirror per RESULT with a delivery-mirror candidate (QC only = %s)", async (only) => {
		const populations: PerTitleActualPopulations = {
			...twoResults,
			status: "complete",
			deliveryMuxings: [],
			qc: [
				{
					streamId: "stream-a",
					templateRendition: "fixed-a",
					variant: "360p_400000_a",
					mirrors: [
						{
							streamId: "stream-a",
							templateRendition: "fixed-a",
							muxingId: "qc-a",
							muxingType: "MP4",
							filename: "fixed-a.mp4",
							outputId: "provider-origin",
							resolvedPath: "video/shared/360p_400000_a/qc/",
						},
						{
							streamId: "stream-a",
							templateRendition: "fixed-a",
							muxingId: "qc-a",
							muxingType: "MP4",
							filename: "fixed-a.mp4",
							outputId: "provider-mirror",
							resolvedPath: "video/shared/360p_400000_a/qc/",
						},
					],
				},
			],
			results: [{ streamId: "stream-a", templateRendition: "fixed-a" }],
		};
		const deps = engineDeps(
			[{ key: "video/shared/360p_400000_a/qc/fixed-a.mp4", size: 200 }],
			{
				perTitlePopulations: populations,
				providerOutputIds: {
					origin: "provider-origin",
					mirror: "provider-mirror",
				},
			},
		);
		const report = await verifyArtefacts(
			expected(only ? [] : [muxing("fixed-a")], {
				outputKeys: ["origin", "mirror"],
				deliveryMirrorOutputKeys: ["mirror"],
				qc: {
					...(only
						? {
								only: true as const,
								perTitleRenditionKeys: ["fixed-a"],
								requiredPerTitleRenditionKeys: ["fixed-a"],
							}
						: {}),
					vmaf: true,
					psnr: false,
					mirrorRenditionKeys: ["fixed-a"],
					mirrorDirSuffix: "qc/",
					mirrors: [
						{
							renditionKey: "fixed-a",
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: "fixed-a.mp4",
						},
					],
				},
			}),
			deps,
		);

		expect(deps.calls).toEqual(["origin:video/shared/360p_400000_a/qc/"]);
		if (only) {
			expect(report.failed).toBe(0);
			expect(report.counts).toMatchObject({ WARN: 0, SKIP: 0 });
			expect(
				report.checks.some((row) => row.id.startsWith("pertitle:delivery:")),
			).toBe(false);
		} else {
			expect(report.failed).toBeGreaterThan(0);
			expect(report.checks).toContainEqual(
				expect.objectContaining({
					id: "pertitle:delivery:closure",
					verdict: "FAIL",
				}),
			);
		}
		expect(
			report.checks.find((check) => check.id === "qc:pertitle:closure"),
		).toMatchObject({ verdict: "PASS" });
		expect(
			report.checks.filter(
				(check) =>
					check.id === "qc:pertitle:unit:fixed-a:stream-a:360p_400000_a",
			),
		).toHaveLength(1);
	});

	it("does not close a QC unit when storage cannot prove a nonzero byte size", async () => {
		const populations: PerTitleActualPopulations = {
			status: "complete",
			results: [{ streamId: "stream-a", templateRendition: "fixed-a" }],
			qc: [
				{
					streamId: "stream-a",
					templateRendition: "fixed-a",
					variant: "360p_400000_a",
					mirrors: [
						{
							streamId: "stream-a",
							templateRendition: "fixed-a",
							muxingId: "qc-a",
							muxingType: "MP4",
							filename: "fixed-a.mp4",
							outputId: "provider-origin",
							resolvedPath: "video/shared/360p_400000_a/qc/",
						},
					],
				},
			],
			deliveryMuxings: [],
		};
		const deps = engineDeps(
			[{ key: "video/shared/360p_400000_a/qc/fixed-a.mp4" }],
			{
				perTitlePopulations: populations,
				providerOutputIds: { origin: "provider-origin" },
			},
		);
		const report = await verifyArtefacts(
			expected([muxing("fixed-a")], {
				qc: {
					vmaf: true,
					psnr: false,
					mirrorRenditionKeys: ["fixed-a"],
					mirrorDirSuffix: "qc/",
					mirrors: [
						{
							renditionKey: "fixed-a",
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: "fixed-a.mp4",
						},
					],
				},
			}),
			deps,
		);

		expect(
			report.checks.find((check) => check.id.endsWith(":bytes")),
		).toMatchObject({ verdict: "SKIP" });
		expect(
			report.checks.find((check) => check.id === "qc:pertitle:closure"),
		).toMatchObject({ verdict: "FAIL" });
	});

	it("does not close the QC population on an attributed subset while a flexible RESULT is unattributed", async () => {
		const flexible = {
			...muxing("flexible"),
			perTitleMode: "TEMPLATE" as const,
		};
		const populations: PerTitleActualPopulations = {
			status: "complete",
			results: [
				{ streamId: "stream-fixed", templateRendition: "fixed" },
				{ streamId: "stream-flexible" },
			],
			qc: [
				{
					streamId: "stream-fixed",
					templateRendition: "fixed",
					variant: "360p_400000_fixed",
					mirrors: [
						{
							streamId: "stream-fixed",
							templateRendition: "fixed",
							muxingId: "qc-fixed",
							muxingType: "MP4",
							filename: "fixed.mp4",
							outputId: "provider-origin",
							resolvedPath: "video/shared/360p_400000_fixed/qc/",
						},
					],
				},
				{
					streamId: "stream-flexible",
					variant: "1080p_4000000_flexible",
					mirrors: [],
				},
			],
			deliveryMuxings: [],
		};
		const deps = engineDeps(
			[
				{
					key: "video/shared/360p_400000_fixed/qc/fixed.mp4",
					size: 200,
				},
			],
			{
				perTitlePopulations: populations,
				providerOutputIds: { origin: "provider-origin" },
			},
		);
		const report = await verifyArtefacts(
			expected([muxing("fixed"), flexible], {
				qc: {
					vmaf: true,
					psnr: false,
					mirrorRenditionKeys: ["fixed", "flexible"],
					mirrorDirSuffix: "qc/",
					mirrors: [
						{
							renditionKey: "fixed",
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: "fixed.mp4",
						},
						{
							renditionKey: "flexible",
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: "flexible.mp4",
						},
					],
				},
			}),
			deps,
		);

		expect(
			report.checks.find((check) => check.id === "qc:pertitle:result-set"),
		).toMatchObject({ verdict: "FAIL" });
		expect(
			report.checks.find((check) => check.id === "qc:pertitle:closure"),
		).toMatchObject({ verdict: "FAIL" });
	});

	it("never reports an empty provider RESULT/QC set as closed", async () => {
		const flexible = {
			...muxing("flexible"),
			perTitleMode: "TEMPLATE" as const,
		};
		const deps = engineDeps([], {
			perTitlePopulations: {
				status: "complete",
				results: [],
				qc: [],
				deliveryMuxings: [],
			},
			providerOutputIds: { origin: "provider-origin" },
		});
		const report = await verifyArtefacts(
			expected([flexible], {
				qc: {
					vmaf: true,
					psnr: false,
					mirrorRenditionKeys: ["flexible"],
					mirrorDirSuffix: "qc/",
					mirrors: [
						{
							renditionKey: "flexible",
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: "flexible.mp4",
						},
					],
				},
			}),
			deps,
		);

		expect(
			report.checks.find((check) => check.id === "qc:pertitle:result-set"),
		).toMatchObject({ verdict: "FAIL" });
		expect(
			report.checks.find((check) => check.id === "qc:pertitle:closure"),
		).toMatchObject({ verdict: "FAIL" });
	});

	it.each([
		{
			codec: "H264",
			keys: ["v180", "v360-300", "v360-600", "v540", "v720", "v1080"],
		},
		{
			codec: "H265",
			keys: ["v180", "v480-210", "v480-420", "v540", "v720", "v1080"],
		},
	])("closes all six paid $codec RESULT/QC identities, including both flexible templates", async ({
		keys,
	}) => {
		const variants = Object.fromEntries(
			keys.map((key, index) => [
				key,
				`${180 + index * 180}p_${400_000 + index * 400_000}_${key}`,
			]),
		);
		const populations: PerTitleActualPopulations = {
			status: "complete",
			results: keys.map((key) => ({
				streamId: `stream-${key}`,
				templateRendition: key,
			})),
			qc: keys.map((key) => ({
				streamId: `stream-${key}`,
				templateRendition: key,
				variant: variants[key] as string,
				mirrors: [
					{
						streamId: `stream-${key}`,
						templateRendition: key,
						muxingId: `qc-${key}`,
						muxingType: "MP4",
						filename: `${key}.mp4`,
						outputId: "provider-origin",
						resolvedPath: `video/shared/${variants[key]}/qc/`,
					},
				],
			})),
			deliveryMuxings: [],
		};
		const deps = engineDeps(
			keys.map((key) => ({
				key: `video/shared/${variants[key]}/qc/${key}.mp4`,
				size: 200,
			})),
			{
				perTitlePopulations: populations,
				providerOutputIds: { origin: "provider-origin" },
			},
		);
		const report = await verifyArtefacts(
			expected(
				keys.map((key) => ({
					...muxing(key),
					perTitleMode:
						key === "v180" || key === "v1080"
							? ("TEMPLATE" as const)
							: ("FIXED" as const),
				})),
				{
					qc: {
						vmaf: true,
						psnr: false,
						mirrorRenditionKeys: keys,
						mirrorDirSuffix: "qc/",
						mirrors: keys.map((key) => ({
							renditionKey: key,
							outputKey: "origin",
							dir: pathPattern("video/shared/{height}p_{bitrate}_{uuid}/qc/"),
							filename: `${key}.mp4`,
						})),
					},
				},
			),
			deps,
		);

		expect(
			report.checks.find((check) => check.id === "qc:pertitle:result-set"),
		).toMatchObject({ verdict: "PASS" });
		expect(
			report.checks.find((check) => check.id === "qc:pertitle:closure"),
		).toMatchObject({ verdict: "PASS" });
		expect(
			report.checks.filter(
				(check) =>
					check.id.startsWith("qc:pertitle:unit:") &&
					!check.id.includes(":present") &&
					!check.id.includes(":bytes") &&
					!check.id.includes(":video") &&
					!check.id.includes(":duplicate"),
			),
		).toHaveLength(6);
	});
});
