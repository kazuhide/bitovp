import {
	aisaBoxRect,
	aisaSubjectSampleTime,
	aisaSubjectSampleTimeUs,
} from "../content-library/aisa-observation";
import { sceneAnalysisDocumentSchema } from "../content-library/analysis";
import {
	type FramingGeometry,
	type ShotFramingProposal,
	suggestShotFraming,
} from "./framing";
import {
	type LocalStoryCorpus,
	type LocalStoryInput,
	type LocalStorySelection,
	localStoryCorpusSchema,
	localStorySelectionSchema,
} from "./local-story-contracts";
import { LocalStoryError } from "./local-story-input";
import type { NormalizedCropRect } from "./schema";
import { hashEditingEvidence } from "./verify-automatic-binding";

export const LOCAL_STORY_SUBJECT_POLICY_VERSION =
	"local-story-subjects-v1" as const;
export const LOCAL_STORY_TRACKING_POLICY_VERSION =
	"immutable-seed-bounded-recovery-v1" as const;

export type LocalStorySubjectTarget = {
	ref: string;
	sceneId: string;
	shotIndex?: number;
	targetId: string;
	eventIds: string[];
	subjectLabels: string[];
	subjectIndexes: number[];
	analysisDocumentHash: string;
	timeMapHash: string;
	sourceAppearanceUs?: number;
	protectedBoxes: NormalizedCropRect[];
	decision: "CROP" | "FIT";
	reason:
		| "STORY_SUBJECT_MATCHED"
		| "SUBJECT_UNRESOLVED"
		| "SUBJECT_AMBIGUOUS"
		| "SUBJECT_BOX_MISSING"
		| "SUBJECT_CLOCK_AMBIGUOUS"
		| "PROTECTED_REGION_TOO_LARGE";
	proposal?: ShotFramingProposal;
};
const name = (value: string) =>
	value
		.normalize("NFKC")
		.trim()
		.toLocaleLowerCase("en-US")
		.replace(/\s+/gu, " ");

type StoryScene = ReturnType<
	typeof sceneAnalysisDocumentSchema.parse
>["scenes"][number];
type Character = NonNullable<StoryScene["content"]>["characters"][number];

const visualPhrase = (value: string | undefined) =>
	name(value ?? "")
		.replace(/[.!?;:,\u3001\u3002]+$/u, "")
		.trimEnd();

function competingVisualPhrases(
	characters: Character[],
	character: Character | undefined,
) {
	if (!character) return [];
	return characters
		.filter((other) => other !== character)
		.flatMap((other) => [
			other.description,
			other.appearance,
			...Object.values(other.characterAppearance ?? {}),
		])
		.map(visualPhrase)
		.filter(Boolean);
}

function qualifiedAppearancePhrases(
	character: Character | undefined,
	competingPhrases: string[],
) {
	// Age information identifies the new metadata projection, never the
	// subject. All other characters still count as competing visual evidence.
	const appearance = character?.characterAppearance;
	if (appearance?.approximateAge === undefined) return [];
	return [appearance.clothing, appearance.distinguishingFeatures]
		.map(visualPhrase)
		.filter(
			(phrase) =>
				Array.from(phrase).length >= 18 &&
				!competingPhrases.some((other) => other.includes(phrase)),
		);
}

/** Resolve shot-local targets through explicit AISA wording and sampled geometry. */
export function resolveLocalStorySubjects(options: {
	analysis: unknown;
	input: LocalStoryInput;
	ledger: LocalStoryCorpus;
	selection: LocalStorySelection;
	geometry: FramingGeometry;
}): LocalStorySubjectTarget[] {
	const analysis = sceneAnalysisDocumentSchema.parse(options.analysis),
		ledger = localStoryCorpusSchema.parse(options.ledger),
		selection = localStorySelectionSchema.parse(options.selection),
		events = selection.selectedEventIds.map((id) => {
			const event = ledger.events.find((event) => event.id === id);
			if (!event) throw new LocalStoryError("LOCAL_STORY_EVIDENCE_INVALID");
			return event;
		}),
		analysisDocumentHash = hashEditingEvidence(analysis);
	return options.input.shots.flatMap((shot) => {
		const supporting = events.filter((event) => event.refs.includes(shot.ref));
		if (!supporting.length) return [];
		const scene = analysis.scenes.find((scene) => scene.id === shot.sceneId),
			actual =
				shot.shotIndex === undefined ? undefined : scene?.shots[shot.shotIndex],
			labels = [...new Set(supporting.flatMap((event) => event.subjects))],
			indexes: number[] = [];
		let reason: LocalStorySubjectTarget["reason"] = "STORY_SUBJECT_MATCHED";
		if (!actual || !labels.length) reason = "SUBJECT_UNRESOLVED";
		for (const label of labels) {
			const key = name(label);
			const characters = scene?.content?.characters ?? [];
			const named = characters.filter(
				(character) => name(character.name) === key,
			);
			if (named.length > 1) {
				reason = "SUBJECT_AMBIGUOUS";
				break;
			}
			const character = named[0];
			const authoredDescription = character ? name(character.description) : "";
			const descriptionPhrase = visualPhrase(authoredDescription);
			const competingPhrases = competingVisualPhrases(characters, character);
			const uniqueDescription =
				descriptionPhrase &&
				!competingPhrases.some((other) => other.includes(descriptionPhrase))
					? authoredDescription
					: undefined;
			const phrases = qualifiedAppearancePhrases(character, competingPhrases);
			const matches = (actual?.mainSubjects ?? []).flatMap((subject, index) => {
				if (actual && options.input.sceneScope) {
					const sample = aisaSubjectSampleTime(
						actual.startInSeconds,
						actual.endInSeconds,
						subject.appearanceTimeInSeconds,
					);
					if (
						sample === null ||
						sample < options.input.sceneScope.startUs / 1_000_000 ||
						sample >= options.input.sceneScope.endUs / 1_000_000
					)
						return [];
				}
				const description = name(subject.description);
				return name(subject.classification) === key ||
					description === key ||
					description === uniqueDescription ||
					phrases.some((phrase) => description.includes(phrase))
					? [index]
					: [];
			});
			if (matches.length !== 1) {
				reason = matches.length ? "SUBJECT_AMBIGUOUS" : "SUBJECT_UNRESOLVED";
				break;
			}
			const index = matches[0];
			if (index !== undefined && !indexes.includes(index)) indexes.push(index);
		}
		indexes.sort((a, b) => a - b);
		if (indexes.length > 4) reason = "SUBJECT_AMBIGUOUS";
		const selected = indexes.flatMap((index) =>
				actual?.mainSubjects[index] ? [actual.mainSubjects[index]] : [],
			),
			protectedBoxes = selected.flatMap((subject) =>
				subject.box2d ? [aisaBoxRect(subject.box2d)] : [],
			);
		if (
			reason === "STORY_SUBJECT_MATCHED" &&
			protectedBoxes.length !== selected.length
		)
			reason = "SUBJECT_BOX_MISSING";
		const appearances = selected.map(
			(subject) => subject.appearanceTimeInSeconds,
		);
		const candidateUs =
			actual && appearances[0] !== undefined && new Set(appearances).size === 1
				? aisaSubjectSampleTimeUs(
						actual.startInSeconds,
						actual.endInSeconds,
						appearances[0],
					)
				: null;
		const sourceAppearanceUs =
			candidateUs !== null &&
			(!options.input.sceneScope ||
				candidateUs < options.input.sceneScope.endUs)
				? candidateUs
				: null;
		if (reason === "STORY_SUBJECT_MATCHED" && sourceAppearanceUs === null)
			reason = "SUBJECT_CLOCK_AMBIGUOUS";
		let proposal: ShotFramingProposal | undefined;
		if (reason === "STORY_SUBJECT_MATCHED" && protectedBoxes.length) {
			const boxes = selected.flatMap((subject) =>
					subject.box2d ? [subject.box2d] : [],
				),
				left = Math.min(...boxes.map((box) => box[1])),
				top = Math.min(...boxes.map((box) => box[0])),
				right = Math.max(...boxes.map((box) => box[3])),
				bottom = Math.max(...boxes.map((box) => box[2]));
			proposal = suggestShotFraming({
				...options.geometry,
				coordinateSpaceVerified: true,
				mainSubjects: [{ box2d: [top, left, bottom, right] }],
			});
			if (proposal.mode !== "CROP") reason = "PROTECTED_REGION_TOO_LARGE";
		}
		return [
			{
				ref: shot.ref,
				sceneId: shot.sceneId,
				...(shot.shotIndex === undefined ? {} : { shotIndex: shot.shotIndex }),
				targetId: `target-${hashEditingEvidence({ analysisDocumentHash, sceneId: shot.sceneId, shotIndex: shot.shotIndex ?? null, subjectIndexes: indexes })}`,
				eventIds: supporting.map((event) => event.id),
				subjectLabels: labels,
				subjectIndexes: indexes,
				analysisDocumentHash,
				timeMapHash: options.input.timeMapHash,
				...(sourceAppearanceUs === null ? {} : { sourceAppearanceUs }),
				protectedBoxes,
				decision:
					reason === "STORY_SUBJECT_MATCHED"
						? ("CROP" as const)
						: ("FIT" as const),
				reason,
				...(proposal ? { proposal } : {}),
			},
		];
	});
}
