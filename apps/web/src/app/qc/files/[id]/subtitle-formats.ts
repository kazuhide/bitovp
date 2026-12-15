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

// Keep TTML times as exact fractions of a millisecond until the cue
// boundary is known. A duration shares the start's fractional offset.
type Milliseconds = { numerator: bigint; denominator: bigint };

function add(a: Milliseconds, b: Milliseconds): Milliseconds {
	return {
		numerator: a.numerator * b.denominator + b.numerator * a.denominator,
		denominator: a.denominator * b.denominator,
	};
}
function roundedMs({ numerator, denominator }: Milliseconds) {
	return Number((2n * numerator + denominator) / (2n * denominator));
}
function ttmlMs(
	value: string | null,
	frame: Milliseconds,
): Milliseconds | null {
	// Bound integer arithmetic on untrusted XML attributes.
	if (!value || value.length > 128) return null;
	const offset = /^(\d+)(?:\.(\d+))?(ms|s|m|h|f)$/u.exec(value);
	if (offset) {
		const unit = { ms: 1n, s: 1000n, m: 60000n, h: 3600000n };
		const scale =
			offset[3] === "f"
				? frame
				: { numerator: unit[offset[3] as keyof typeof unit], denominator: 1n };
		const fraction = offset[2] ?? "";
		return {
			numerator: BigInt((offset[1] ?? "0") + fraction) * scale.numerator,
			denominator: 10n ** BigInt(fraction.length) * scale.denominator,
		};
	}
	const clock = /^(\d{2,}):([0-5]\d):([0-5]\d)(?:\.(\d+)|:(\d{2,3}))?$/u.exec(
		value,
	);
	if (!clock) return null;
	const frames = BigInt(clock[5] ?? "0");
	if (frames * frame.numerator >= 1000n * frame.denominator) return null;
	const seconds =
		BigInt(clock[1] ?? "0") * 3600n +
		BigInt(clock[2] ?? "0") * 60n +
		BigInt(clock[3] ?? "0");
	const fraction = clock[4] ?? "";
	return add(
		{ numerator: seconds * 1000n, denominator: 1n },
		clock[5] !== undefined
			? { numerator: frames * frame.numerator, denominator: frame.denominator }
			: {
					numerator: BigInt(fraction || "0") * 1000n,
					denominator: 10n ** BigInt(fraction.length),
				},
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
	const frame = {
		numerator: 1000n * BigInt(multiplier[2] ?? "0"),
		denominator: BigInt(rate) * BigInt(multiplier[1] ?? "0"),
	};
	if (
		frame.numerator > 1000n * frame.denominator ||
		240n * frame.numerator < 1000n * frame.denominator
	)
		return error;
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
		const from = ttmlMs(element.getAttribute("begin"), frame);
		const relative = element.hasAttribute("dur");
		const stop = ttmlMs(element.getAttribute(relative ? "dur" : "end"), frame);
		if (!from || !stop) return false;
		return append(
			cues,
			roundedMs(from),
			roundedMs(relative ? add(from, stop) : stop),
			fragments.join(""),
		);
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
