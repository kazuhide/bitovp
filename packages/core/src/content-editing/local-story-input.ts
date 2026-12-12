import {
	aisaSceneShotWindow,
	aisaSubjectSampleTime,
} from "../content-library/aisa-observation";
import { aisaAdvisoryState } from "../content-library/aisa-review";
import { sceneAnalysisDocumentSchema } from "../content-library/analysis";
import {
	LOCAL_STORY_MAX_CHUNK_BYTES,
	LOCAL_STORY_MAX_CHUNKS,
	type LocalStoryBlueprint,
	type LocalStoryChunk,
	type LocalStoryCorpus,
	type LocalStoryEvent,
	type LocalStoryField,
	type LocalStoryInput,
	type LocalStoryLedger,
	type LocalStorySceneFrameBounds,
	type LocalStorySceneScope,
	localStoryBlueprintSchema,
	localStoryCorpusSchema,
	localStoryLedgerSchema,
	localStorySceneScopeSchema,
} from "./local-story-contracts";
import {
	getPreparedShotPartitionEntry,
	type PreparedShotPartition,
	preparedFrameForSourceAppearance,
} from "./prepared-shot-partition";
import { type CfrTimeMap, cfrTimeMapSchema } from "./schema";
import { originalTimeToCfrFrame } from "./time";
import { hashEditingEvidence } from "./verify-automatic-binding";

const bytes = (value: unknown) =>
	new TextEncoder().encode(JSON.stringify(value)).byteLength;
const EXCLUDED = new Set([
	"ADS",
	"LOGO_IDENT",
	"OPENING_CREDITS",
	"END_CREDITS",
	"BREAK_BUMPER",
	"PROMOTION_OTHER_TITLE",
	"PREVIEW_THIS_TITLE",
]);
/** Diagnostic identifiers only; never include evidence or schema issue content. */
export const LOCAL_STORY_FAILURE_RULES = Object.freeze([
	"EVENT_IDS_DUPLICATED",
	"EVENT_REFS_INVALID",
	"EVENT_QUOTE_REFS_MISMATCH",
	"QUOTE_NOT_EXACT_SOURCE_SUBSTRING",
	"LABEL_NUMBERS_UNSUPPORTED",
	"CHUNK_REFS_SHOTS_MISMATCH",
	"BLUEPRINT_EVENT_IDS_DUPLICATED",
	"BLUEPRINT_REFS_OR_DEPENDENCIES_INVALID",
	"BLUEPRINT_ROLE_MISMATCH",
] as const);
export type LocalStoryFailureRule = (typeof LOCAL_STORY_FAILURE_RULES)[number];
export class LocalStoryError extends Error {
	constructor(
		readonly code: string,
		readonly rule?: LocalStoryFailureRule,
	) {
		super(code);
		this.name = "LocalStoryError";
	}
}
function assert(
	valid: unknown,
	code = "LOCAL_STORY_EVIDENCE_INVALID",
	rule?: LocalStoryFailureRule,
): asserts valid {
	if (!valid) throw new LocalStoryError(code, rule);
}

/** Exact decimal arithmetic keeps a genuine sub-frame timestamp conservative. */
function rawClockUnits(
	seconds: number,
	originUs: number,
	unitsPerSecond: bigint,
	rounding: "FLOOR" | "CEIL",
) {
	const [mantissa = "0", power = "0"] = seconds
		.toString()
		.toLowerCase()
		.split("e");
	const [whole = "0", fraction = ""] = mantissa.split(".");
	let numerator = BigInt(whole + fraction),
		denominator = 10n ** BigInt(fraction.length);
	const exponent = Number(power);
	if (exponent > 0) numerator *= 10n ** BigInt(exponent);
	else if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
	const n =
			(numerator * 1_000_000n - BigInt(originUs) * denominator) *
			unitsPerSecond,
		d = denominator * 1_000_000n,
		q = n / d,
		r = n % d;
	return Number(
		!r
			? q
			: rounding === "FLOOR"
				? q - (n < 0n ? 1n : 0n)
				: q + (n > 0n ? 1n : 0n),
	);
}
function rawFrame(
	seconds: number,
	originUs: number,
	rounding: "FLOOR" | "CEIL",
) {
	return rawClockUnits(seconds, originUs, 30n, rounding);
}
type Analysis = ReturnType<typeof sceneAnalysisDocumentSchema.parse>;

function findScopedScene(analysis: Analysis, sceneId: string) {
	const matches = analysis.scenes.filter(
		(scene) => scene.id.toLowerCase() === sceneId.toLowerCase(),
	);
	const scene = matches[0];
	assert(
		matches.length === 1 && scene && !EXCLUDED.has(scene.type.toUpperCase()),
		"LOCAL_STORY_SCENE_SCOPE_INVALID",
	);
	return scene;
}

function sceneAudioBounds(
	scene: Analysis["scenes"][number],
	map: CfrTimeMap,
): LocalStorySceneScope {
	const result = localStorySceneScopeSchema.safeParse({
		sceneId: scene.id.toLowerCase(),
		startUs: rawClockUnits(scene.startInSeconds, 0, 1_000_000n, "CEIL"),
		endUs: rawClockUnits(scene.endInSeconds, 0, 1_000_000n, "FLOOR"),
	});
	assert(
		result.success &&
			result.data.startUs >= map.sourceStartUs &&
			result.data.endUs <= map.sourceEndUs,
		"LOCAL_STORY_SCENE_SCOPE_INVALID",
	);
	return result.data;
}

export function resolveLocalStorySceneFrameBounds(
	scope: LocalStorySceneScope,
	map: CfrTimeMap,
	prepared?: PreparedShotPartition,
): LocalStorySceneFrameBounds {
	let fromFrame = Number(
		originalTimeToCfrFrame(scope.startUs, map.sourceStartUs, "CEIL"),
	);
	let toFrame = Number(
		originalTimeToCfrFrame(scope.endUs, map.sourceStartUs, "FLOOR"),
	);
	if (prepared) {
		const scene = findScopedScene(prepared.analysis, scope.sceneId);
		const audio = sceneAudioBounds(scene, map);
		assert(
			prepared.timeMapHash === hashEditingEvidence(map) &&
				scope.startUs === audio.startUs &&
				scope.endUs === audio.endUs,
			"LOCAL_STORY_CLOCK_MISMATCH",
		);
		// An authored decimal can be just past a source frame that rounds to
		// the same microsecond. Scope boundaries must keep the original value.
		fromFrame = Math.max(
			fromFrame,
			preparedFrameForSourceAppearance(prepared, scene.startInSeconds, {
				snapToSourceGrid: false,
			}),
		);
		toFrame = Math.min(
			toFrame,
			preparedFrameForSourceAppearance(prepared, scene.endInSeconds, {
				snapToSourceGrid: false,
			}),
		);
	}
	assert(fromFrame < toFrame, "LOCAL_STORY_SCENE_SCOPE_INVALID");
	return { fromFrame, toFrame };
}

function resolveSceneScope(
	analysis: Analysis,
	map: CfrTimeMap,
	sceneId: string,
) {
	const scope = sceneAudioBounds(findScopedScene(analysis, sceneId), map);
	resolveLocalStorySceneFrameBounds(scope, map);
	return scope;
}

export function resolveLocalStorySceneScope(options: {
	analysis: unknown;
	timeMap: unknown;
	sceneId: string;
}): LocalStorySceneScope {
	return resolveSceneScope(
		sceneAnalysisDocumentSchema.parse(options.analysis),
		cfrTimeMapSchema.parse(options.timeMap),
		options.sceneId,
	);
}

export function localStoryClipsWithinSceneScope(options: {
	scope: LocalStorySceneScope;
	frameBounds: LocalStorySceneFrameBounds;
	timeMap: CfrTimeMap;
	clips: readonly {
		sourceInUs: number;
		durationFrames: number;
		sceneId: string;
	}[];
}): boolean {
	const { fromFrame, toFrame } = options.frameBounds;
	return options.clips.every((clip) => {
		if (
			clip.sceneId.toLowerCase() !== options.scope.sceneId ||
			!Number.isSafeInteger(clip.sourceInUs) ||
			!Number.isSafeInteger(clip.durationFrames) ||
			clip.durationFrames <= 0
		)
			return false;
		const start = Number(
			originalTimeToCfrFrame(
				clip.sourceInUs,
				options.timeMap.sourceStartUs,
				"FLOOR",
			),
		);
		return start >= fromFrame && start + clip.durationFrames <= toFrame;
	});
}

const field = (pointer: string, text: string): LocalStoryField => ({
	pointer,
	kind: "AISA",
	text,
});

function aisaContext(scene: Analysis["scenes"][number], i: number) {
	const path = `/scenes/${i}`;
	const dynamics = scene.content?.dynamics;
	return [
		field(`${path}/content/dynamics/tension`, dynamics?.tension ?? ""),
		field(`${path}/content/dynamics/pacing`, dynamics?.pacing ?? ""),
		...(scene.content?.settings ?? [])
			.slice(0, 3)
			.flatMap((setting, j) => [
				field(
					`${path}/content/settings/${j}/location/name`,
					setting.location?.name ?? "",
				),
				field(`${path}/content/settings/${j}/timeOfDay`, setting.timeOfDay),
				field(
					`${path}/content/settings/${j}/atmosphere/mood`,
					setting.atmosphere?.mood ?? "",
				),
			]),
		...(scene.content?.characters ?? []).slice(0, 4).flatMap((character, j) => {
			const appearance = character.characterAppearance;
			const base = `${path}/content/characters/${j}/characterAppearance`;
			return appearance
				? [
						field(`${base}/summary`, appearance.summary),
						field(`${base}/clothing`, appearance.clothing),
					]
				: [];
		}),
		field(`${path}/verboseSummary`, scene.verboseSummary),
	].filter((item) => item.text.trim() && bytes(item.text) <= 900);
}

/** Keep original shot evidence intact. Model chunks have their own byte budget. */
export function buildLocalStoryInput(options: {
	analysis: unknown;
	timeMap: unknown;
	preparedPartition?: PreparedShotPartition;
	segments?: readonly { startUs: number; endUs: number; text: string }[];
	includeExcludedWindows?: boolean;
	storySceneId?: string;
}): LocalStoryInput {
	if (options.analysis && typeof options.analysis === "object") {
		const scenes = (options.analysis as { scenes?: unknown }).scenes;
		if (Array.isArray(scenes)) {
			let count = 0;
			for (const scene of scenes) {
				const shots = (scene as { shots?: unknown } | null)?.shots;
				count += Array.isArray(shots) && shots.length ? shots.length : 1;
				assert(count <= 10_000, "LOCAL_STORY_INPUT_LIMIT");
			}
		}
	}
	const analysis = sceneAnalysisDocumentSchema.parse(options.analysis),
		map = cfrTimeMapSchema.parse(options.timeMap),
		p = options.preparedPartition;
	const sceneScope =
		options.storySceneId === undefined
			? undefined
			: resolveSceneScope(analysis, map, options.storySceneId);
	if (p) {
		// The public accessor also verifies the unforgeable factory-owned partition.
		getPreparedShotPartitionEntry(p, {
			sceneId: analysis.scenes[0]?.id ?? "missing",
		});
		assert(
			p.analysisDocumentHash === hashEditingEvidence(analysis) &&
				p.timeMapHash === hashEditingEvidence(map),
			"LOCAL_STORY_CLOCK_MISMATCH",
		);
	}
	// Use prepared joins between shots and apply both clocks only at the outer scene bounds.
	const scopedFrames = sceneScope
		? resolveLocalStorySceneFrameBounds(sceneScope, map, p)
		: undefined;
	// The normalized title and description are size-checked by the schema.
	// They are sealed in the input and do not count toward the model chunk.
	// Only new normalized projections carry these fields, preserving the exact
	// prompt bytes for previously archived projections.
	const enrich =
		analysis.ratings !== undefined ||
		analysis.inputLanguageCodes !== undefined ||
		analysis.scenes.some((scene) =>
			scene.content?.characters.some(
				(character) =>
					character.characterAppearance?.approximateAge !== undefined,
			),
		);
	const segments = (options.segments ?? []).map((s) => {
		assert(
			Number.isSafeInteger(s.startUs) &&
				Number.isSafeInteger(s.endUs) &&
				s.startUs >= (sceneScope?.startUs ?? map.sourceStartUs) &&
				s.endUs <= (sceneScope?.endUs ?? map.sourceEndUs) &&
				s.endUs > s.startUs &&
				typeof s.text === "string" &&
				s.text.length <= 16_000,
			"LOCAL_STORY_TRANSCRIPT_INVALID",
		);
		return { startUs: s.startUs, endUs: s.endUs, text: s.text };
	});
	assert(segments.length <= 20_000, "LOCAL_STORY_TRANSCRIPT_LIMIT");
	const excludedWindows: { fromFrame: number; toFrame: number }[] = [];
	const strictPrepared = options.includeExcludedWindows ? p : undefined;
	function excludedSourceWindow(start: number, end: number) {
		const rawFrom = rawFrame(start, map.sourceStartUs, "FLOOR");
		const rawTo = rawFrame(end, map.sourceStartUs, "CEIL");
		// The prepared track can show excluded footage beyond the same time on
		// the original continuous clock.
		const fromFrame = Math.max(
			0,
			p
				? Math.min(rawFrom, preparedFrameForSourceAppearance(p, start))
				: rawFrom,
		);
		const toFrame = Math.min(
			map.editingEndFrame - map.editingStartFrame,
			p ? Math.max(rawTo, preparedFrameForSourceAppearance(p, end)) : rawTo,
		);
		return fromFrame < toFrame ? { fromFrame, toFrame } : undefined;
	}
	const input: LocalStoryInput = {
		version: "local-story-input-v1",
		title: analysis.title,
		description: analysis.description,
		timeMap: map,
		timeMapHash: hashEditingEvidence(map),
		...(p ? { normalizationReceiptHash: p.normalizationReceiptHash } : {}),
		...(sceneScope ? { sceneScope, sceneFrameBounds: scopedFrames } : {}),
		...(enrich ? { aisaContextProjection: "SCENE_RECAP_V1" as const } : {}),
		scenes: [],
		shots: [],
		...(options.includeExcludedWindows ? { excludedWindows } : {}),
		coverage: [],
		segments,
	};
	let ordinal = 0;
	analysis.scenes.forEach((scene, sceneIndex) => {
		const intervals = scene.shots.length ? scene.shots : [scene];
		if (sceneScope && scene.id.toLowerCase() !== sceneScope.sceneId) {
			ordinal += intervals.length;
			return;
		}
		const excluded = EXCLUDED.has(scene.type.toUpperCase());
		if (excluded && options.includeExcludedWindows) {
			// Excluded shots can extend outside their scene. Every shot overlaps it,
			// so the scene and shots together form one continuous forbidden window.
			let start = scene.startInSeconds;
			let end = scene.endInSeconds;
			for (const shot of scene.shots) {
				start = Math.min(start, shot.startInSeconds);
				end = Math.max(end, shot.endInSeconds);
			}
			const window = excludedSourceWindow(start, end);
			if (window) excludedWindows.push(window);
		}
		const context = [
			field(`/scenes/${sceneIndex}/summary`, scene.summary),
			...(scene.content?.objects ?? []).flatMap((o, i) => [
				field(
					`/scenes/${sceneIndex}/content/objects/${i}/category`,
					o.category,
				),
				field(
					`/scenes/${sceneIndex}/content/objects/${i}/description`,
					o.description,
				),
			]),
			...(scene.content?.characters ?? []).flatMap((c, i) => [
				field(`/scenes/${sceneIndex}/content/characters/${i}/name`, c.name),
				field(
					`/scenes/${sceneIndex}/content/characters/${i}/description`,
					c.description,
				),
			]),
		].filter((v) => v.text.trim());
		const appearanceContext = enrich ? aisaContext(scene, sceneIndex) : [];
		input.scenes.push({
			sceneId: scene.id,
			text: context.map((v) => v.text).join("\n"),
			fields: context,
			...(appearanceContext.length ? { appearanceContext } : {}),
		});
		intervals.forEach((interval, index) => {
			const ref = `s${ordinal++}`;
			if (excluded) {
				input.coverage.push({ ref, status: "EXCLUDED" });
				return;
			}
			const shotIndex = scene.shots.length ? index : undefined;
			const shot = shotIndex === undefined ? undefined : scene.shots[shotIndex];
			const window = strictPrepared
				? excludedSourceWindow(interval.startInSeconds, interval.endInSeconds)
				: undefined;
			if (options.includeExcludedWindows && shot) {
				const advisory = aisaAdvisoryState(shot);
				if (advisory === "REPORTED" || advisory === "BLOCKED") {
					const forbidden =
						window ??
						excludedSourceWindow(shot.startInSeconds, shot.endInSeconds);
					if (forbidden) excludedWindows.push(forbidden);
					input.coverage.push({ ref, status: "EXCLUDED" });
					return;
				}
			}
			if (
				interval.startInSeconds < map.sourceStartUs / 1_000_000 ||
				interval.endInSeconds > map.sourceEndUs / 1_000_000
			) {
				if (window) excludedWindows.push(window);
				input.coverage.push({ ref, status: "OUTSIDE_MEDIA" });
				return;
			}
			const entry = p
				? getPreparedShotPartitionEntry(p, { sceneId: scene.id, shotIndex })
				: undefined;
			const videoToFrame =
				strictPrepared && entry
					? Math.min(
							entry.certainToFrame,
							preparedFrameForSourceAppearance(
								strictPrepared,
								interval.endInSeconds,
							),
						)
					: undefined;
			// A trailer can use only the part that belongs to this shot on both clocks.
			let fromFrame =
				strictPrepared && entry
					? Math.max(
							entry.certainFromFrame,
							rawFrame(interval.startInSeconds, map.sourceStartUs, "CEIL"),
						)
					: p
						? entry?.fromFrame
						: rawFrame(interval.startInSeconds, map.sourceStartUs, "CEIL");
			let toFrame =
				videoToFrame !== undefined
					? Math.min(
							videoToFrame,
							rawFrame(interval.endInSeconds, map.sourceStartUs, "FLOOR"),
						)
					: p
						? entry?.toFrame
						: rawFrame(interval.endInSeconds, map.sourceStartUs, "FLOOR");
			if (scopedFrames && fromFrame !== undefined && toFrame !== undefined) {
				fromFrame = Math.max(fromFrame, scopedFrames.fromFrame);
				toFrame = Math.min(toFrame, scopedFrames.toFrame);
			}
			if (
				fromFrame === undefined ||
				toFrame === undefined ||
				toFrame <= fromFrame
			) {
				if (window) excludedWindows.push(window);
				input.coverage.push({ ref, status: "UNREPRESENTABLE" });
				return;
			}
			assert(
				Number.isSafeInteger(fromFrame) &&
					Number.isSafeInteger(toFrame) &&
					fromFrame >= 0 &&
					toFrame <= map.editingEndFrame - map.editingStartFrame,
				"LOCAL_STORY_CLOCK_MISMATCH",
			);
			const prefix = `/scenes/${sceneIndex}${shot ? `/shots/${shotIndex}` : ""}`;
			const scopedWindow =
				sceneScope && shot
					? aisaSceneShotWindow(
							scene.startInSeconds,
							scene.endInSeconds,
							shot.startInSeconds,
							shot.endInSeconds,
						)
					: null;
			const partial =
				scopedWindow &&
				shot &&
				(scopedWindow.start !== shot.startInSeconds ||
					scopedWindow.end !== shot.endInSeconds);
			const fields: LocalStoryField[] = [
				...(partial
					? []
					: [
							field(
								`${prefix}/${shot ? "detailedDescription" : "summary"}`,
								shot ? shot.detailedDescription : scene.summary,
							),
						]),
				...(shot?.mainSubjects ?? []).flatMap((subject, i) => {
					if (partial && shot) {
						const time = aisaSubjectSampleTime(
							shot.startInSeconds,
							shot.endInSeconds,
							subject.appearanceTimeInSeconds,
						);
						if (
							time === null ||
							time < scopedWindow.start ||
							time >= scopedWindow.end
						)
							return [];
					}
					return [
						field(
							`${prefix}/mainSubjects/${i}/classification`,
							subject.classification,
						),
						field(
							`${prefix}/mainSubjects/${i}/description`,
							subject.description,
						),
					];
				}),
				...segments.flatMap((s, i): LocalStoryField[] =>
					s.endUs > interval.startInSeconds * 1_000_000 &&
					s.startUs < interval.endInSeconds * 1_000_000 &&
					s.text.trim()
						? [
								{
									pointer: `/segments/${i}/text`,
									kind: "ASR",
									text: s.text,
									startUs: s.startUs,
									endUs: s.endUs,
								},
							]
						: [],
				),
			].filter((v) => v.text.trim());
			input.shots.push({
				ref,
				sceneId: scene.id,
				...(shotIndex === undefined ? {} : { shotIndex }),
				fromFrame,
				toFrame,
				...(window ? { exclusionWindow: window } : {}),
				...(videoToFrame === undefined
					? {}
					: {
							preparedBoundary: {
								startInSeconds: interval.startInSeconds,
								endInSeconds: interval.endInSeconds,
								videoToFrame,
							},
						}),
				text: fields.map((v) => v.text).join("\n"),
				fields,
			});
			input.coverage.push({ ref, status: "ELIGIBLE" });
		});
	});
	input.shots.sort(
		(a, b) =>
			a.fromFrame - b.fromFrame ||
			a.toFrame - b.toFrame ||
			a.ref.localeCompare(b.ref),
	);
	return input;
}

export function localStoryChunkBaseContext(
	input: LocalStoryInput,
	shots: readonly { sceneId: string }[],
	scenesUsed: ReadonlySet<string>,
): LocalStoryChunk["context"] {
	return input.scenes
		.filter((scene) => shots.some((shot) => shot.sceneId === scene.sceneId))
		.map(({ sceneId, text, fields }) => ({
			sceneId,
			// Preserve the full context in the first chunk of each scene.
			text:
				input.aisaContextProjection && scenesUsed.has(sceneId)
					? (fields.find(({ pointer }) => pointer.endsWith("/summary"))?.text ??
						"")
					: text,
		}));
}

/** Apply the same bounded optional context in normal and structured repair prompts. */
export function addLocalStoryChunkContext(
	input: LocalStoryInput,
	chunk: LocalStoryChunk,
	maxBytes = LOCAL_STORY_MAX_CHUNK_BYTES,
) {
	if (!input.aisaContextProjection) return;
	for (const context of chunk.context) {
		const scene = input.scenes.find((item) => item.sceneId === context.sceneId);
		for (const field of scene?.appearanceContext ?? []) {
			const label = field.pointer.split("/").at(-1);
			const previous = context.text;
			context.text = `${previous}\n${label} ${field.text}`.trim();
			if (bytes(chunk) > maxBytes) context.text = previous;
		}
	}
}

/** Bound the serialized chunk itself; caller additionally reserves prompt/template/schema/output. */
export function buildLocalStoryChunks(
	input: LocalStoryInput,
	options: { maxBytes?: number; maxShots?: number } = {},
): LocalStoryChunk[] {
	const maxBytes = options.maxBytes ?? LOCAL_STORY_MAX_CHUNK_BYTES,
		maxShots = options.maxShots ?? 32;
	assert(
		Number.isSafeInteger(maxBytes) &&
			maxBytes > 0 &&
			maxBytes <= LOCAL_STORY_MAX_CHUNK_BYTES &&
			Number.isInteger(maxShots) &&
			maxShots > 0 &&
			maxShots <= 32,
		"LOCAL_STORY_INPUT_LIMIT",
	);
	const chunks: LocalStoryChunk[] = [];
	const scenesUsed = new Set<string>();
	const pack = (
		shots: LocalStoryInput["shots"],
		index: number,
	): LocalStoryChunk => ({
		id: `chunk${index}`,
		refs: shots.map((v) => v.ref),
		context: localStoryChunkBaseContext(input, shots, scenesUsed),
		shots: shots.map(({ ref, sceneId, text }) => ({ ref, sceneId, text })),
	});
	const pushChunk = (shots: LocalStoryInput["shots"]) => {
		const chunk = pack(shots, chunks.length);
		if (input.aisaContextProjection) {
			addLocalStoryChunkContext(input, chunk, maxBytes);
			for (const context of chunk.context) scenesUsed.add(context.sceneId);
		}
		chunks.push(chunk);
	};
	let current: LocalStoryInput["shots"] = [];
	for (const shot of input.shots) {
		if (
			current.length &&
			(current.length >= maxShots ||
				bytes(pack([...current, shot], chunks.length)) > maxBytes)
		) {
			pushChunk(current);
			current = [];
		}
		assert(
			bytes(pack([shot], chunks.length)) <= maxBytes,
			"LOCAL_STORY_INPUT_LIMIT",
		);
		current.push(shot);
	}
	if (current.length) pushChunk(current);
	assert(
		chunks.length > 0 && chunks.length <= LOCAL_STORY_MAX_CHUNKS,
		"LOCAL_STORY_INPUT_LIMIT",
	);
	return chunks;
}

export const localStoryNumericTokens = (s: string) =>
	(
		s
			.normalize("NFKC")
			.replace(
				/([+-]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:percent\b|per\s+cent\b|パーセント)/gi,
				"$1%",
			)
			.match(/[+-]?\d+(?:,\d{3})*(?:\.\d+)?%?/g) ?? []
	).map((token) => {
		const percent = token.endsWith("%") ? "%" : "",
			plain = token.replaceAll(",", "").replace(/%$/, "").replace(/^\+/, ""),
			[whole = "0", fraction = ""] = plain.split(".");
		const decimal = fraction.replace(/0+$/, "");
		return (
			whole.replace(/^(-?)0+(?=\d)/, "$1") +
			(decimal ? `.${decimal}` : "") +
			percent
		);
	});

function validateEvents(
	input: LocalStoryInput,
	events: LocalStoryEvent[],
	allowed: Set<string>,
) {
	const shots = new Map(input.shots.map((s) => [s.ref, s]));
	assert(
		new Set(events.map((v) => v.id)).size === events.length,
		"LOCAL_STORY_EVIDENCE_INVALID",
		"EVENT_IDS_DUPLICATED",
	);
	for (const event of events) {
		assert(
			new Set(event.refs).size === event.refs.length &&
				event.refs.every((v) => allowed.has(v) && shots.has(v)),
			"LOCAL_STORY_EVIDENCE_INVALID",
			"EVENT_REFS_INVALID",
		);
		assert(
			event.refs.every((ref) => event.quotes.some((q) => q.ref === ref)) &&
				event.quotes.every((q) => event.refs.includes(q.ref)),
			"LOCAL_STORY_EVIDENCE_INVALID",
			"EVENT_QUOTE_REFS_MISMATCH",
		);
		for (const q of event.quotes)
			assert(
				shots.get(q.ref)?.fields.some((f) => f.text.includes(q.quote)),
				"LOCAL_STORY_EVIDENCE_INVALID",
				"QUOTE_NOT_EXACT_SOURCE_SUBSTRING",
			);
		// A limited mechanical guard, not an entailment/causality or semantic-quality test.

		const quoted = new Set(
			localStoryNumericTokens(event.quotes.map((q) => q.quote).join("\n")),
		);
		assert(
			localStoryNumericTokens(event.label).every((n) => quoted.has(n)),
			"LOCAL_STORY_EVIDENCE_UNSUPPORTED",
			"LABEL_NUMBERS_UNSUPPORTED",
		);
	}
}
export function validateLocalStoryLedger(options: {
	input: LocalStoryInput;
	chunk: LocalStoryChunk;
	ledger: unknown;
}): LocalStoryLedger {
	const ledger = localStoryLedgerSchema.parse(options.ledger);
	assert(
		options.chunk.refs.length === options.chunk.shots.length &&
			options.chunk.refs.every((ref, i) => ref === options.chunk.shots[i]?.ref),
		"LOCAL_STORY_EVIDENCE_INVALID",
		"CHUNK_REFS_SHOTS_MISMATCH",
	);
	validateEvents(options.input, ledger.events, new Set(options.chunk.refs));
	return ledger;
}
export function mergeLocalStoryLedgers(options: {
	input: LocalStoryInput;
	chunks: readonly LocalStoryChunk[];
	ledgers: readonly unknown[];
}): LocalStoryCorpus {
	assert(
		options.chunks.length === options.ledgers.length &&
			options.chunks.length > 0,
		"LOCAL_STORY_COVERAGE_INVALID",
	);
	const refs = options.chunks.flatMap((v) => v.refs);
	assert(
		refs.length === options.input.shots.length &&
			new Set(refs).size === refs.length &&
			refs.every((v, i) => v === options.input.shots[i]?.ref),
		"LOCAL_STORY_COVERAGE_INVALID",
	);
	const ledgers = options.chunks.map((chunk, i) =>
		validateLocalStoryLedger({
			input: options.input,
			chunk,
			ledger: options.ledgers[i],
		}),
	);
	return localStoryCorpusSchema.parse({
		version: "local-story-corpus-v1",
		summaries: ledgers.map((v) => v.summary),
		coveredRefs: refs,
		events: ledgers.flatMap((ledger, i) =>
			ledger.events.map((event, eventIndex) => ({
				...event,
				id: `l${i}_e${eventIndex}`,
			})),
		),
	});
}
export function validateLocalStoryBlueprint(options: {
	ledger: { events: readonly LocalStoryEvent[] };
	blueprint: unknown;
}): LocalStoryBlueprint {
	const blueprint = localStoryBlueprintSchema.parse(options.blueprint),
		events = new Map(options.ledger.events.map((v) => [v.id, v]));
	assert(
		events.size === options.ledger.events.length,
		"LOCAL_STORY_EVIDENCE_INVALID",
		"BLUEPRINT_EVENT_IDS_DUPLICATED",
	);
	const seen = new Set<string>();
	for (const beat of blueprint.beats) {
		assert(
			!seen.has(beat.id) &&
				new Set(beat.eventIds).size === beat.eventIds.length &&
				beat.eventIds.every((v) => events.has(v)) &&
				new Set(beat.requires).size === beat.requires.length &&
				beat.requires.every((v) => seen.has(v)),
			"LOCAL_STORY_BLUEPRINT_INVALID",
			"BLUEPRINT_REFS_OR_DEPENDENCIES_INVALID",
		);
		// Alternatives must fulfill the declared role, not merely name an event.
		// An ACTION or progress CHANGE cannot substitute for a completed OUTCOME.
		assert(
			beat.eventIds.every((id) => events.get(id)?.role === beat.role),
			"LOCAL_STORY_BLUEPRINT_ROLE_MISMATCH",
			"BLUEPRINT_ROLE_MISMATCH",
		);
		seen.add(beat.id);
	}
	return blueprint;
}

/** For caller-owned fixtures/plans; quotation integrity does not prove semantic support. */
export function validateLocalStoryCorpusEvents(
	input: LocalStoryInput,
	events: LocalStoryEvent[],
) {
	validateEvents(input, events, new Set(input.shots.map((v) => v.ref)));
}
