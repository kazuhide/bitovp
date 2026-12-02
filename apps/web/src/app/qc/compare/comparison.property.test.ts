import { HDR_VMAF_MODELS, type HdrMeasurement } from "@bitovp/core";
import fc from "fast-check";
import { expect, it } from "vitest";
import { hdrMeasurementFixture } from "@/test/hdr-measurement";
import {
	type HdrMeasurementContext,
	hdrMeasurementContext,
	mixesHdrMeasurementContexts,
} from "../vmaf-shared";
import { mergeComparisonFrames } from "./compare-frame-chart";

const hdrSettings = fc.oneof(
	fc.tuple(
		fc.constantFrom(HDR_VMAF_MODELS[0], HDR_VMAF_MODELS[1]),
		fc.constantFrom("24000/1001", "24/1", "25/1", "30000/1001", "30/1"),
	),
	fc.tuple(
		fc.constantFrom(HDR_VMAF_MODELS[2], HDR_VMAF_MODELS[3]),
		fc.constantFrom("50/1", "60000/1001", "60/1"),
	),
);

function hdrEvidence(hlg: boolean): fc.Arbitrary<HdrMeasurement> {
	return fc
		.tuple(hdrSettings, fc.integer({ min: 1, max: 500_000 }), fc.boolean())
		.map(([[model, frameRate], frameCount, hlgOnReference]) => {
			const fixture = hdrMeasurementFixture(hlg);
			return {
				...fixture,
				model: model.id,
				modelSha256: model.sha256,
				frameCount,
				reference: {
					...fixture.reference,
					frameRate,
					transfer: hlg && hlgOnReference ? "arib-std-b67" : "smpte2084",
				},
				distorted: {
					...fixture.distorted,
					frameRate,
					transfer: hlg && !hlgOnReference ? "arib-std-b67" : "smpte2084",
				},
			};
		});
}

type Report = {
	model: string;
	results: [{ hdrMeasurement?: unknown }];
};
const sdrModel = "vmaf_v0.6.1";

function verifiedReport(hdrMeasurement: HdrMeasurement): Report {
	return {
		model: hdrMeasurement.model,
		results: [{ hdrMeasurement }],
	};
}

const representativeReports: Record<HdrMeasurementContext, Report> = {
	SDR: { model: sdrModel, results: [{}] },
	HDR_PQ: verifiedReport(hdrMeasurementFixture()),
	HDR_HLG_PQ_1000: verifiedReport(hdrMeasurementFixture(true)),
	HDR_UNVERIFIED: { model: HDR_VMAF_MODELS[0].id, results: [{}] },
};

const contexts: {
	context: HdrMeasurementContext;
	report: fc.Arbitrary<Report>;
}[] = [
	{
		context: "SDR",
		report: fc
			.constantFrom(sdrModel, "vmaf_v0.6.1neg", "vmaf_v1.0.16_3d0h_2160")
			.map((model) => ({ model, results: [{}] })),
	},
	{
		context: "HDR_PQ",
		report: hdrEvidence(false).map(verifiedReport),
	},
	{
		context: "HDR_HLG_PQ_1000",
		report: hdrEvidence(true).map(verifiedReport),
	},
	{
		context: "HDR_UNVERIFIED",
		report: hdrSettings.map(([model]) => ({
			model: model.id,
			results: [{}],
		})),
	},
];

it.each(
	contexts,
)("preserves $context measurement grouping under report permutations", ({
	context,
	report,
}) => {
	const differentReports = Object.entries(representativeReports)
		.filter(([candidate]) => candidate !== context)
		.map(([, differentReport]) => differentReport);
	fc.assert(
		fc.property(
			report,
			report,
			fc.constantFrom(sdrModel, ...HDR_VMAF_MODELS.map(({ id }) => id)),
			(left, right, emptyModel) => {
				for (const item of [left, right]) {
					expect(hdrMeasurementContext(item, item.results[0])).toBe(context);
				}
				const empty = { model: emptyModel, results: [] };
				expect(mixesHdrMeasurementContexts([left, empty, right])).toBe(false);
				expect(mixesHdrMeasurementContexts([right, empty, left])).toBe(false);
				for (const different of differentReports) {
					expect(
						mixesHdrMeasurementContexts([left, different, right, empty]),
					).toBe(true);
					expect(
						mixesHdrMeasurementContexts([different, right, empty, left]),
					).toBe(true);
				}
			},
		),
		{ seed: 410206, numRuns: 48 },
	);
});

const invalidEvidence: Record<string, (evidence: HdrMeasurement) => unknown> = {
	"unknown protocol version": (evidence) => ({ ...evidence, version: 2 }),
	"unrecognized model digest": (evidence) => ({
		...evidence,
		modelSha256: "0".repeat(64),
	}),
	"contradictory frame clock": (evidence) => ({
		...evidence,
		distorted: { ...evidence.distorted, frameRate: "48/1" },
	}),
	"unexpected Dolby Vision metadata application": (evidence) => ({
		...evidence,
		dolbyRpuApplied: true,
	}),
	"missing display conversion": (evidence) => ({
		...evidence,
		hlgReferenceDisplay: undefined,
	}),
};

it.each(
	Object.entries(invalidEvidence),
)("does not treat an HLG report with %s as verified HDR", (_name, corrupt) => {
	fc.assert(
		fc.property(hdrEvidence(true), (measurement) => {
			const result = { hdrMeasurement: corrupt(measurement) };
			const verified = verifiedReport(measurement);
			const unverified = { model: measurement.model, results: [result] };
			expect(hdrMeasurementContext(unverified, result)).toBe("HDR_UNVERIFIED");
			expect(mixesHdrMeasurementContexts([unverified, verified])).toBe(true);
			expect(mixesHdrMeasurementContexts([verified, unverified])).toBe(true);
		}),
		{ seed: 410207, numRuns: 40 },
	);
});

it("preserves sparse sampled frames, measured zeros and report-qualified keys", () => {
	const score = fc.option(
		fc.integer({ min: -100, max: 1100 }).map((n) => n / 10),
		{
			nil: null,
		},
	);
	const keys = ["report-a:same-result", "report-b:same-result", "report-c:r3"];
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: 100_000 }),
			fc.integer({ min: 2, max: 20 }),
			fc.array(fc.tuple(score, score, score), { maxLength: 20 }),
			(firstFrame, step, tail) => {
				const scores: (number | null)[][] = [
					[0, null, null],
					[65, 0, 105.5],
					[null, null, null],
					...tail,
				];
				const rows = scores.map((values, index) => ({
					frameNum: firstFrame + step * index,
					values,
				}));
				const series = keys.map((key, index) => ({
					key,
					result: {
						frames: rows.flatMap(({ frameNum, values }) => {
							const vmaf = values[index];
							return vmaf == null ? [] : [{ frameNum, vmaf }];
						}),
					},
				}));
				const expected = rows
					.filter(({ values }) => values.some((v) => v !== null))
					.map(({ frameNum, values }) => {
						const point: Record<string, number> = { frameNum };
						for (const [index, key] of keys.entries()) {
							const value = values[index];
							if (value != null) point[key] = value;
						}
						return point;
					});
				expect(mergeComparisonFrames(series)).toStrictEqual(expected);
				const reversed = series.toReversed().map(({ key, result }) => ({
					key,
					result: { frames: result.frames.toReversed() },
				}));
				expect(mergeComparisonFrames(reversed)).toStrictEqual(expected);
			},
		),
		{ seed: 410208, numRuns: 96 },
	);
});
