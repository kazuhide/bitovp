import type { SubtitleCue } from "./subtitle-parser";
import { type SyncLimits, subtitleSpeechDelta } from "./subtitle-timing";
import { annotation, matchKey, type Utterance } from "./subtitle-transcript";

export type AlignmentMode = "same" | "translation" | "model";
export type Relation =
	| "exact"
	| "model"
	| "unresolved"
	| "annotation"
	| "omission"
	| "confidence"
	| "repeated"
	| "differentNumber"
	| "noTranslation"
	| "similar";
export type Alignment = {
	cues: readonly SubtitleCue[];
	speech: readonly Utterance[];
	relation: Relation;
	delta: ReturnType<typeof subtitleSpeechDelta>;
	confidence: number | null;
};
type Group = { start: number; end: number };
type Groups = Map<string, Group | null>;

function span(items: readonly SubtitleCue[]) {
	const first = items[0];
	if (!first) throw new Error("Empty interval");
	return {
		from: first.from,
		to: items.reduce((last, item) => Math.max(last, item.to), first.to),
	};
}

function matchable(text: string) {
	return text.length >= 2 && /\p{L}/u.test(text);
}

// Index only unique phrases, including adjacent split/merged lines. Repetition
// and very short interjections cannot establish the clock on their own.
function groups(
	items: readonly Utterance[],
	keys: string[],
	limit: number,
): Groups {
	const map: Groups = new Map();
	for (let i = 0; i < items.length; i++) {
		let key = "";
		for (let j = i; j < Math.min(i + limit, items.length); j++) {
			const item = items[j],
				part = keys[j],
				previous = items[j - 1];
			if (
				!item ||
				!part ||
				(j > i &&
					previous &&
					(item.from - previous.to > 2000 || item.from < previous.to))
			)
				break;
			// A new cue or ASR word is a boundary between adjacent numbers.
			if (/\p{N}$/u.test(key) && /^\p{N}/u.test(part)) key += " ";
			key += part;
			if (key.length > 4096) break;
			if (matchable(key))
				map.set(key, map.has(key) ? null : { start: i, end: j + 1 });
		}
	}
	return map;
}

type Candidate = {
	cue: Group;
	speech: Group;
	score: number;
	previous?: Candidate;
};

// A weighted increasing sequence of *disjoint* matches. A Fenwick tree
// stores the best prefix ending at or before each speech boundary. Commit
// only after the last consumed cue. This avoids a 10k by 10k score matrix.
function chain(
	cues: Groups,
	speech: Groups,
	count: number,
	cueKeys: string[],
	speechKeys: string[],
) {
	const starts = new Map<number, Candidate[]>();
	const ends = new Map<number, Candidate[]>();
	let end = 0;
	for (const [key, cue] of cues) {
		const voice = speech.get(key);
		if (!cue || !voice) continue;
		// Joining identical partitions would let a repeated line masquerade as
		// one unique long phrase, losing the ambiguous interior boundaries.
		if (
			cue.end - cue.start > 1 &&
			cue.end - cue.start === voice.end - voice.start &&
			cueKeys
				.slice(cue.start, cue.end)
				.every((v, n) => v === speechKeys[voice.start + n])
		)
			continue;
		const list = starts.get(cue.start) ?? [];
		// Extra weight for preserving independently evidenced inner boundaries.
		list.push({ cue, speech: voice, score: Math.min(128, key.length) + 1 });
		starts.set(cue.start, list);
		end = Math.max(end, cue.end);
	}
	const tree: (Candidate | undefined)[] = Array(count + 1);
	function best(pos: number) {
		let found: Candidate | undefined;
		for (let i = pos; i > 0; i -= i & -i) {
			const item = tree[i];
			if (item && item.score > (found?.score ?? 0)) found = item;
		}
		return found;
	}
	for (let i = 0; i <= end; i++) {
		for (const item of ends.get(i) ?? []) {
			for (let j = item.speech.end; j <= count; j += j & -j) {
				if ((tree[j]?.score ?? 0) < item.score) tree[j] = item;
			}
		}
		for (const item of starts.get(i) ?? []) {
			item.previous = best(item.speech.start);
			item.score += item.previous?.score ?? 0;
			const list = ends.get(item.cue.end) ?? [];
			list.push(item);
			ends.set(item.cue.end, list);
		}
	}
	const result: Candidate[] = [];
	for (let item = best(count); item; item = item.previous) result.push(item);
	return result.reverse();
}

function lowestConfidence(rows: readonly Utterance[]) {
	const values = rows.flatMap((item) =>
		item.confidence === undefined ? [] : [item.confidence],
	);
	return values.length ? Math.min(...values) : null;
}

function lexicalDifference(left: string, right: string): Relation {
	if (!left || !right) return "unresolved";
	if (left === right) return "repeated";
	const digits = /[+−-]?\p{N}+(?:[.,]\p{N}+)?%?/gu;
	const a = left.replace(digits, "#"),
		b = right.replace(digits, "#");
	if (a === b && a.includes("#")) return "differentNumber";
	// A bigram overlap can suggest a paraphrase or a recognition error.
	// It never contributes to the measured offsets.
	const pairs = (value: string) =>
		new Set(Array.from(value, (_, i) => value.slice(i, i + 2)));
	const one = pairs(a),
		two = pairs(b);
	let count = 0;
	for (const key of one) if (two.has(key)) count++;
	return 4 * count >= one.size + two.size ? "similar" : "unresolved";
}

export function alignTranscript(
	cues: readonly SubtitleCue[],
	speech: readonly Utterance[],
	mode: AlignmentMode,
	limits: SyncLimits,
	wordTiming = false,
): Alignment[] {
	function key(item: Utterance, translated: boolean) {
		return annotation(item)
			? ""
			: matchKey(translated ? (item.translation ?? "") : item.text);
	}
	const cueKeys = cues.map((row) => key(row, false));
	const speechKeys = speech.map((row) => key(row, mode !== "same"));
	const cueIndex = groups(cues, cueKeys, 4);
	const speechIndex = groups(speech, speechKeys, wordTiming ? 12 : 4);
	const matches = chain(
		cueIndex,
		speechIndex,
		speech.length,
		cueKeys,
		speechKeys,
	);
	const output: Alignment[] = [];
	let i = 0,
		j = 0;
	function add(
		targets: readonly SubtitleCue[],
		reference: readonly Utterance[],
		relation: Relation,
	) {
		const confidence = lowestConfidence(reference);
		if (relation !== "annotation" && confidence !== null && confidence < 0.65)
			relation = "confidence";
		const delta =
			relation === "exact" || relation === "model"
				? subtitleSpeechDelta(span(targets), span(reference), limits)
				: null;
		output.push({
			cues: targets,
			speech: reference,
			relation,
			confidence,
			delta,
		});
	}
	// Unmatched material remains visible. An omission is a review candidate
	// only for a speech-only gap bounded by reliable text anchors on both sides.
	function gap(
		toCue: number,
		toSpeech: number,
		boundary?: { from: number; to: number },
	) {
		const speechOnly = i === toCue;
		while (i < toCue || j < toSpeech) {
			const cue = i < toCue ? cues[i] : undefined;
			const utterance = j < toSpeech ? speech[j] : undefined;
			if (cue && annotation(cue)) {
				add([cue], [], "annotation");
				i++;
			} else if (utterance && annotation(utterance)) {
				add([], [utterance], "annotation");
				j++;
			} else if (
				cue &&
				utterance &&
				Math.abs(cue.from - utterance.from) <= 2500
			) {
				const relation =
					mode !== "same" && !utterance.translation
						? "noTranslation"
						: lexicalDifference(cueKeys[i] ?? "", speechKeys[j] ?? "");
				add([cue], [utterance], relation);
				i++;
				j++;
			} else if (cue && (!utterance || cue.from < utterance.from)) {
				add([cue], [], "unresolved");
				i++;
			} else if (utterance) {
				const normalized = speechKeys[j] ?? "";
				const relation =
					mode !== "same" && !utterance.translation
						? "noTranslation"
						: speechOnly &&
								boundary &&
								utterance.from >= boundary.from &&
								utterance.to <= boundary.to &&
								speechIndex.get(normalized) &&
								matchable(normalized) &&
								!cueIndex.has(normalized)
							? "omission"
							: "unresolved";
				add([], [utterance], relation);
				j++;
			} else throw new Error("Missing alignment item");
		}
	}
	for (const pair of matches) {
		const targets = cues.slice(pair.cue.start, pair.cue.end);
		const reference = speech.slice(pair.speech.start, pair.speech.end);
		const reliable =
			mode !== "model" && (lowestConfidence(reference) ?? 1) >= 0.65;
		const last = output.at(-1);
		const boundary =
			reliable &&
			last?.relation === "exact" &&
			span(last.cues).to < span(targets).from
				? { from: span(last.speech).to, to: span(reference).from }
				: undefined;
		gap(pair.cue.start, pair.speech.start, boundary);
		add(targets, reference, mode === "model" ? "model" : "exact");
		i = pair.cue.end;
		j = pair.speech.end;
	}
	gap(cues.length, speech.length);
	return output;
}
