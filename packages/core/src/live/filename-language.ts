type FilenameState = {
	transitions: { to: number; characters: string | null }[];
};
type RepeatedNumber = { literals: string[]; literalLength: number };
export type FilenameLanguage = {
	states: FilenameState[];
	end: number;
	literal?: string;
	repeatedNumber?: RepeatedNumber;
};
const DIGITS = "0123456789";
const ALPHANUMERIC = `${DIGITS}ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`;

export type FilenameTokens = { policyTokens: boolean; randomTokens: boolean };

/** A bounded automaton with explicit token provenance for every path component. */
function filenameLanguage(
	parts: readonly ({ value: string } & FilenameTokens)[],
): FilenameLanguage | undefined {
	const states: FilenameState[] = [{ transitions: [] }];
	let current = 0;
	const literals: string[] = [];
	let literal = "";
	let onlyLiteralOrNumber = true;
	const append = (characters: string | null, repeat = false) => {
		if (states.length >= 2048) return false;
		const next = states.length;
		states.push({ transitions: [] });
		states[current]?.transitions.push({ to: next, characters });
		if (repeat) states[next]?.transitions.push({ to: next, characters });
		current = next;
		return true;
	};
	for (const { value: pattern, policyTokens, randomTokens } of parts) {
		for (let at = 0; at < pattern.length; ) {
			const numeric = policyTokens
				? /^%([a-zA-Z]+)%/.exec(pattern.slice(at))
				: null;
			if (numeric) {
				// Unknown provider tokens may expand to any non-directory filename text.
				const characters = numeric[1] === "number" ? DIGITS : null;
				if (characters === null) onlyLiteralOrNumber = false;
				else if (onlyLiteralOrNumber) {
					literals.push(literal);
					literal = "";
				}
				if (!append(characters, true)) return undefined;
				at += numeric[0].length;
				continue;
			}
			const random = randomTokens
				? /^\{(?:segment_)?rand_chars(?::([^{}]*))?\}/.exec(pattern.slice(at))
				: null;
			if (random) {
				onlyLiteralOrNumber = false;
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
			const character = pattern[at] ?? "";
			if (!append(character)) return undefined;
			if (onlyLiteralOrNumber) literal += character;
			at++;
		}
	}
	const language = { states, end: current };
	if (!onlyLiteralOrNumber) return language;
	if (literals.length === 0) return { ...language, literal };
	if (literals.length === 1) return language;
	literals.push(literal);
	return {
		...language,
		repeatedNumber: {
			literals,
			literalLength: literals.reduce((length, text) => length + text.length, 0),
		},
	};
}

/** Every occurrence of %number% in a segment filename refers to the same index. */
function matchesRepeatedNumber(
	pattern: RepeatedNumber,
	filename: string,
): boolean {
	const { literals, literalLength } = pattern;
	const width = (filename.length - literalLength) / (literals.length - 1);
	if (width < 1 || !Number.isInteger(width)) return false;
	const start = literals[0]?.length ?? 0;
	const number = filename.slice(start, start + width);
	return !/\D/.test(number) && literals.join(number) === filename;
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

/** Runtime evidence requires MATCH; unlike collision admission, unknown is not proof. */
export function createFilenameMatcher(
	pattern: string,
	options: FilenameTokens,
): (filename: string) => FilenameMembership {
	const language = filenameLanguage([
		{
			value: pattern,
			...options,
		},
	]);
	return (filename) => {
		if (!language) return "UNVERIFIED";
		if (language.repeatedNumber)
			return matchesRepeatedNumber(language.repeatedNumber, filename)
				? "MATCH"
				: "NO_MATCH";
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
		return active.has(language.end) ? "MATCH" : "NO_MATCH";
	};
}

export function filenameLanguagesOverlap(
	left: FilenameLanguage | undefined,
	right: FilenameLanguage | undefined,
	options?: { bindRepeatedNumber: boolean },
): boolean {
	// Resource bounds and unknown expansions must never certify disjoint writers.
	if (!left || !right) return true;
	if (options?.bindRepeatedNumber) {
		if (left.repeatedNumber && right.literal !== undefined)
			return matchesRepeatedNumber(left.repeatedNumber, right.literal);
		if (right.repeatedNumber && left.literal !== undefined)
			return matchesRepeatedNumber(right.repeatedNumber, left.literal);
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
export function outputFilenameLanguage(
	directory: string,
	filename: string,
	options: FilenameTokens,
): FilenameLanguage | undefined {
	const components: ({ value: string } & FilenameTokens)[] = [];
	for (const [value, tokens] of [
		[directory, { policyTokens: false, randomTokens: false }],
		[filename, options],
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
	return filenameLanguage(
		components.flatMap((part, i) =>
			i
				? [{ value: "/", policyTokens: false, randomTokens: false }, part]
				: [part],
		),
	);
}
