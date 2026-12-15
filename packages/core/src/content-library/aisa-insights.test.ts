import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { suggestShotFraming } from "../content-editing/framing";
import {
	type AisaFrameCandidate,
	projectAisaSampleCrop,
	suggestAisaFrameCrop,
	suggestAisaFrames,
} from "./aisa-framing";
import { collectAisaMarkers, formatAisaMarkers } from "./aisa-markers";
import { aisaRectContains } from "./aisa-observation";
import {
	collectAisaReview,
	compareAisaCatalogMetadata,
	compareAisaRatingPolicy,
	parseAisaReviewReference,
} from "./aisa-review";
import { normalizeSceneAnalysis } from "./analysis";

const scene = (id: number, startInSeconds: number, endInSeconds: number) => ({
	id: `69e45000-6dc4-4aa4-b2aa-5c3a19d0700${id}`,
	startInSeconds,
	endInSeconds,
});
const observation = (appearanceTimeInSeconds: number, box2d: number[]) => ({
	classification: "Person",
	description: "An example subject",
	centerX: 50,
	centerY: 50,
	appearanceTimeInSeconds,
	box2d,
});

function analysis() {
	return normalizeSceneAnalysis({
		metadata: { version: "1.211.0" },
		duration: 10,
		title: "Example programme",
		scenes: [
			{
				...scene(1, 0, 2),
				type: "OPENING_CREDITS",
				title: "Opening <title>\n& captions",
			},
			{
				...scene(2, 2, 8),
				type: "MAIN_CONTENT",
				title: "Example scene",
				adOpportunityInformation: { score: 0.7, reason: "<Editorial>" },
				shots: [
					{
						startInSeconds: 1,
						endInSeconds: 4,
						mainSubjects: [
							observation(0, [0, 0, 1000, 1000]),
							observation(1, [200, 450, 800, 550]),
							observation(2, [0, 0, 1000, 1000]),
						],
						shotAdvisories: { status: "ANALYZED", advisories: [] },
					},
					{
						startInSeconds: 4,
						endInSeconds: 6,
						mainSubjects: [observation(0, [300, 450, 700, 550])],
						shotAdvisories: {
							status: "BLOCKED",
							advisories: [{ category: "TOBACCO", confidence: "UNKNOWN" }],
						},
					},
					{ startInSeconds: 6, endInSeconds: 8 },
				],
			},
			{
				...scene(3, 8, 10),
				type: "END_CREDITS",
				adOpportunityInformation: { score: 0.9 },
			},
		],
	});
}

describe("AISA editorial projections", () => {
	it("uses the scene end for ad candidates and exports valid chapter and marker boundaries", () => {
		const markers = collectAisaMarkers(analysis());
		expect(
			markers.edits.map(({ kind, start, end }) => [kind, start, end]),
		).toEqual([
			["SKIP_INTRO", 0, 2],
			["SKIP_OUTRO", 8, 10],
		]);
		expect(markers.adBreaks).toMatchObject([{ at: 8, score: 0.7 }]);
		expect(JSON.parse(formatAisaMarkers(markers, "json"))).toEqual(markers);
		const xml = formatAisaMarkers(markers, "xml");
		expect(xml).toContain("Opening &lt;title&gt;");
		expect(xml).toContain("&lt;Editorial&gt;");
		const chapters = formatAisaMarkers(markers, "vtt");
		expect(chapters).toContain(
			"00:00:00.000 --> 00:00:02.000\nOpening &lt;title&gt; &amp; captions",
		);
		expect(chapters.match(/ --> /g)).toHaveLength(3);
	});

	it("bases framing on one in-scene sample and keeps observed boxes inside all proposed crops", () => {
		const [candidate] = suggestAisaFrames(analysis());
		expect(candidate).toMatchObject({
			time: 2,
			boxCount: 1,
			box: [200, 450, 800, 550],
		});
		if (!candidate) throw new Error("Missing test candidate");
		expect(
			suggestAisaFrameCrop(
				candidate,
				{ width: 1920, height: 1080 },
				"9:16",
				false,
			).crop,
		).toBeNull();
		for (const aspect of ["16:9", "9:16", "1:1"] as const) {
			const { crop, openRegion, subjects } = suggestAisaFrameCrop(
				candidate,
				{ width: 1920, height: 1080 },
				aspect,
				true,
			);
			expect(crop && aisaRectContains(crop, subjects)).toBe(true);
			expect(openRegion && crop && aisaRectContains(crop, openRegion)).toBe(
				true,
			);
		}
		expect(
			suggestAisaFrameCrop(
				{ ...candidate, box: [0, 0, 1000, 1000] },
				{ width: 1920, height: 1080 },
				"9:16",
				true,
			).crop,
		).toBeNull();
	});

	it("projects each sample within its bounds without authorizing an edit", () => {
		const [candidate] = suggestAisaFrames(analysis());
		if (!candidate) throw new Error("Missing test candidate");
		const edge = fc.integer({ min: 0, max: 999 });
		const dimension = fc.integer({ min: 1, max: 8192 });
		const aspect = fc.constantFrom(
			["16:9", 16, 9] as const,
			["9:16", 9, 16] as const,
			["1:1", 1, 1] as const,
		);
		fc.assert(
			fc.property(
				dimension,
				dimension,
				edge,
				edge,
				edge,
				edge,
				aspect,
				(width, height, a, b, c, d, [ratio, targetWidth, targetHeight]) => {
					const box: AisaFrameCandidate["box"] = [
						Math.min(a, b),
						Math.min(c, d),
						Math.max(a, b) + 1,
						Math.max(c, d) + 1,
					];
					const sample = { ...candidate, box };
					const { subjects, crop, openRegion } = projectAisaSampleCrop(
						sample,
						{ width, height },
						ratio,
					);
					const shot = {
						sourceWidth: width,
						sourceHeight: height,
						targetWidth,
						targetHeight,
						mainSubjects: [{ box2d: box }],
					};
					const verified = suggestShotFraming({
						...shot,
						coordinateSpaceVerified: true,
					});
					expect(crop).toEqual(verified.mode === "CROP" ? verified.rect : null);
					if (crop) {
						expect(aisaRectContains(crop, subjects)).toBe(true);
						if (openRegion)
							expect(aisaRectContains(crop, openRegion)).toBe(true);
					} else expect(openRegion).toBeNull();
					expect(
						suggestAisaFrameCrop(sample, { width, height }, ratio, false),
					).toEqual({ subjects, crop: null, openRegion: null });
					expect(
						suggestShotFraming({ ...shot, coordinateSpaceVerified: false }),
					).toMatchObject({
						mode: "FIT",
						reasonCode: "DISPLAY_GEOMETRY_UNVERIFIED",
					});
				},
			),
			{ numRuns: 300 },
		);
	});

	it("rejects invalid sample boxes and dimensions and omits oversized crop diagrams", () => {
		const [candidate] = suggestAisaFrames(analysis());
		if (!candidate) throw new Error("Missing test candidate");
		const size = { width: 1920, height: 1080 };
		expect(() =>
			projectAisaSampleCrop(
				{ ...candidate, box: [100, 450, 100, 550] },
				size,
				"9:16",
			),
		).toThrow(RangeError);
		expect(() =>
			projectAisaSampleCrop(candidate, { ...size, height: 0 }, "9:16"),
		).toThrow(RangeError);
		expect(
			projectAisaSampleCrop(
				{ ...candidate, box: [0, 0, 1000, 1000] },
				size,
				"9:16",
			),
		).toMatchObject({ crop: null, openRegion: null });
	});

	it("keeps withheld advisories and missing catalog evidence distinct", () => {
		const result = collectAisaReview(analysis());
		expect(result.shotCoverage).toEqual({
			NO_FINDINGS: 1,
			BLOCKED: 1,
			UNAVAILABLE: 1,
			REPORTED: 0,
		});
		expect(result.shotReviews).toMatchObject([
			{ state: "BLOCKED", start: 4, end: 6 },
		]);
		expect(
			compareAisaCatalogMetadata(analysis(), {
				title: "Example   programme",
				description: "Catalog synopsis",
			}),
		).toMatchObject([
			{ status: "MATCH", field: "title" },
			{ status: "UNAVAILABLE", field: "description" },
		]);
	});
	it("compares a supplied credits reference and rating policy while separating missing evidence", () => {
		const document = {
			...analysis(),
			ratings: [{ region: "XX", system: "Fixture", rating: "R2" }],
			credits: {
				persons: [{ name: "Mira", role: "Guide", department: "" }],
				songs: [],
				copyright: "Example",
			},
		};
		const reference = parseAisaReviewReference(
			JSON.stringify({
				credits: {
					persons: [{ name: "Mira" }],
					songs: [{ name: "Arrival" }],
					copyright: "Different",
				},
				acceptedRatings: [
					{ region: "XX", system: "Fixture", allowed: ["R1"] },
					{ region: "YY", system: "Fixture", allowed: ["R2"] },
				],
			}),
		);
		expect(
			compareAisaCatalogMetadata(document, reference).map(
				({ field, status }) => [field, status],
			),
		).toEqual([
			["copyright", "DIFFERENT"],
			["persons", "MATCH"],
			["songs", "UNAVAILABLE"],
		]);
		expect(
			compareAisaRatingPolicy(document, reference.acceptedRatings ?? []).map(
				({ status }) => status,
			),
		).toEqual(["DIFFERENT", "UNAVAILABLE"]);
		expect(() =>
			parseAisaReviewReference(
				'{"acceptedRatings":[{"region":"XX","system":"Fixture","allowed":[]}]}',
			),
		).toThrow();
	});
	it("compares structured credit occurrences without flattening names", () => {
		const document = {
			...analysis(),
			credits: {
				persons: [
					{ name: "Alex", role: "Host", department: "" },
					{ name: "Mira", role: "", department: "" },
				],
				songs: [],
				copyright: "",
			},
		};
		const compare = (
			persons: NonNullable<
				NonNullable<
					ReturnType<typeof parseAisaReviewReference>["credits"]
				>["persons"]
			>,
		) =>
			compareAisaCatalogMetadata(document, { credits: { persons } })[0]?.status;
		expect(compare([{ name: "Alex Mira" }])).toBe("DIFFERENT");
		expect(compare([{ name: "Mira" }, { name: "Alex", role: "Host" }])).toBe(
			"MATCH",
		);
		expect(compare([{ name: "Mira", role: "Host" }, { name: "Alex" }])).toBe(
			"UNAVAILABLE",
		);
	});
});
