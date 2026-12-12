import { z } from "zod";
import type { SceneAnalysisDocument } from "./analysis";

type Shot = SceneAnalysisDocument["scenes"][number]["shots"][number];

export function aisaAdvisoryState(shot: Shot) {
	switch (shot.shotAdvisories?.status) {
		case "ANALYZED":
			if (shot.shotAdvisories.advisories.length) return "REPORTED";
			return shot.shotAdvisories.advisoriesObserved
				? "NO_FINDINGS"
				: "UNAVAILABLE";
		case "BLOCKED":
			return "BLOCKED";
		default:
			return "UNAVAILABLE";
	}
}

export function collectAisaReview(document: SceneAnalysisDocument) {
	const shotCoverage = {
		REPORTED: 0,
		NO_FINDINGS: 0,
		BLOCKED: 0,
		UNAVAILABLE: 0,
	};
	const shotReviews = document.scenes
		.flatMap((scene) =>
			scene.shots.flatMap((shot, index) => {
				const state = aisaAdvisoryState(shot);
				shotCoverage[state]++;
				return state === "REPORTED" || state === "BLOCKED"
					? [
							{
								sceneId: scene.id,
								shotIndex: index,
								start: shot.startInSeconds,
								end: shot.endInSeconds,
								state,
								advisories: shot.shotAdvisories?.advisories ?? [],
							} as const,
						]
					: [];
			}),
		)
		.sort((a, b) => a.start - b.start);
	const topicReviews = document.scenes
		.flatMap((scene) =>
			scene.sensitiveTopics.length
				? [
						{
							sceneId: scene.id,
							start: scene.startInSeconds,
							topics: scene.sensitiveTopics,
						},
					]
				: [],
		)
		.sort((a, b) => a.start - b.start);
	return { shotCoverage, shotReviews, topicReviews };
}

const referenceText = z.string().trim().min(1).max(2_000);
const aisaReviewReferenceSchema = z.strictObject({
	title: referenceText.optional(),
	description: z.string().trim().min(1).max(16_000).optional(),
	credits: z
		.strictObject({
			persons: z
				.array(
					z.strictObject({
						name: referenceText,
						role: referenceText.optional(),
					}),
				)
				.max(200)
				.optional(),
			songs: z
				.array(
					z.strictObject({
						name: referenceText,
						artist: referenceText.optional(),
					}),
				)
				.max(200)
				.optional(),
			copyright: referenceText.optional(),
		})
		.optional(),
	acceptedRatings: z
		.array(
			z.strictObject({
				region: referenceText,
				system: referenceText,
				allowed: z.array(referenceText).min(1).max(20),
			}),
		)
		.max(40)
		.optional(),
});

export type AisaReviewReference = z.infer<typeof aisaReviewReferenceSchema>;
export const MAX_AISA_REVIEW_REFERENCE_BYTES = 32_768;
export function parseAisaReviewReference(text: string) {
	if (
		new TextEncoder().encode(text).byteLength > MAX_AISA_REVIEW_REFERENCE_BYTES
	)
		throw new RangeError("Review reference exceeds its byte limit");
	return aisaReviewReferenceSchema.parse(JSON.parse(text));
}

const normalize = (value: string) =>
	value.normalize("NFC").trim().replace(/\s+/gu, " ");
type ReviewField = "title" | "description" | "persons" | "songs" | "copyright";

type Credit = { name: string; qualifier?: string };

function compareCredits(
	field: "persons" | "songs",
	expected: Credit[],
	observed: Credit[],
) {
	const byName = (credits: Credit[]) => {
		const groups = new Map<string, string[]>();
		for (const credit of credits) {
			const name = normalize(credit.name);
			if (!name) continue;
			const qualifiers = groups.get(name) ?? [];
			qualifiers.push(normalize(credit.qualifier ?? ""));
			groups.set(name, qualifiers);
		}
		return groups;
	};
	const expectedGroups = byName(expected);
	const observedGroups = byName(observed);
	const render = (groups: Map<string, string[]>) =>
		[...groups]
			.flatMap(([name, qualifiers]) =>
				qualifiers.map((qualifier) =>
					qualifier ? `${name} · ${qualifier}` : name,
				),
			)
			.sort()
			.join("\n");

	let status: "MATCH" | "DIFFERENT" | "UNAVAILABLE" =
		observedGroups.size === 0
			? "UNAVAILABLE"
			: observedGroups.size === expectedGroups.size
				? "MATCH"
				: "DIFFERENT";
	if (status === "MATCH") {
		for (const [name, qualifiers] of expectedGroups) {
			const actual = observedGroups.get(name);
			if (!actual || actual.length !== qualifiers.length) {
				status = "DIFFERENT";
				break;
			}
			const unmatched = [...actual];
			const required = qualifiers.filter(Boolean);
			let unreported = 0;
			for (const qualifier of required) {
				const match = unmatched.indexOf(qualifier);
				if (match < 0) unreported++;
				else unmatched.splice(match, 1);
			}
			if (unreported > unmatched.filter((qualifier) => !qualifier).length) {
				status = "DIFFERENT";
				break;
			}
			if (unreported) status = "UNAVAILABLE";
		}
	}
	return {
		field,
		status,
		expected: render(expectedGroups),
		observed: render(observedGroups),
	};
}

/** Compare only supplied catalog fields. Missing AISA evidence stays unknown. */
export function compareAisaCatalogMetadata(
	document: SceneAnalysisDocument,
	reference: AisaReviewReference,
) {
	const compare = (field: ReviewField, expected: string, actual: string) => {
		const observed = actual.trim();
		const status = !observed
			? "UNAVAILABLE"
			: normalize(expected) === normalize(observed)
				? "MATCH"
				: "DIFFERENT";
		return { field, status, observed, expected } as const;
	};
	const fields = (["title", "description"] as const).flatMap((field) => {
		const expected = reference[field]?.trim();
		return expected ? [compare(field, expected, document[field])] : [];
	});
	if (reference.credits?.copyright) {
		fields.push(
			compare(
				"copyright",
				reference.credits.copyright,
				document.credits?.copyright ?? "",
			),
		);
	}
	if (reference.credits?.persons) {
		fields.push(
			compareCredits(
				"persons",
				reference.credits.persons.map(({ name, role }) => ({
					name,
					qualifier: role,
				})),
				(document.credits?.persons ?? []).map(({ name, role }) => ({
					name,
					qualifier: role,
				})),
			),
		);
	}
	if (reference.credits?.songs) {
		fields.push(
			compareCredits(
				"songs",
				reference.credits.songs.map(({ name, artist }) => ({
					name,
					qualifier: artist,
				})),
				(document.credits?.songs ?? []).map(({ name, artist }) => ({
					name,
					qualifier: artist,
				})),
			),
		);
	}
	return fields;
}

/** Match each declared regional system exactly. Treat conflicting results as ambiguous. */
export function compareAisaRatingPolicy(
	document: SceneAnalysisDocument,
	policy: NonNullable<AisaReviewReference["acceptedRatings"]>,
) {
	return policy.map(({ region, system, allowed }) => {
		const observed = [
			...new Set(
				(document.ratings ?? [])
					.filter(
						(entry) =>
							normalize(entry.region) === normalize(region) &&
							normalize(entry.system) === normalize(system),
					)
					.map(({ rating }) => normalize(rating))
					.filter(Boolean),
			),
		];
		const first = observed[0];
		const status =
			first === undefined
				? "UNAVAILABLE"
				: observed.length > 1
					? "AMBIGUOUS"
					: allowed.map(normalize).includes(first)
						? "MATCH"
						: "DIFFERENT";
		return { region, system, allowed, observed, status } as const;
	});
}
