import { maxCues, validCueText } from "./subtitle-formats";
import {
	parseSubtitles,
	SUBTITLE_MAX_BYTES,
	type SubtitleCue,
} from "./subtitle-parser";

export type Utterance = SubtitleCue & {
	confidence?: number;
	translation?: string;
	annotation?: boolean;
};
export type Transcript = {
	format: "JSON" | "SRT" | "WebVTT" | "TTML" | "ASS";
	cues: Utterance[];
	wordTiming?: boolean;
};
type Failure = {
	error: "size" | "encoding" | "syntax" | "limit";
	line?: number;
};

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		validCueText(value) &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}

// Whisper-style segments or word timestamps. Only supplied clocks are used.
// Embedded translations stay bound to their original utterances.
export function parseTranscript(bytes: Uint8Array): Transcript | Failure {
	if (!bytes.length || bytes.length > SUBTITLE_MAX_BYTES)
		return { error: "size" };
	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { error: "encoding" };
	}
	if (!source.trimStart().startsWith("{")) return parseSubtitles(bytes);
	let data: unknown;
	const error = { error: "syntax" } as const;
	try {
		data = JSON.parse(source);
	} catch {
		return error;
	}
	if (!object(data)) return error;
	const words = data.segments === undefined;
	const raw = words ? data.words : data.segments;
	if (!Array.isArray(raw) || !raw.length) return error;
	if (raw.length > maxCues) return { error: "limit" };
	const cues: Utterance[] = [];
	for (const row of raw) {
		if (!object(row)) return error;
		const { start, end, translation, kind } = row;
		const text = words ? row.word : row.text;
		const confidence =
			row.confidence === undefined ? row.probability : row.confidence;
		if (
			!validText(text) ||
			typeof start !== "number" ||
			start < 0 ||
			typeof end !== "number" ||
			(translation !== undefined && !validText(translation)) ||
			(confidence !== undefined &&
				(typeof confidence !== "number" ||
					!Number.isFinite(confidence) ||
					confidence < 0 ||
					confidence > 1)) ||
			(kind !== undefined && kind !== "dialogue" && kind !== "annotation")
		)
			return error;
		const from = Math.round(start * 1000);
		const to = Math.round(end * 1000);
		if (
			!Number.isSafeInteger(from) ||
			!Number.isSafeInteger(to) ||
			from >= to ||
			from < (cues.at(-1)?.from ?? 0)
		)
			return error;
		cues.push({
			number: cues.length + 1,
			from,
			to,
			text,
			confidence,
			translation,
			annotation: kind === "annotation",
		});
	}
	return { format: "JSON", cues, wordTiming: words };
}

export function bindTranslations(
	input: readonly Utterance[],
	translations: readonly { number: number; translation: string }[],
): Utterance[] | null {
	if (!input.length || input.length !== translations.length) return null;
	const rows: Utterance[] = [];
	for (const item of input) {
		const result = translations[rows.length];
		if (
			!result ||
			result.number !== item.number ||
			!validText(result.translation)
		)
			return null;
		rows.push({ ...item, translation: result.translation });
	}
	return rows;
}

// A separate reference must carry exactly the source speech timings. Never
// join two independently cut files by ordinal alone.
export function bindTimedTranslations(
	input: readonly Utterance[],
	reference: readonly Utterance[],
): Utterance[] | null {
	if (!input.length || input.length !== reference.length) return null;
	const rows: Utterance[] = [];
	for (const item of input) {
		const ref = reference[rows.length];
		if (
			!ref ||
			ref.number !== item.number ||
			ref.from !== item.from ||
			ref.to !== item.to ||
			!validText(ref.text)
		)
			return null;
		// Both tracks contribute evidence. A missing score stays unknown if
		// neither track reported one. Zero is a real score.
		const confidence =
			item.confidence === undefined
				? ref.confidence
				: ref.confidence === undefined
					? item.confidence
					: Math.min(item.confidence, ref.confidence);
		rows.push({
			...item,
			translation: ref.text,
			confidence,
			annotation: annotation(item) || annotation(ref),
		});
	}
	return rows;
}

export function dialogueText(text: string) {
	return text
		.replace(/<\/?(?:b|i|u|s|font|ruby|rt|c|v|lang)(?:[ .][^<>\n]*)?>/giu, "")
		.replace(/&(?:nbsp|amp|lt|gt|lrm|rlm);/giu, " ")
		.trim();
}

export function annotation(cue: Utterance) {
	return (
		!!cue.annotation ||
		/^(?:\[[^\]]+\]|【[^】]+】|（[^）]+）|\([^)]+\)|[♪♫♬][\s\S]*)$/u.test(
			dialogueText(cue.text),
		)
	);
}

export function matchKey(text: string) {
	return (
		dialogueText(text)
			.normalize("NFKC")
			.toLowerCase()
			// Retain numeric separators. Stripping the slash from 1/12 and
			// 11/2 would give both dates the same timing anchor.
			.replace(
				/[^\p{L}\p{M}\p{N}+%−$¥€£-]+/gu,
				(separator: string, at: number, source: string) => {
					const after = at + separator.length;
					const left = /\p{N}$/u.test(source.slice(Math.max(0, at - 2), at));
					const right = /^\p{N}/u.test(source.slice(after, after + 2));
					if (left && right) return separator.replace(/\s+/gu, " ");
					// An adjacent cue may carry the other side of a date or time.
					if (
						((left && after === source.length) || (right && at === 0)) &&
						/[/⁄:]/u.test(separator)
					)
						return separator;
					return "";
				},
			)
	);
}
