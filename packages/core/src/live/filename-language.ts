type FilenameState = {
	transitions: { to: number; characters: string | null }[];
};
type RepeatedNumber = {
	positions: (string | null)[];
	count: number;
	thumbnailPosition: boolean;
	independent?: ReadonlySet<number>;
};
export type FilenameLanguage = {
	states: FilenameState[];
	end: number;
	literal?: string;
	repeatedNumber?: RepeatedNumber;
	repeatedResult?: ResultPiece[];
};
const DIGITS = "0123456789";
const HEX_DIGITS = `${DIGITS}abcdefABCDEF`;
const ALPHANUMERIC = `${DIGITS}ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`;
const UUID_LAYOUT = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
const perTitleDirectoryVariable = /\{(?:height|width|bitrate|uuid)\}/;
const leadingPerTitleDirectoryVariable = new RegExp(
	`^${perTitleDirectoryVariable.source}`,
);

const filenamePolicyVariable = /%([a-zA-Z]+)%/;
const randomFilenameVariable = /\{(?:segment_)?rand_chars(?::([^{}]*))?\}/;
const leadingFilenamePolicyVariable = new RegExp(
	`^${filenamePolicyVariable.source}`,
);
const leadingRandomFilenameVariable = new RegExp(
	`^${randomFilenameVariable.source}`,
);

export type FilenameTokens = {
	policyTokens: boolean;
	randomTokens: boolean;
	/** Thumbnail %number% denotes a position in seconds, e.g. 25_5. */
	thumbnailPosition?: boolean;
};
type OutputFilenameTokens = FilenameTokens & {
	perTitleDirectoryTokens?: boolean;
};
type FilenamePart = { value: string } & OutputFilenameTokens;

/** A bounded automaton with explicit token provenance for every path component. */
function filenameLanguage(
	parts: readonly FilenamePart[],
	opaqueResultIds = false,
): FilenameLanguage | undefined {
	const states: FilenameState[] = [{ transitions: [] }];
	let current = 0;
	const positions: (string | null)[] = [];
	let independent: Set<number> | undefined;
	let positionsOnly = true;
	let numberCount = 0;
	const append = (
		characters: string | null,
		repeat?: "segment" | "independent",
	) => {
		if (states.length >= 2048) return false;
		const next = states.length;
		states.push({ transitions: [] });
		states[current]?.transitions.push({ to: next, characters });
		if (repeat) states[next]?.transitions.push({ to: next, characters });
		if (repeat === "independent") {
			independent ??= new Set();
			independent.add(positions.length);
		}
		positions.push(repeat === "segment" ? null : characters);
		if (repeat === "segment") numberCount++;
		current = next;
		return true;
	};
	for (const {
		value: pattern,
		policyTokens,
		randomTokens,
		thumbnailPosition,
		perTitleDirectoryTokens,
	} of parts) {
		for (let at = 0; at < pattern.length; ) {
			const numeric = policyTokens
				? leadingFilenamePolicyVariable.exec(pattern.slice(at))
				: null;
			if (numeric) {
				// Unknown provider tokens may expand to any non-directory filename text.
				const segmentNumber = numeric[1] === "number";
				const start = current;
				if (segmentNumber && !thumbnailPosition) positionsOnly = false;
				if (
					!append(
						segmentNumber ? DIGITS : null,
						segmentNumber ? "segment" : "independent",
					)
				)
					return undefined;
				if (segmentNumber && thumbnailPosition) {
					// The direct digits loop admits integers. An alternative path
					// reads the whole seconds, '_', then enters the same terminal
					// loop on its first fractional digit. No empty or second fraction.
					if (states.length + 2 > 2048) return undefined;
					const whole = states.length;
					states[start]?.transitions.push({ to: whole, characters: DIGITS });
					states.push(
						{
							transitions: [
								{ to: whole, characters: DIGITS },
								{ to: whole + 1, characters: "_" },
							],
						},
						{ transitions: [{ to: current, characters: DIGITS }] },
					);
				}
				at += numeric[0].length;
				continue;
			}
			const directoryToken = perTitleDirectoryTokens
				? leadingPerTitleDirectoryVariable.exec(pattern.slice(at))
				: null;
			if (directoryToken) {
				if (directoryToken[0] === "{uuid}" && opaqueResultIds) {
					// Legacy QC listings also carry short provider result identifiers.
					if (!append(null, "independent")) return undefined;
				} else if (directoryToken[0] === "{uuid}") {
					// Per-Title UUIDs use the canonical hyphenated hexadecimal layout.
					for (const character of UUID_LAYOUT)
						if (!append(character === "x" ? HEX_DIGITS : character))
							return undefined;
				} else if (!append(DIGITS, "independent")) {
					return undefined;
				}
				at += directoryToken[0].length;
				continue;
			}
			const random = randomTokens
				? leadingRandomFilenameVariable.exec(pattern.slice(at))
				: null;
			if (random) {
				const length = random[1] === undefined ? 32 : Number(random[1]);
				if (
					(random[1] !== undefined && !/^[1-9]\d*$/.test(random[1])) ||
					!Number.isSafeInteger(length) ||
					length > 2048
				)
					return undefined;
				for (let i = 0; i < length; i++)
					if (!append(ALPHANUMERIC)) return undefined;
				at += random[0].length;
				continue;
			}
			if (!append(pattern[at] ?? "")) return undefined;
			at++;
		}
	}
	const language = { states, end: current };
	if (numberCount >= 2 && (!independent || positionsOnly)) {
		return {
			...language,
			repeatedNumber: {
				positions,
				count: numberCount,
				thumbnailPosition: positionsOnly,
				independent,
			},
		};
	}
	return !independent && positions.every((position) => position?.length === 1)
		? { ...language, literal: positions.join("") }
		: language;
}

const positionNumber = /^[0-9]+(?:_[0-9]+)?$/;

/** Other variable-length tokens can hide both the start and the width of
 * a repeated position. Bound each split and each comparison, without
 * recursion or regex backtracking across the provider's filename. */
function matchVariablePosition(
	positions: readonly (string | null)[],
	independent: ReadonlySet<number>,
	name: string,
): FilenameMembership {
	let budget = 50_000;
	const pending: [number, number, string?][] = [[0, 0]];
	for (let i = 0; i < pending.length; i++) {
		if (--budget < 0) return "UNVERIFIED";
		const state = pending[i];
		if (!state) continue;
		const [index, offset, bound] = state;
		const part = positions[index];
		if (part === undefined) {
			if (offset === name.length) return "MATCH";
			continue;
		}
		if (offset >= name.length) continue;
		if (independent.has(index) || part !== null) {
			const c = name.charAt(offset);
			if (part === null ? c === "/" : !part.includes(c)) continue;
			pending.push([index + 1, offset + 1, bound]);
			if (independent.has(index)) pending.push([index, offset + 1, bound]);
		} else if (bound !== undefined) {
			budget -= bound.length;
			if (budget < 0) return "UNVERIFIED";
			if (name.startsWith(bound, offset))
				pending.push([index + 1, offset + bound.length, bound]);
		} else {
			for (let end = offset + 1; end <= name.length; end++) {
				if (!"0123456789_".includes(name.charAt(end - 1))) break;
				budget -= end - offset;
				if (budget < 0) return "UNVERIFIED";
				const value = name.slice(offset, end);
				if (positionNumber.test(value)) pending.push([index + 1, end, value]);
			}
		}
	}
	return "NO_MATCH";
}

/** The length of the filename fixes the width of every repeated segment index.
 * Literal and random characters each occupy one position. */
function matchRepeatedNumber(
	pattern: RepeatedNumber,
	filename: string,
): FilenameMembership {
	const { positions, count, independent, thumbnailPosition } = pattern;
	if (independent)
		return matchVariablePosition(positions, independent, filename);
	if (filename.length > 50_000) return "UNVERIFIED";
	const width = (filename.length - (positions.length - count)) / count;
	if (width < 1 || !Number.isInteger(width)) return "NO_MATCH";
	let index: string | undefined;
	let offset = 0;
	for (const position of positions) {
		if (position !== null) {
			if (!position.includes(filename.charAt(offset))) return "NO_MATCH";
			offset++;
			continue;
		}
		const value = filename.slice(offset, offset + width);
		if (index === undefined) {
			if (thumbnailPosition ? !positionNumber.test(value) : /\D/.test(value))
				return "NO_MATCH";
			index = value;
		} else if (value !== index) return "NO_MATCH";
		offset += width;
	}
	return "MATCH";
}

/** Initialization segments may vary once per encoder start. */
export function isValidInitSegmentNameTemplate(template: string): boolean {
	if (template.length > 2047) return false;
	let expansionLength = template.length;
	const filename = template.replace(
		/\{rand_chars(?::([1-9]\d*))?\}/g,
		(token, requested: string | undefined) => {
			expansionLength += Number(requested ?? 32) - token.length;
			return "a";
		},
	);
	return (
		filename !== template &&
		/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(filename) &&
		!filename.includes("..") &&
		expansionLength <= 2047
	);
}

export type FilenameMembership = "MATCH" | "NO_MATCH" | "UNVERIFIED";

type ResultPiece = string | { variable: string };

function resultPieces(parts: readonly FilenamePart[], uuidOnly = false) {
	const pieces: ResultPiece[] = [];
	const variables = new Set<string>();
	let repeated = false;
	const pattern = uuidOnly
		? /\{uuid\}/g
		: new RegExp(perTitleDirectoryVariable.source, "g");
	for (const part of parts) {
		let offset = 0;
		if (part.perTitleDirectoryTokens) {
			for (const { 0: variable, index } of part.value.matchAll(pattern)) {
				if (index > offset) pieces.push(part.value.slice(offset, index));
				if (variables.has(variable)) repeated = true;
				variables.add(variable);
				pieces.push({ variable });
				offset = index + variable.length;
			}
		}
		if (offset < part.value.length) pieces.push(part.value.slice(offset));
	}
	return { pieces, repeated };
}

/** A result has one value per field even when fields are adjacent. Only a
 * previously unseen field recurses (at most four). Bound the work across all
 * possible splits rather than relying on regex backtracking for object keys. */
function matchResult(
	pieces: readonly ResultPiece[],
	key: string,
	mode: "opaque" | "resolved" | "diagnostic",
): FilenameMembership {
	const bindings = new Map<string, string>();
	let remaining = 50_000;
	function visit(index: number, offset: number): FilenameMembership {
		for (let i = index; i < pieces.length; i++) {
			const piece = pieces[i];
			if (!piece) continue;
			const resolved =
				typeof piece === "string"
					? piece
					: (bindings.get(piece.variable) ?? piece);
			if (typeof resolved === "string") {
				remaining -= resolved.length;
				if (remaining < 0) return "UNVERIFIED";
				if (!key.startsWith(resolved, offset)) return "NO_MATCH";
				offset += resolved.length;
				continue;
			}

			const { variable } = resolved;
			const next = pieces[i + 1];
			const diagnostic =
				mode === "diagnostic" && key.startsWith(variable, offset);
			for (let end = offset + 1; end <= key.length; end++) {
				if (--remaining < 0) return "UNVERIFIED";
				if (diagnostic) end = offset + variable.length;
				else {
					const c = key.charAt(end - 1);
					if (
						variable === "{uuid}"
							? c === "/" || (mode !== "opaque" && (c === "{" || c === "}"))
							: !DIGITS.includes(c)
					)
						break;
				}
				if (
					next === undefined
						? end === key.length
						: typeof next !== "string" || key[end] === next[0]
				) {
					remaining -= end - offset;
					if (remaining < 0) return "UNVERIFIED";
					bindings.set(variable, key.slice(offset, end));
					const result = visit(i + 1, end);
					bindings.delete(variable);
					if (result !== "NO_MATCH") return result;
				}
				if (diagnostic) break;
			}
			return "NO_MATCH";
		}
		return offset === key.length ? "MATCH" : "NO_MATCH";
	}
	return visit(0, 0);
}

/** The VOD verifier may need to diagnose a provider that wrote the literal
 * placeholder. Such a path is never proof of a resolved rendition. */
export function createResultDirectoryMatcher(
	path: string,
	mode: true | "uuid",
) {
	const { pieces } = resultPieces(
		[
			{
				value: path,
				policyTokens: false,
				randomTokens: false,
				perTitleDirectoryTokens: true,
			},
		],
		mode === "uuid",
	);
	return (directory: string, includeUnexpanded = false) =>
		matchResult(
			pieces,
			directory,
			includeUnexpanded ? "diagnostic" : "resolved",
		);
}

function matchFilename(
	language: FilenameLanguage | undefined,
	filename: string,
	prefix = false,
): FilenameMembership {
	if (!language) return "UNVERIFIED";
	if (language.repeatedNumber && !prefix)
		return matchRepeatedNumber(language.repeatedNumber, filename);
	let active = new Set([0]);
	let steps = 0;
	for (let at = 0; at < filename.length; at++) {
		const next = new Set<number>();
		const character = filename.charAt(at);
		for (const state of active) {
			for (const transition of language.states[state]?.transitions ?? []) {
				if (++steps > 50_000) return "UNVERIFIED";
				if (
					transition.characters === null
						? character !== "/"
						: transition.characters.includes(character)
				)
					next.add(transition.to);
			}
		}
		if (next.size === 0) return "NO_MATCH";
		active = next;
	}
	// Every state can reach the accepting state by consuming the remaining
	// literals and tokens, so a prefix needs only one surviving state.
	if (prefix) return "MATCH";
	if (!active.has(language.end)) return "NO_MATCH";
	return language.repeatedResult
		? matchResult(language.repeatedResult, filename, "opaque")
		: "MATCH";
}

/** Runtime evidence requires MATCH; unlike collision admission, unknown is not proof. */
export function createFilenameMatcher(
	pattern: string,
	options: FilenameTokens,
): (filename: string) => FilenameMembership {
	const language = filenameLanguage([{ value: pattern, ...options }]);
	return (filename) => matchFilename(language, filename);
}

/** Punctuation on its own never makes an object name dynamic. */
export function hasOutputVariable(text: string): boolean {
	return (
		perTitleDirectoryVariable.test(text) ||
		filenamePolicyVariable.test(text) ||
		randomFilenameVariable.test(text)
	);
}

/** Keep all literal path bytes before the first encoder variable. */
export function firstPerTitleDirectoryVariable(path: string): number {
	return path.search(perTitleDirectoryVariable);
}

export function hasPerTitleDirectoryVariable(path: string): boolean {
	return perTitleDirectoryVariable.test(path);
}

/** The QC reader also accepts legacy result identifiers. Any writer that can
 * produce an object matching that wider grammar can be mistaken for a mirror. */
function qcObjectLanguage(
	parts: readonly FilenamePart[],
): FilenameLanguage | undefined {
	const language = filenameLanguage(parts, true);
	// For other variable grammars, keep the wider collision approximation.
	if (
		!language ||
		parts.some(
			(p) =>
				(p.policyTokens && filenamePolicyVariable.test(p.value)) ||
				(p.randomTokens && randomFilenameVariable.test(p.value)),
		)
	)
		return language;
	const { pieces, repeated } = resultPieces(parts);
	return repeated ? { ...language, repeatedResult: pieces } : language;
}

/** Match only the encoder variables in a QC key. */
export function createPerTitleKeyMatcher(
	template: string,
): (key: string) => FilenameMembership {
	const language = qcObjectLanguage([
		{
			value: template,
			policyTokens: false,
			randomTokens: false,
			perTitleDirectoryTokens: true,
		},
	]);
	return (key) => matchFilename(language, key);
}

/** A literal raw prefix is possible only if an expansion accepts its bytes. */
export function perTitleDirectoryCouldStartWith(
	path: string,
	prefix: string,
): boolean {
	const language = filenameLanguage([
		{
			value: path,
			perTitleDirectoryTokens: true,
			policyTokens: false,
			randomTokens: false,
		},
	]);
	return matchFilename(language, prefix, true) !== "NO_MATCH";
}

export function filenameLanguagesOverlap(
	left: FilenameLanguage | undefined,
	right: FilenameLanguage | undefined,
	options?: { bindRepeatedNumber: boolean },
): boolean {
	// Resource bounds and unknown expansions must never certify disjoint writers.
	if (!left || !right) return true;
	if (left.repeatedResult && right.literal !== undefined)
		return matchFilename(left, right.literal) !== "NO_MATCH";
	if (right.repeatedResult && left.literal !== undefined)
		return matchFilename(right, left.literal) !== "NO_MATCH";
	if (options?.bindRepeatedNumber) {
		if (left.repeatedNumber && right.literal !== undefined)
			return (
				matchRepeatedNumber(left.repeatedNumber, right.literal) !== "NO_MATCH"
			);
		if (right.repeatedNumber && left.literal !== undefined)
			return (
				matchRepeatedNumber(right.repeatedNumber, left.literal) !== "NO_MATCH"
			);
	}
	// An intersection between variable patterns is a conservative approximation.
	const pending: [number, number][] = [[0, 0]];
	const seen = new Set<number>([0]);
	for (let at = 0; at < pending.length; at++) {
		const pair = pending[at];
		if (!pair) continue;
		const [a, b] = pair;
		if (a === left.end && b === right.end) return true;
		for (const x of left.states[a]?.transitions ?? []) {
			for (const y of right.states[b]?.transitions ?? []) {
				const common =
					x.characters === null
						? y.characters === null || [...y.characters].some((c) => c !== "/")
						: y.characters === null
							? [...x.characters].some((c) => c !== "/")
							: [...x.characters].some((c) => y.characters?.includes(c));
				if (!common) continue;
				const key = x.to * right.states.length + y.to;
				if (seen.has(key)) continue;
				if (seen.size >= 50_000) return true;
				seen.add(key);
				pending.push([x.to, y.to]);
			}
		}
	}
	return false;
}

/** Literal storage keys never expand provider filename tokens. */
export function literalFilenameLanguage(
	path: string,
): FilenameLanguage | undefined {
	return filenameLanguage([
		{ value: path, policyTokens: false, randomTokens: false },
	]);
}

/** Normalize a destination while retaining which components are filename templates. */
function outputFilenameParts(
	directory: string,
	filename: string,
	options: OutputFilenameTokens,
): FilenamePart[] {
	const { perTitleDirectoryTokens, ...filenameTokens } = options;
	const components: FilenamePart[] = [];
	for (const [value, tokens] of [
		[
			directory,
			{ policyTokens: false, randomTokens: false, perTitleDirectoryTokens },
		],
		[filename, filenameTokens],
	] as const) {
		for (const part of value.split("/")) {
			if (
				part === ".." &&
				components.length &&
				components.at(-1)?.value !== ".."
			)
				components.pop();
			else if (part && part !== ".")
				components.push({
					value: part,
					...tokens,
				});
		}
	}
	return components;
}

/** Join physical path components without discarding literal separators. */
function joinFilenameParts(parts: readonly FilenamePart[]) {
	return parts.flatMap((part, i) =>
		i
			? [{ value: "/", policyTokens: false, randomTokens: false }, part]
			: [part],
	);
}

export function filenamePartsLanguage(parts: readonly FilenamePart[]) {
	return filenameLanguage(joinFilenameParts(parts));
}

/** Compare a planned writer against what a QC lookup can actually select.
 * Other delivery and live paths keep their own canonical UUID grammar. */
export function qcOutputFilenameLanguage(
	directory: string,
	filename: string,
	options: OutputFilenameTokens,
): FilenameLanguage | undefined {
	return qcObjectLanguage(
		joinFilenameParts(outputFilenameParts(directory, filename, options)),
	);
}

export function outputFilenameLanguage(
	directory: string,
	filename: string,
	options: OutputFilenameTokens,
): FilenameLanguage | undefined {
	return filenamePartsLanguage(
		outputFilenameParts(directory, filename, options),
	);
}

type ResultComponent = { literals: string[]; tokens: string[] };
type VariableFacts = { exact?: string; first?: string; last?: string };
type ResultFacts = Map<string, VariableFacts>;

function resultComponent(part: FilenamePart): ResultComponent | undefined {
	if (
		(part.policyTokens && filenamePolicyVariable.test(part.value)) ||
		(part.randomTokens && randomFilenameVariable.test(part.value))
	)
		return undefined;
	if (!part.perTitleDirectoryTokens)
		return { literals: [part.value], tokens: [] };
	const capture = new RegExp(`(${perTitleDirectoryVariable.source})`, "g");
	const pieces = part.value.split(capture);
	return {
		literals: pieces.filter((_, index) => index % 2 === 0),
		tokens: pieces.filter((_, index) => index % 2 === 1),
	};
}

function substituteResultFacts(
	component: ResultComponent,
	facts: ResultFacts,
): ResultComponent {
	const literals: string[] = [];
	const tokens: string[] = [];
	let literal = component.literals[0] ?? "";
	for (const [index, token] of component.tokens.entries()) {
		const exact = facts.get(token)?.exact;
		if (exact === undefined) {
			literals.push(literal);
			tokens.push(token);
			literal = "";
		} else {
			literal += exact;
		}
		literal += component.literals[index + 1] ?? "";
	}
	literals.push(literal);
	return { literals, tokens };
}

function recordResultFact(
	facts: ResultFacts,
	token: string,
	field: keyof VariableFacts,
	value: string,
): boolean {
	if (value.length === 0 || (!token.endsWith("{uuid}") && /\D/.test(value)))
		return false;
	const previous = facts.get(token);
	if (previous?.[field] !== undefined && previous[field] !== value)
		return false;
	const updated = { ...previous, [field]: value };
	if (
		(updated.exact &&
			updated.first &&
			!updated.exact.startsWith(updated.first)) ||
		(updated.exact && updated.last && !updated.exact.endsWith(updated.last))
	)
		return false;
	facts.set(token, updated);
	return true;
}

function literalResultFact(
	component: ResultComponent,
	expected: string,
	facts: ResultFacts,
): boolean {
	const token = component.tokens[0];
	if (!token || component.tokens.some((part) => part !== token)) return true;
	const literalLength = component.literals.join("").length;
	const width = (expected.length - literalLength) / component.tokens.length;
	if (width < 1 || !Number.isInteger(width)) return false;
	const start = component.literals[0]?.length ?? 0;
	const value = expected.slice(start, start + width);
	return (
		component.literals.join(value) === expected &&
		recordResultFact(facts, token, "exact", value)
	);
}

function resultEdgesCanMatch(
	left: ResultComponent,
	right: ResultComponent,
	facts: ResultFacts,
	edge: "first" | "last",
): boolean {
	const fromStart = edge === "first";
	const index = fromStart ? 0 : -1;
	const a = left.literals.at(index) ?? "";
	const b = right.literals.at(index) ?? "";
	const [short, long, nextToken] =
		a.length <= b.length
			? [a, b, left.tokens.at(index)]
			: [b, a, right.tokens.at(index)];
	if (!(fromStart ? long.startsWith(short) : long.endsWith(short)))
		return false;
	if (short.length === long.length) return true;
	const position = fromStart ? short.length : long.length - 1 - short.length;
	return (
		nextToken !== undefined &&
		recordResultFact(facts, nextToken, edge, long.charAt(position))
	);
}

function resultComponentsCanMatch(
	left: ResultComponent,
	right: ResultComponent,
	facts: ResultFacts,
): boolean {
	const a = substituteResultFacts(left, facts);
	const b = substituteResultFacts(right, facts);
	if (a.tokens.length === 0 && b.tokens.length === 0)
		return a.literals[0] === b.literals[0];
	if (a.tokens.length === 0)
		return literalResultFact(b, a.literals[0] ?? "", facts);
	if (b.tokens.length === 0)
		return literalResultFact(a, b.literals[0] ?? "", facts);
	// Equal token counts contribute identical characters for a shared result.
	const tokensOf = (part: ResultComponent) => [...part.tokens].sort().join("");
	const literalsOf = (part: ResultComponent) =>
		part.literals.join("").split("").sort().join("");
	if (tokensOf(a) === tokensOf(b) && literalsOf(a) !== literalsOf(b))
		return false;
	return (
		resultEdgesCanMatch(a, b, facts, "first") &&
		resultEdgesCanMatch(a, b, facts, "last")
	);
}

export function outputFilenamePattern(
	directory: string,
	filename: string,
	options: OutputFilenameTokens,
) {
	const parts = outputFilenameParts(directory, filename, options);
	return {
		parts,
		language: filenamePartsLanguage(parts),
	};
}

export type OutputFilenamePattern = ReturnType<typeof outputFilenamePattern> & {
	/** Set only for a result directory owned by a known Per-Title template. */
	perTitleTemplate?: string;
};

function matchOnlyUnknownToken(
	tokens: readonly string[],
	matched: Set<string>,
) {
	const unbound = new Set(tokens.filter((token) => !matched.has(token)));
	if (unbound.size === 1) {
		// Equal component lengths and equal preceding fields fix both the width
		// and position of every occurrence of the one remaining field.
		for (const token of unbound) matched.add(token);
	}
}

function uuidHyphenOrdinals(component: ResultComponent): number[] {
	const ordinals: number[] = [];
	let hyphens = 0;
	for (const [index, token] of component.tokens.entries()) {
		hyphens += component.literals[index]?.match(/-/g)?.length ?? 0;
		if (token === "{uuid}") {
			ordinals.push(hyphens);
			hyphens += 4;
		}
	}
	return ordinals;
}

function identifiesSameResult(
	left: ResultComponent,
	right: ResultComponent,
): boolean {
	// Decimal tokens contain no hyphens. The first of a canonical UUID's four
	// hyphens is at offset eight. Equal component bytes align each hyphen ordinal,
	// so a shared first-hyphen ordinal aligns the entire 36-character UUID.
	const rightOrdinals = new Set(uuidHyphenOrdinals(right));
	return uuidHyphenOrdinals(left).some((ordinal) => rightOrdinals.has(ordinal));
}

function matchNumericComponentTokens(
	left: ResultComponent,
	right: ResultComponent,
	matched: Set<string>,
) {
	const { tokens, literals } = left;
	if (
		tokens.includes("{uuid}") ||
		tokens.length !== right.tokens.length ||
		tokens.some((token, index) => token !== right.tokens[index]) ||
		literals.some((literal, index) => literal !== right.literals[index])
	)
		return;

	// Equal non-digit separators isolate numeric runs. Adjacent numeric fields
	// in a run stay independent unless all but one are already known to match.
	let start = 0;
	for (let end = 1; end <= tokens.length; end++) {
		if (end === tokens.length || /\D/.test(literals[end] ?? "")) {
			matchOnlyUnknownToken(tokens.slice(start, end), matched);
			start = end;
		}
	}
}

export function outputFilenamePatternsOverlap(
	left: OutputFilenamePattern,
	right: OutputFilenamePattern,
	knownSameResult: boolean,
): boolean {
	const bindNumber = { bindRepeatedNumber: true };
	if (!left.language || !right.language) return true;
	if (!filenameLanguagesOverlap(left.language, right.language, bindNumber))
		return false;

	const directoryPairs = new Map<number, [ResultComponent, ResultComponent]>();
	for (const [index, part] of left.parts.entries()) {
		const other = right.parts[index];
		if (!other) continue;
		const a = resultComponent(part);
		const b = resultComponent(other);
		if (a && b && a.tokens.length + b.tokens.length > 0)
			directoryPairs.set(index, [a, b]);
	}
	if (directoryPairs.size === 0) return true;
	const alignedResultId = [...directoryPairs.values()].some(([a, b]) =>
		identifiesSameResult(a, b),
	);
	// C4 uses the generated result UUID as a directory discriminator. Distinct
	// templates cannot own the same result. Require alignment: a UUID token
	// can otherwise coincide with a literal UUID in the other writer's key.
	if (
		alignedResultId &&
		left.perTitleTemplate !== undefined &&
		right.perTitleTemplate !== undefined &&
		left.perTitleTemplate !== right.perTitleTemplate
	)
		return false;
	const sameResult = knownSameResult || alignedResultId;
	const matchedTokens = new Set<string>();
	// Matching layouts can make up to three numeric fields known, including
	// when matching one field makes an adjacent run unambiguous.
	for (let pass = 0; pass < 3 && !sameResult; pass++) {
		const before = matchedTokens.size;
		for (const [a, b] of directoryPairs.values())
			matchNumericComponentTokens(a, b, matchedTokens);
		if (matchedTokens.size === before) break;
	}

	const forWriter = (
		part: ResultComponent,
		writer: "left" | "right",
	): ResultComponent =>
		sameResult
			? part
			: {
					...part,
					tokens: part.tokens.map((token) =>
						matchedTokens.has(token) ? token : `${writer}:${token}`,
					),
				};
	const constraints = [...directoryPairs.values()].map(
		([a, b]) => [forWriter(a, "left"), forWriter(b, "right")] as const,
	);
	const facts: ResultFacts = new Map();
	// Distinct results can each establish up to four independent token values.
	const exactCount = () =>
		[...facts.values()].filter(({ exact }) => exact !== undefined).length;
	for (let pass = 0; pass <= 8; pass++) {
		const before = exactCount();
		for (const [a, b] of constraints)
			if (!resultComponentsCanMatch(a, b, facts)) return false;
		if (exactCount() === before) break;
	}
	// Each removed pair contains only literals or result variables, which are
	// independent of filename tokens. Retain all components with filename
	// tokens so a segment index is still shared even across nested folders.
	const remaining = (pattern: OutputFilenamePattern) =>
		filenamePartsLanguage(
			pattern.parts.filter((_, index) => !directoryPairs.has(index)),
		);
	return filenameLanguagesOverlap(
		remaining(left),
		remaining(right),
		bindNumber,
	);
}
