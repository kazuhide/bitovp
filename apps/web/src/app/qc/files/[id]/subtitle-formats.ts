import type { SubtitleCue, SubtitleResult } from "./subtitle-parser";

export const maxCues = 10_000;
export const maxCharacters = 4096;
export const subtitleAccept =
	".srt,.vtt,.ttml,.dfxp,.xml,.ass,.ssa,text/vtt,application/x-subrip,application/ttml+xml";

export function validCueText(text: string) {
	return (
		text.length <= maxCharacters * 2 &&
		!!text.trim() &&
		!/(?![\t\n])\p{Cc}|\uFEFF/u.test(text) &&
		[...text].length <= maxCharacters
	);
}

function append(cues: SubtitleCue[], from: number, to: number, text: string) {
	if (
		from < (cues.at(-1)?.from ?? 0) ||
		!Number.isSafeInteger(from) ||
		!Number.isSafeInteger(to) ||
		from >= to ||
		!validCueText(text) ||
		cues.length >= maxCues
	)
		return false;
	cues.push({ number: cues.length + 1, from, to, text });
	return true;
}

const namespace = "http://www.w3.org/ns/ttml";
const parameter = `${namespace}#parameter`;

function ttmlMs(value: string | null, fps: number) {
	if (!value) return NaN;
	const offset = /^(\d+(?:\.\d+)?)(ms|s|m|h|f)$/u.exec(value);
	if (offset) {
		const unit = { ms: 1, s: 1000, m: 60000, h: 3600000, f: 1000 / fps };
		return Math.round(Number(offset[1]) * unit[offset[2] as keyof typeof unit]);
	}
	const clock = /^(\d{2,}):([0-5]\d):([0-5]\d)(?:\.(\d+)|:(\d{2,3}))?$/u.exec(
		value,
	);
	if (!clock) return NaN;
	const frames = Number(clock[5] ?? 0);
	if (frames >= Math.ceil(fps)) return NaN;
	return (
		Number(clock[1]) * 3600000 +
		Number(clock[2]) * 60000 +
		Number(clock[3]) * 1000 +
		Math.round((frames ? frames / fps : Number(`0.${clock[4] ?? 0}`)) * 1000)
	);
}

function timed(node: Element) {
	return ["begin", "end", "dur"].some((attr) => node.hasAttribute(attr));
}

// Read text and explicit media times only. Inherited timing, nested animation
// and embedded images must not disappear silently in a partial inspection.
export function parseTtml(source: string): SubtitleResult {
	const error = { error: "syntax" } as const;
	if (/<!DOCTYPE|<!ENTITY/iu.test(source)) return error;
	const doc = new DOMParser().parseFromString(source, "application/xml");
	const root = doc.documentElement;
	const get = (key: string) => root.getAttributeNS(parameter, key);
	const rate = get("frameRate") ?? "30";
	const multiplier = /^([1-9]\d{0,5}) +([1-9]\d{0,5})$/u.exec(
		get("frameRateMultiplier") ?? "1 1",
	);
	if (
		root.namespaceURI !== namespace ||
		root.localName !== "tt" ||
		doc.getElementsByTagName("parsererror").length ||
		(get("timeBase") ?? "media") !== "media" ||
		(get("dropMode") ?? "nonDrop") !== "nonDrop" ||
		!/^[1-9]\d{0,2}$/u.test(rate) ||
		!multiplier ||
		timed(root) ||
		root.getAttribute("timeContainer") === "seq"
	)
		return error;
	const fps = (Number(rate) * Number(multiplier[1])) / Number(multiplier[2]);
	if (fps < 1 || fps > 240) return error;
	const bodies = doc.getElementsByTagNameNS(namespace, "body");
	const body = bodies[0];
	if (!body || bodies.length !== 1 || body.parentElement !== root) return error;
	const cues: SubtitleCue[] = [];
	let fragments: string[] = [];
	function visit(element: Element, inside: boolean, depth: number): boolean {
		const tag = element.localName;
		if (
			depth > 32 ||
			element.namespaceURI !== namespace ||
			!(
				(inside ? ["span", "br"] : ["div", "p"]).includes(tag) ||
				element === body
			) ||
			(tag !== "p" && timed(element)) ||
			(element.getAttribute("timeContainer") ?? "par") !== "par" ||
			[...element.attributes].some(
				(attr) => attr.localName === "backgroundImage",
			)
		)
			return false;
		if (tag === "br") {
			fragments.push("\n");
			return !element.hasChildNodes();
		}
		if (tag === "p") fragments = [];
		for (const child of element.childNodes) {
			if (child.nodeType === Node.ELEMENT_NODE) {
				if (!visit(child as Element, inside || tag === "p", depth + 1))
					return false;
			} else if (
				child.nodeType === Node.TEXT_NODE ||
				child.nodeType === Node.CDATA_SECTION_NODE
			) {
				const text = child.textContent ?? "";
				if (inside || tag === "p") {
					fragments.push(
						element.closest("[xml\\:space]")?.getAttribute("xml:space") ===
							"preserve"
							? text
							: text.replace(/[ \t\r\n]+/gu, " "),
					);
				} else if (text.trim()) return false;
			}
		}
		if (tag !== "p") return true;
		if (element.hasAttribute("dur") === element.hasAttribute("end"))
			return false;
		const from = ttmlMs(element.getAttribute("begin"), fps);
		const to = element.hasAttribute("dur")
			? from + ttmlMs(element.getAttribute("dur"), fps)
			: ttmlMs(element.getAttribute("end"), fps);
		return append(cues, from, to, fragments.join(""));
	}
	if (!visit(body, false, 0) || !cues.length)
		return cues.length >= maxCues ? { error: "limit" } : error;
	return { format: "TTML", cues };
}

function assMs(value?: string) {
	const match = /^(\d{1,5}):([0-5]\d):([0-5]\d)\.(\d\d)$/u.exec(
		value?.trim() ?? "",
	);
	return match
		? Number(match[1]) * 3600000 +
				Number(match[2]) * 60000 +
				Number(match[3]) * 1000 +
				Number(match[4]) * 10
		: NaN;
}

export function parseAss(lines: Iterable<string>): SubtitleResult {
	const cues: SubtitleCue[] = [];
	let line = 0;
	let events = false;
	let fields: string[] = [];
	for (const raw of lines) {
		line++;
		const error = { error: "syntax", line } as const;
		if (raw.length > maxCharacters * 2) return { error: "limit", line };
		if (/(?!\t)\p{Cc}|\uFEFF/u.test(raw)) return error;
		const value = raw.trim();
		if (!value || value.startsWith(";")) continue;
		if (/^\[[^\]]+\]$/u.test(value)) {
			events = value.toLowerCase() === "[events]";
			fields = [];
			continue;
		}
		if (!events) {
			if (
				/^timer\s*:/iu.test(value) &&
				!/^timer:\s*100(?:\.0+)?$/iu.test(value)
			)
				return error;
			if (/^dialogue:/iu.test(value)) return error;
			continue;
		}
		if (/^comment:/iu.test(value)) continue;
		if (/^format:/iu.test(value)) {
			fields = value
				.slice(7)
				.toLowerCase()
				.split(",")
				.map((field) => field.trim());
			if (
				!fields.includes("start") ||
				!fields.includes("end") ||
				fields.at(-1) !== "text" ||
				fields.some((field) => !field) ||
				fields.length !== new Set(fields).size
			)
				return error;
			continue;
		}
		if (!/^dialogue:/iu.test(value) || !fields.length) return error;
		if (cues.length >= maxCues) return { error: "limit", line };
		const row = value.slice(9).split(",");
		const literal = row.slice(fields.length - 1).join(",");
		// ASS drawing commands contain vector coordinates, not prose.
		if (/\\p[1-9]/iu.test(literal)) return error;
		const text = literal
			.replace(/\{[^{}]*\}/gu, "")
			.replace(/\\[nN]/gu, "\n")
			.replace(/\\h/gu, " ");
		if (
			!append(
				cues,
				assMs(row[fields.indexOf("start")]),
				assMs(row[fields.indexOf("end")]),
				text,
			)
		)
			return error;
	}
	return cues.length ? { format: "ASS", cues } : { error: "syntax" };
}
