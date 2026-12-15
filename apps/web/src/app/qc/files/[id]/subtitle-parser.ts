import {
	maxCharacters,
	maxCues,
	parseAss,
	parseTtml,
} from "./subtitle-formats";

export const SUBTITLE_MAX_BYTES = 2 * 1024 * 1024;

export async function subtitleFingerprint(bytes: ArrayBuffer) {
	// Local inspection also works where the browser does not offer Web Crypto.
	try {
		const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
		return Array.from(new Uint8Array(digest), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
	} catch {
		return null;
	}
}

export type SubtitleCue = {
	from: number;
	to: number;
	text: string;
	number: number;
};

export type SubtitleResult =
	| { format: "SRT" | "WebVTT" | "TTML" | "ASS"; cues: SubtitleCue[] }
	| { error: "size" | "encoding" | "syntax" | "limit"; line?: number };

// A file of only line breaks must not allocate millions of array entries.
function* lines(source: string) {
	let start = 0;
	for (let i = 0; i < source.length; i++) {
		if (source[i] !== "\n" && source[i] !== "\r") continue;
		yield source.slice(start, i);
		if (source[i] === "\r" && source[i + 1] === "\n") i++;
		start = i + 1;
	}
	if (start < source.length) yield source.slice(start);
	yield ""; // Close the final block even without a trailing blank line.
}

function milliseconds(value: string, vtt: boolean) {
	const match = /^(?:(\d{2,10}):)?([0-5]\d):([0-5]\d)([.,])(\d{3})$/u.exec(
		value,
	);
	if (!match || match[4] !== (vtt ? "." : ",") || (!vtt && !match[1]))
		return null;
	const total =
		Number(match[1] ?? 0) * 3_600_000 +
		Number(match[2]) * 60_000 +
		Number(match[3]) * 1000 +
		Number(match[5]);
	return Number.isSafeInteger(total) ? total : null;
}

const percentage = /^(?:100(?:\.0{1,6})?|\d{1,2}(?:\.\d{1,6})?)%$/u;

// Only presentation settings that cannot change the cue clock are accepted.
function presentationSetting(key: string, value: string) {
	if (key === "vertical") return /^(?:rl|lr)$/u.test(value);
	if (key === "align") return /^(?:start|center|end|left|right)$/u.test(value);
	if (key === "size") return percentage.test(value);
	const [position, anchor, extra] = value.split(",");
	if (!position || extra !== undefined) return false;
	if (key === "line")
		return (
			(/^-?\d{1,10}$/u.test(position) || percentage.test(position)) &&
			(anchor === undefined || /^(?:start|center|end)$/u.test(anchor))
		);
	return (
		key === "position" &&
		percentage.test(position) &&
		(anchor === undefined || /^(?:line-left|center|line-right)$/u.test(anchor))
	);
}

function timing(line: string, vtt: boolean) {
	const [start, arrow, end, ...settings] = line.split(/[ \t]+/u);
	if (!start || arrow !== "-->" || !end || (!vtt && settings.length))
		return null;
	const from = milliseconds(start, vtt);
	const to = milliseconds(end, vtt);
	if (from === null || to === null || from >= to) return null;
	const seen = new Set<string>();
	for (const token of settings) {
		const [key, value, extra] = token.split(":");
		if (
			!key ||
			!value ||
			extra !== undefined ||
			seen.has(key) ||
			!presentationSetting(key, value)
		)
			return null;
		seen.add(key);
	}
	return { from, to };
}

/** Plain local sidecars. Preserve source order and markup as literal text.
 * A malformed block invalidates the whole result, including earlier cues. */
export function parseSubtitles(bytes: Uint8Array): SubtitleResult {
	if (!bytes.byteLength || bytes.byteLength > SUBTITLE_MAX_BYTES)
		return { error: "size" };
	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { error: "encoding" };
	}
	if (source.trimStart().startsWith("<")) return parseTtml(source);
	if (/^\s*\[(?:script info|events)\]/iu.test(source))
		return parseAss(lines(source));
	const vtt = source.startsWith("WEBVTT");
	const cues: SubtitleCue[] = [];
	let state: "header" | "separator" | "note" | "start" | "timing" = vtt
		? "header"
		: "start";
	let cue: SubtitleCue | undefined;
	let length = 0;
	let line = 0;
	for (const raw of lines(source)) {
		line++;
		if (!raw && state === "start" && !cue) continue;
		// Limit each line before parsing tokens. A Unicode code point occupies
		// at most two UTF-16 units, including supplementary characters.
		if (raw.length > maxCharacters * 2) return { error: "limit", line };
		// The decoder removes a single initial BOM. Only tabs are valid
		// control characters after line endings have been split out.
		if (/(?!\t)\p{Cc}|\uFEFF/u.test(raw)) return { error: "syntax", line };
		const value = raw.trim();
		if (vtt && !cue && /X-TIMESTAMP-MAP/iu.test(value))
			return { error: "syntax", line };
		if (state === "header") {
			if (!/^WEBVTT(?:[ \t]|$)/u.test(raw) || raw.includes("-->"))
				return { error: "syntax", line };
			state = "separator";
			continue;
		}
		if (state === "separator" || state === "note") {
			if (!value) state = "start";
			else if (state === "separator" || raw.includes("-->"))
				return { error: "syntax", line };
			continue;
		}
		if (cue) {
			if (!value) {
				if (!cue.text) return { error: "syntax", line };
				cues.push(cue);
				cue = undefined;
			} else {
				if (raw.includes("-->")) return { error: "syntax", line };
				const content = cue.text ? `\n${raw}` : raw;
				for (const _ of content) {
					if (++length > maxCharacters) return { error: "limit", line };
				}
				cue.text += content;
			}
			continue;
		}
		if (!value && state === "start") continue;
		if (state === "start" && (!vtt || !value.includes("-->"))) {
			if (vtt && /^NOTE(?:[ \t]|$)/u.test(value)) {
				state = "note";
				continue;
			}
			if (
				vtt
					? /^(?:WEBVTT|STYLE|REGION)(?:[ \t]|$)/u.test(value)
					: !/^\d{1,16}$/u.test(value)
			)
				return { error: "syntax", line };
			state = "timing";
			continue;
		}
		if (cues.length >= maxCues) return { error: "limit", line };
		const times = timing(value, vtt);
		if (!times || times.from < (cues.at(-1)?.from ?? 0))
			return { error: "syntax", line };
		cue = { ...times, number: cues.length + 1, text: "" };
		length = 0;
		state = "start";
	}
	if (!cues.length) return { error: "syntax" };
	return { format: vtt ? "WebVTT" : "SRT", cues };
}
