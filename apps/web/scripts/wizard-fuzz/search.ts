import { createHash } from "node:crypto";
import { CoverageHistory } from "./coverage";

export const TARGETS = [
	"vod-draft",
	"live-draft",
	"vod-plan",
	"live-plan",
] as const;
export const MAX_INPUT_LENGTH = 128_128;
export const MAX_CORPUS_PER_TARGET = 128;
export type Target = (typeof TARGETS)[number];
export type Input = { target: Target; raw: string };
type Verify = (input: Input) => void;
type Random = (limit: number) => number;

export function failureKey(input: Input, verify: Verify): string | undefined {
	try {
		verify(input);
	} catch (error) {
		return error instanceof Error
			? `${error.name}: ${error.message}`
			: `Non-Error thrown: ${String(error)}`;
	}
}

export function digest(input: Input): string {
	return createHash("sha256")
		.update(input.target)
		.update("\0")
		.update(input.raw, "utf16le")
		.digest("hex");
}

function seededRandom(seed: number): Random {
	let state = seed >>> 0 || 0x9e3779b9;
	return (limit) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % limit;
	};
}

function pick<T>(values: readonly T[], random: Random): T {
	const value = values[random(values.length)];
	if (value === undefined)
		throw new Error("Cannot choose an empty mutation pool");
	return value;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Parent = Json[] | { [key: string]: Json };
type Entry = { parent: Parent; key: string; value: Json };

function entries(value: Json, limit = 2048): Entry[] {
	const found: Entry[] = [];
	const stack: Json[] = [value];
	while (stack.length > 0 && found.length < limit) {
		const parent = stack.pop();
		if (parent === null || typeof parent !== "object") continue;
		for (const [key, value] of Object.entries(parent)) {
			found.push({ parent, key, value });
			if (value !== null && typeof value === "object") stack.push(value);
			if (found.length >= limit) break;
		}
	}
	return found;
}

function replacement(value: Json, random: Random): Json {
	if (typeof value === "number" && random(2) === 0)
		return value + pick([-100, -1, -0.125, 0.125, 1, 100], random);
	return pick(
		[null, false, true, 0, -1, 0.125, 54_001, "", "invalid", [], {}],
		random,
	);
}

export function mutate(input: Input, random: Random): Input {
	const { raw } = input;
	if (random(10) === 0) {
		const offset = random(raw.length + 1);
		return { ...input, raw: raw.slice(0, offset) + raw.slice(offset + 1) };
	}
	let json: Json;
	try {
		json = JSON.parse(raw);
	} catch {
		return { ...input, raw: raw.slice(0, random(raw.length + 1)) };
	}
	const fields = entries(json);
	if (fields.length === 0)
		return { ...input, raw: JSON.stringify(replacement(json, random)) };
	const { parent, key, value } = pick(fields, random);
	switch (random(8)) {
		case 0:
			if (Array.isArray(parent)) parent.splice(Number(key), 1);
			else delete parent[key];
			break;
		case 1:
			if (Array.isArray(parent)) parent.splice(Number(key), 0, value);
			else if (Array.isArray(value)) value.reverse();
			break;
		case 2:
		case 3: {
			// A compatible value often survives parsing and reaches cross-field
			// checks, for example when another valid stream key is reused.
			const peer = pick(fields, random).value;
			const next =
				typeof peer !== "object" && typeof peer === typeof value
					? peer
					: replacement(value, random);
			if (Array.isArray(parent)) parent[Number(key)] = next;
			else parent[key] = next;
			break;
		}
		default: {
			const next = replacement(value, random);
			if (Array.isArray(parent)) parent[Number(key)] = next;
			else parent[key] = next;
		}
	}
	try {
		const serialized = JSON.stringify(json);
		return serialized.length <= MAX_INPUT_LENGTH
			? { ...input, raw: serialized }
			: input;
	} catch {
		return input;
	}
}

function* reductions(raw: string): Generator<string> {
	// Prefer structural deletion. Byte chunks also reduce incomplete JSON.
	let json: Json;
	try {
		json = JSON.parse(raw);
		yield JSON.stringify(json);
		for (const { parent, key, value } of entries(json, 64)) {
			if (Array.isArray(parent)) {
				parent.splice(Number(key), 1);
				yield JSON.stringify(json);
				parent.splice(Number(key), 0, value);
			} else {
				delete parent[key];
				yield JSON.stringify(json);
				parent[key] = value;
			}
		}
	} catch {
		// Fall through to byte deletion for a malformed document.
	}
	for (
		let width = Math.ceil(raw.length / 2);
		width > 0;
		width = Math.floor(width / 2)
	) {
		for (let start = 0; start < raw.length; start += width)
			yield raw.slice(0, start) + raw.slice(start + width);
	}
}

export function minimize(
	input: Input,
	expectedFailure: string,
	verify: Verify,
	maxTrials: number,
	deadline = Number.POSITIVE_INFINITY,
): Input {
	let current = input;
	let trials = 0;
	while (trials < maxTrials && performance.now() < deadline) {
		let reduced = false;
		for (const raw of reductions(current.raw)) {
			if (raw.length >= current.raw.length) continue;
			if (trials >= maxTrials || performance.now() >= deadline) return current;
			trials++;
			const next = { ...current, raw };
			if (failureKey(next, verify) !== expectedFailure) continue;
			current = next;
			reduced = true;
			break;
		}
		if (!reduced) break;
	}
	return current;
}

type CorpusEntry = { input: Input; newOffsets: number };
type Counters = {
	evaluated: number;
	guided: number;
	retained: number;
	coveredOffsets: number;
	newBeyondCapacity: number;
};
export type SearchResult = {
	corpus: CorpusEntry[];
	fail?: { input: Input; key: string };
	attemptedMutations: number;
	targets: Record<Target, Counters>;
};

export async function search({
	seeds,
	verify,
	measure,
	seed,
	runs,
	deadline,
}: {
	seeds: readonly Input[];
	verify: Verify;
	measure: () =>
		| Parameters<CoverageHistory["observe"]>[0]
		| Promise<Parameters<CoverageHistory["observe"]>[0]>;
	seed: number;
	runs: number;
	deadline: number;
}): Promise<SearchResult> {
	const random = seededRandom(seed);
	const corpus: CorpusEntry[] = [];
	const seen = new Set<string>();
	const groups = TARGETS.map((target) => ({
		target,
		seeds: seeds.filter((input) => input.target === target),
		retained: [] as Input[],
		history: new CoverageHistory(),
		evaluated: 0,
		guided: 0,
		newBeyondCapacity: 0,
	}));
	let attemptedMutations = 0;
	let fail: SearchResult["fail"];
	for (const group of groups) {
		if (!group.seeds.length)
			throw new Error(`Missing seed for ${group.target}`);
	}
	type Group = (typeof groups)[number];
	async function evaluate(group: Group, input: Input, guided: boolean) {
		const id = digest(input);
		if (seen.has(id)) return;
		seen.add(id);
		group.evaluated++;
		if (guided) group.guided++;
		const error = failureKey(input, verify);
		const newOffsets = group.history.observe(await measure());
		if (error) {
			fail = { input, key: error };
		} else if (newOffsets > 0) {
			if (group.retained.length === MAX_CORPUS_PER_TARGET) {
				group.newBeyondCapacity++;
			} else {
				group.retained.push(input);
				corpus.push({ input, newOffsets });
			}
		}
	}
	for (const group of groups) {
		for (const input of group.seeds) {
			if (fail || performance.now() >= deadline) break;
			await evaluate(group, input, false);
		}
	}
	while (!fail && attemptedMutations < runs && performance.now() < deadline) {
		const group = groups[attemptedMutations % groups.length];
		if (!group) throw new Error("Missing fuzz target");
		attemptedMutations++;
		const guided = group.retained.length > 0 && random(4) !== 0;
		const parent = pick(guided ? group.retained : group.seeds, random);
		await evaluate(group, mutate(parent, random), guided);
	}
	return {
		corpus,
		fail,
		attemptedMutations,
		targets: Object.fromEntries(
			groups.map(
				({
					target,
					evaluated,
					guided,
					history,
					retained,
					newBeyondCapacity,
				}) => [
					target,
					{
						evaluated,
						guided,
						coveredOffsets: history.coveredOffsets,
						retained: retained.length,
						newBeyondCapacity,
					},
				],
			),
		) as Record<Target, Counters>,
	};
}
