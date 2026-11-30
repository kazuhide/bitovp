import { z } from "zod";
import {
	boundedConditionTree,
	conditionTreeLimits,
} from "./bounded-condition-tree";

const leafSchema = z.strictObject({
	attribute: z.string().min(1),
	operator: z.enum([
		"EQUAL",
		"NOT_EQUAL",
		"LESS_THAN",
		"LESS_THAN_OR_EQUAL",
		"GREATER_THAN",
		"GREATER_THAN_OR_EQUAL",
	]),
	value: z.string(),
});

export type StreamConditionLeaf = z.infer<typeof leafSchema>;
export type StreamCondition =
	| StreamConditionLeaf
	| { type: "AND" | "OR"; conditions: StreamCondition[] };

const node: z.ZodType<StreamCondition> = z.lazy(() =>
	z.union([
		leafSchema,
		z.strictObject({
			type: z.enum(["AND", "OR"]),
			conditions: z.array(node).min(1).max(conditionTreeLimits.children),
		}),
	]),
);
export const streamConditionSchema = boundedConditionTree(
	node,
	"Stream conditions",
);

export const audioStreamGuard: StreamConditionLeaf = {
	attribute: "AUDIOSTREAMCOUNT",
	operator: "GREATER_THAN",
	value: "0",
};
export function isAudioStreamGuard(
	value: StreamCondition | undefined,
): boolean {
	return (
		value !== undefined &&
		"attribute" in value &&
		value.attribute === audioStreamGuard.attribute &&
		value.operator === audioStreamGuard.operator &&
		value.value === audioStreamGuard.value
	);
}

export type StreamConditionMedia = "video" | "audio" | "subtitle";
type ValueFormat = "integer" | "decimal" | "fps" | "pid" | "boolean" | "text";
type Attribute = {
	key: string;
	media?: readonly StreamConditionMedia[];
	vodOnly?: boolean;
	format: ValueFormat;
};
export const streamAttributes = [
	{ key: "INPUTSTREAM", format: "boolean" },
	{ key: "STREAMCOUNT", format: "integer" },
	{ key: "VIDEOSTREAMCOUNT", format: "integer" },
	{ key: "AUDIOSTREAMCOUNT", format: "integer" },
	{ key: "DURATION", format: "decimal", vodOnly: true },
	{ key: "WIDTH", media: ["video"], format: "integer" },
	{ key: "HEIGHT", media: ["video"], format: "integer" },
	{
		key: "BITRATE",
		media: ["video", "audio"],
		vodOnly: true,
		format: "integer",
	},
	{ key: "FPS", media: ["video"], format: "fps" },
	{ key: "ASPECTRATIO", media: ["video"], format: "decimal" },
	{ key: "ROTATION", media: ["video"], format: "decimal" },
	{ key: "SAMPLERATE", media: ["audio"], format: "integer" },
	{ key: "LANGUAGE", media: ["audio", "subtitle"], format: "text" },
	{ key: "CHANNELFORMAT", media: ["audio"], format: "integer" },
	{ key: "CHANNELLAYOUT", media: ["audio"], format: "text" },
	{ key: "HEARINGIMPAIRED", media: ["subtitle"], format: "boolean" },
	{ key: "STREAMID", format: "pid" },
] as const satisfies readonly Attribute[];
export type StreamAttributeKey = (typeof streamAttributes)[number]["key"];
export function availableStreamAttributes(
	media: StreamConditionMedia,
	live: boolean,
) {
	return (
		streamAttributes as readonly (Attribute & { key: StreamAttributeKey })[]
	).filter(
		(a) => (!live || !a.vodOnly) && (!a.media || a.media.includes(media)),
	);
}
export const streamConditionOperators = leafSchema.shape.operator.options;
export function allowedStreamOperators(
	format: ValueFormat | undefined,
): readonly StreamConditionLeaf["operator"][] {
	return format === "boolean" ? ["EQUAL"] : streamConditionOperators;
}

export function validStreamValue(value: string, format: ValueFormat) {
	const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
	switch (format) {
		case "boolean":
			return value === "true" || value === "false";
		case "text":
			return value.trim().length > 0;
		case "integer":
			return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(Number(value));
		case "pid":
			return (
				/^(?:0[xX][\da-fA-F]+|\d+)$/.test(value) &&
				Number.isSafeInteger(Number(value))
			);
		case "decimal":
			return number.test(value) && Number.isFinite(Number(value));
		case "fps": {
			if (number.test(value)) return Number.isFinite(Number(value));
			const parts = /^(\d+)\/(\d+)$/.exec(value);
			return (
				!!parts &&
				Number(parts[2]) > 0 &&
				Number.isFinite(Number(parts[1]) / Number(parts[2])) &&
				Number.isFinite(Number(parts[2]))
			);
		}
	}
}

const complementaryOperator = {
	EQUAL: "NOT_EQUAL",
	NOT_EQUAL: "EQUAL",
	LESS_THAN: "GREATER_THAN_OR_EQUAL",
	LESS_THAN_OR_EQUAL: "GREATER_THAN",
	GREATER_THAN: "LESS_THAN_OR_EQUAL",
	GREATER_THAN_OR_EQUAL: "LESS_THAN",
} as const;

function integerBounds(
	operator: StreamConditionLeaf["operator"],
	value: number,
) {
	switch (operator) {
		case "EQUAL":
			return { lower: value, upper: value };
		case "LESS_THAN":
			return { lower: -Infinity, upper: value - 1 };
		case "LESS_THAN_OR_EQUAL":
			return { lower: -Infinity, upper: value };
		case "GREATER_THAN":
			return { lower: value + 1, upper: Infinity };
		case "GREATER_THAN_OR_EQUAL":
			return { lower: value, upper: Infinity };
		case "NOT_EQUAL":
			return { lower: -Infinity, upper: Infinity };
	}
}

type Conjunction = StreamConditionLeaf[];
const maxConditionAlternatives = 32;
const maxBranchLeafVisits = 20_000;

/** Enumerate the possible conjunctions of required predicates within a fixed budget. */
function conditionAlternatives(
	condition: StreamCondition,
): Conjunction[] | undefined {
	if (!("conditions" in condition)) return [[condition]];
	if (condition.conditions.length === 0) return undefined;
	const any = condition.type === "OR";
	let alternatives: Conjunction[] = any ? [] : [[]];
	for (const child of condition.conditions) {
		const branches = conditionAlternatives(child);
		if (!branches) return undefined;
		const size = any
			? alternatives.length + branches.length
			: alternatives.length * branches.length;
		if (size > maxConditionAlternatives) return undefined;
		alternatives = any
			? [...alternatives, ...branches]
			: alternatives.flatMap((prefix) =>
					branches.map((branch) => [...prefix, ...branch]),
				);
	}
	return alternatives;
}

function requiredLeaves(condition: StreamCondition): Conjunction {
	if (!("conditions" in condition)) return [condition];
	return condition.type === "AND"
		? condition.conditions.flatMap(requiredLeaves)
		: [];
}

type IntegerConstraints = {
	lower: number;
	upper: number;
	excluded: Set<number>;
};

function conjunctionCannotMatch(leaves: Conjunction): boolean {
	const integerConstraints = new Map<string, IntegerConstraints>();
	const otherComparisons = new Set<string>();
	for (const { attribute, operator, value } of leaves) {
		const format = streamAttributes.find(
			({ key }) => key === attribute,
		)?.format;
		if (
			!format ||
			!validStreamValue(value, format) ||
			!allowedStreamOperators(format).includes(operator)
		)
			continue;
		if (format === "integer" || format === "pid") {
			const current = integerConstraints.get(attribute) ?? {
				lower: -Infinity,
				upper: Infinity,
				excluded: new Set<number>(),
			};
			const number = Number(value);
			const { lower, upper } = integerBounds(operator, number);
			current.lower = Math.max(current.lower, lower);
			current.upper = Math.min(current.upper, upper);
			if (current.lower > current.upper) return true;
			if (operator === "NOT_EQUAL") current.excluded.add(number);
			integerConstraints.set(attribute, current);
			continue;
		}
		const opposite =
			format === "boolean"
				? [attribute, operator, value === "true" ? "false" : "true"]
				: [attribute, complementaryOperator[operator], value];
		if (otherComparisons.has(JSON.stringify(opposite))) return true;
		otherComparisons.add(JSON.stringify([attribute, operator, value]));
	}
	for (const { lower, upper, excluded } of integerConstraints.values()) {
		const count = upper - lower + 1;
		if (count > excluded.size) continue;
		const withinRange = [...excluded].filter(
			(value) => lower <= value && value <= upper,
		);
		if (withinRange.length === count) return true;
	}
	return false;
}

function integerEnvelope(
	condition: StreamCondition,
	attribute: string,
	format: "integer" | "pid",
): { lower: number; upper: number } {
	if ("conditions" in condition && condition.conditions.length > 0) {
		const bounds = condition.conditions.map((child) =>
			integerEnvelope(child, attribute, format),
		);
		const lower = bounds.map((range) => range.lower);
		const upper = bounds.map((range) => range.upper);
		return condition.type === "AND"
			? { lower: Math.max(...lower), upper: Math.min(...upper) }
			: { lower: Math.min(...lower), upper: Math.max(...upper) };
	}
	return "attribute" in condition &&
		condition.attribute === attribute &&
		validStreamValue(condition.value, format)
		? integerBounds(condition.operator, Number(condition.value))
		: { lower: -Infinity, upper: Infinity };
}

function separatedIntegerEnvelopes(
	left: StreamCondition,
	right: StreamCondition,
): boolean {
	return streamAttributes.some(({ key, format }) => {
		if (format !== "integer" && format !== "pid") return false;
		const a = integerEnvelope(left, key, format);
		const b = integerEnvelope(right, key, format);
		return Math.max(a.lower, b.lower) > Math.min(a.upper, b.upper);
	});
}

/** Proves two conditions cannot both hold when applied to the same input. */
export function streamConditionsAreExclusive(
	left: StreamCondition,
	right: StreamCondition,
): boolean {
	// Required conjuncts remain valid evidence even if the OR search is too large.
	if (
		conjunctionCannotMatch([
			...requiredLeaves(left),
			...requiredLeaves(right),
		]) ||
		separatedIntegerEnvelopes(left, right)
	)
		return true;
	const a = conditionAlternatives(left);
	const b = conditionAlternatives(right);
	if (!a || !b) return false;
	const totalLeaves = (branches: Conjunction[]) =>
		branches.reduce((total, branch) => total + branch.length, 0);
	if (
		totalLeaves(a) * b.length + totalLeaves(b) * a.length >
		maxBranchLeafVisits
	)
		return false;
	return a.every((branch) =>
		b.every((other) => conjunctionCannotMatch([...branch, ...other])),
	);
}

export function guardedAudioCondition(
	condition: StreamCondition | undefined,
): StreamCondition {
	if (!condition) return audioStreamGuard;
	if (
		isAudioStreamGuard(condition) ||
		("conditions" in condition &&
			condition.type === "AND" &&
			condition.conditions.some(isAudioStreamGuard))
	)
		return condition;
	return { type: "AND", conditions: [audioStreamGuard, condition] };
}
