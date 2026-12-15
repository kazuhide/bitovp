import type { SubtitleCue } from "./subtitle-parser";
import type { subtitleSpeechDelta } from "./subtitle-timing";
import { dialogueText } from "./subtitle-transcript";

export type TextLimits = { minGapMs: number; maxHoldMs: number };
export const textDefaults: TextLimits = { minGapMs: 80, maxHoldMs: 7000 };
export type TextIssue =
	| "shortGap"
	| "longHold"
	| "duplicate"
	| "replacement"
	| "invisible"
	| "blank"
	| "brackets";

function unbalanced(text: string) {
	const openers = "([{（【「『〈《";
	const closers = ")]}）】」』〉》";
	const stack: string[] = [];
	for (const character of text) {
		const index = openers.indexOf(character);
		if (index >= 0) stack.push(closers.charAt(index));
		else if (closers.includes(character) && stack.pop() !== character)
			return true;
	}
	return stack.length > 0;
}

export function textChecks(cues: readonly SubtitleCue[], limits: TextLimits) {
	let end = 0;
	let last = "";
	return cues.map((cue, index) => {
		const flags: TextIssue[] = [];
		const gap = cue.from - end;
		const plain = dialogueText(cue.text).normalize("NFC");
		if (index && gap >= 0 && gap < limits.minGapMs) flags.push("shortGap");
		if (cue.to - cue.from > limits.maxHoldMs) flags.push("longHold");
		if (plain && plain === last && gap <= 1000) flags.push("duplicate");
		if (plain.includes("\ufffd")) flags.push("replacement");
		if (/[\u200b\u202a-\u202e\u2066-\u2069]/u.test(plain))
			flags.push("invisible");
		if (!plain.replace(/[\s\p{Cf}]/gu, "")) flags.push("blank");
		if (unbalanced(plain)) flags.push("brackets");
		end = Math.max(end, cue.to);
		last = plain;
		return flags;
	});
}

type Delta = NonNullable<ReturnType<typeof subtitleSpeechDelta>>;
export type TimingSample = { at: number; delta: Delta };
export type OffsetPattern =
	| "insufficient"
	| "within"
	| "offset"
	| "drift"
	| "local";

function median(values: number[]) {
	const a = values.toSorted((x, y) => x - y);
	const i = Math.floor(a.length / 2);
	const hi = a[i] ?? 0;
	if (a.length % 2) return hi;
	const lo = a[i - 1] ?? 0;
	return lo / 2 + hi / 2;
}

function edgeSummary(rows: readonly TimingSample[], edge: "startMs" | "endMs") {
	if (!rows.length) return null;
	const signed = rows.map(({ delta }) => delta[edge]);
	const offset = median(signed);
	const abs = signed.map(Math.abs).sort((a, b) => a - b);
	const outside = rows.filter(({ delta }) =>
		edge === "startMs" ? delta.startOutside : delta.endOutside,
	).length;
	const first = rows[0],
		last = rows.at(-1);
	let pattern: OffsetPattern = "insufficient";
	let driftMs: number | null = null;
	if (first && last && rows.length >= 3) {
		const clustered = signed.every((value) => Math.abs(value - offset) <= 100);
		pattern = !outside
			? "within"
			: clustered && outside === signed.length
				? "offset"
				: "local";
		// Reject a single jump or isolated outlier as a gradual drift. At
		// least five points, with intermediate observations, must follow the line.
		const duration = last.at - first.at;
		const change = last.delta[edge] - first.delta[edge];
		if (
			outside &&
			rows.length >= 5 &&
			duration >= 30000 &&
			Math.abs(change) >= 250 &&
			Number.isSafeInteger(change) &&
			rows.some(
				({ at }) =>
					at - first.at >= duration * 0.3 && at - first.at <= duration * 0.7,
			) &&
			rows.every(
				({ at, delta }) =>
					Math.abs(
						delta[edge] -
							first.delta[edge] -
							((at - first.at) / duration) * change,
					) <= Math.max(60, Math.abs(change) * 0.15),
			)
		) {
			pattern = "drift";
			driftMs = change;
		}
	}
	return {
		offset,
		absMedian: median(abs),
		p95: abs[Math.ceil(rows.length * 0.95) - 1] ?? null,
		outside,
		pattern,
		driftMs,
	};
}

export function timingSummary(rows: readonly TimingSample[]) {
	return {
		count: rows.length,
		start: edgeSummary(rows, "startMs"),
		end: edgeSummary(rows, "endMs"),
	};
}

export function signedMs(ms: number) {
	return `${(ms > 0 ? "+" : "") + ms} ms`;
}
