import { describe, expect, it } from "vitest";
import { checkStreamConditions } from "./stream-condition-validation";
import {
	type StreamCondition,
	streamConditionSchema,
	streamConditionsAreExclusive,
} from "./stream-conditions";

const cmp = { attribute: "WIDTH", operator: "EQUAL", value: "1920" } as const;
const group = (conditions: StreamCondition[]): StreamCondition => ({
	type: "AND",
	conditions,
});
describe("stream condition validation", () => {
	it("bounds expert JSON before recursion and accepts the documented boundary", () => {
		let nested: StreamCondition = cmp;
		for (let i = 0; i < 8; i++) nested = group([nested]);
		expect(streamConditionSchema.safeParse(nested).success).toBe(true);
		expect(streamConditionSchema.safeParse(group([nested])).success).toBe(
			false,
		);
		expect(streamConditionSchema.safeParse(group([])).success).toBe(false);
		expect(
			streamConditionSchema.safeParse(group(Array(33).fill(cmp))).success,
		).toBe(false);
		const block = group(Array(32).fill(cmp));
		expect(
			streamConditionSchema.safeParse(group([block, block, block, block]))
				.success,
		).toBe(false);
		expect(
			streamConditionSchema.safeParse({
				...cmp,
				type: "AND",
				conditions: [cmp],
			}).success,
		).toBe(false);
		expect(
			streamConditionSchema.safeParse({ type: "NOT", conditions: [cmp] })
				.success,
		).toBe(false);
	});
	it.each([
		["H264", "FPS", "24000/1001", true, true],
		["H264", "FPS", "10/0", true, false],
		["H264", "BITRATE", "100000", false, true],
		["H264", "BITRATE", "100000", true, false],
		["AAC", "STREAMID", "0x101", true, true],
		["AAC", "STREAMID", "0xz", false, false],
		["AAC", "SAMPLERATE", "48.2", true, false],
		["AAC", "WIDTH", "1080", false, false],
		["WEBVTT", "HEARINGIMPAIRED", "false", false, true],
		["AAC", "HEARINGIMPAIRED", "true", false, false],
		["AAC", "DURATION", "25.5", false, true],
		["H264", "DURATION", "9", true, false],
		["H264", "INPUTSTREAM", "yes", true, false],
		["IMSC", "LANGUAGE", "und", false, true],
	] as const)("checks %s %s %s with live=%s", (codec, attribute, value, live, ok) => {
		const issues = checkStreamConditions(
			[{ codec, conditions: group([{ attribute, value, operator: "EQUAL" }]) }],
			live,
		);
		expect(issues.filter((i) => i.level === "error")).toHaveLength(ok ? 0 : 1);
		if (!ok)
			expect(issues[0]?.path).toBe("renditions[0].conditions.conditions[0]");
	});
	it("retains a legacy custom comparison and identifies unsupported boolean comparisons", () => {
		expect(
			checkStreamConditions(
				[
					{
						codec: "H264",
						conditions: { ...cmp, attribute: "FUTURE_ATTRIBUTE" },
					},
				],
				false,
			)[0]?.level,
		).toBe("warning");
		expect(
			checkStreamConditions(
				[
					{
						codec: "AAC",
						conditions: {
							attribute: "INPUTSTREAM",
							operator: "NOT_EQUAL",
							value: "false",
						},
					},
				],
				false,
			)[0]?.level,
		).toBe("error");
	});
});

it("agrees with a bounded input grid for both orders of AND and OR predicates", () => {
	const comparisons = (attribute: "HEIGHT" | "WIDTH") =>
		[10, 11].flatMap((value) =>
			(["LESS_THAN", "GREATER_THAN_OR_EQUAL"] as const).map((operator) => ({
				attribute,
				operator,
				value: String(value),
			})),
		);
	const heightTests = comparisons("HEIGHT");
	const widthTests = comparisons("WIDTH");
	const conditions: StreamCondition[] = [
		...heightTests,
		...widthTests,
		...heightTests.flatMap((height) =>
			widthTests.flatMap((width) =>
				(["AND", "OR"] as const).map((type) => ({
					type,
					conditions: [height, width],
				})),
			),
		),
	];
	const evaluates = (
		condition: StreamCondition,
		input: { HEIGHT: number; WIDTH: number },
	): boolean => {
		if ("conditions" in condition) {
			const values = condition.conditions.map((child) =>
				evaluates(child, input),
			);
			return condition.type === "AND"
				? values.every(Boolean)
				: values.some(Boolean);
		}
		const value = condition.attribute === "HEIGHT" ? input.HEIGHT : input.WIDTH;
		return condition.operator === "LESS_THAN"
			? value < Number(condition.value)
			: value >= Number(condition.value);
	};
	// 9, 10, and 11 cover every region around the two possible thresholds.
	const inputs = [9, 10, 11].flatMap((HEIGHT) =>
		[9, 10, 11].map((WIDTH) => ({ HEIGHT, WIDTH })),
	);
	for (const left of conditions) {
		for (const right of conditions) {
			const overlap = inputs.some(
				(input) => evaluates(left, input) && evaluates(right, input),
			);
			expect(streamConditionsAreExclusive(left, right)).toBe(!overlap);
		}
	}
});

it("keeps a proof with too many alternatives undecided in both orders", () => {
	const excluded = {
		attribute: "HEIGHT",
		operator: "EQUAL",
		value: "1080",
	} as const;
	const and: StreamCondition = {
		type: "AND",
		conditions: Array.from({ length: 6 }, (_, index) => ({
			type: "OR",
			conditions: [
				{ ...excluded, value: String(1070 + index) },
				{ ...excluded, value: String(1090 + index) },
			],
		})),
	};
	expect(streamConditionSchema.safeParse(and).success).toBe(true);
	expect(streamConditionsAreExclusive(and, excluded)).toBe(false);
	expect(streamConditionsAreExclusive(excluded, and)).toBe(false);
});

it("uses separated integer ranges when their branch comparison exceeds the budget", () => {
	const heights = (start: number): StreamCondition => ({
		type: "OR",
		conditions: Array.from({ length: 32 }, (_, offset) => ({
			attribute: "HEIGHT",
			operator: "EQUAL",
			value: String(start + offset),
		})),
	});
	const withWidths = (start: number): StreamCondition => ({
		type: "AND",
		conditions: [
			heights(start),
			...Array.from(
				{ length: 18 },
				(_, offset): StreamCondition => ({
					attribute: "WIDTH",
					operator: "GREATER_THAN_OR_EQUAL",
					value: String(600 + offset),
				}),
			),
		],
	});
	const small = heights(720);
	const large = withWidths(1080);
	expect(streamConditionSchema.safeParse(large).success).toBe(true);
	expect(streamConditionsAreExclusive(small, large)).toBe(true);
	expect(streamConditionsAreExclusive(large, small)).toBe(true);
	expect(streamConditionsAreExclusive(small, withWidths(751))).toBe(false);
	expect(streamConditionsAreExclusive(withWidths(751), small)).toBe(false);
});

it("proves a required constraint before enumerating a large conjunction", () => {
	const below = {
		attribute: "HEIGHT",
		operator: "LESS_THAN",
		value: "1080",
	} as const;
	const above = { ...below, operator: "GREATER_THAN_OR_EQUAL" } as const;
	const narrower = {
		attribute: "WIDTH",
		operator: "LESS_THAN",
		value: "1920",
	} as const;
	const wide = { ...narrower, operator: "GREATER_THAN_OR_EQUAL" } as const;
	const choices = Array.from(
		{ length: 6 },
		(): StreamCondition => ({
			type: "OR",
			conditions: [narrower, wide],
		}),
	);
	for (const required of [
		[below, ...choices],
		[...choices, below],
	]) {
		const left: StreamCondition = { type: "AND", conditions: required };
		expect(streamConditionSchema.safeParse(left).success).toBe(true);
		expect(streamConditionsAreExclusive(left, above)).toBe(true);
		expect(streamConditionsAreExclusive(above, left)).toBe(true);
		expect(
			streamConditionsAreExclusive(left, { ...above, value: "1079" }),
		).toBe(false);
	}
});

it("agrees with an integer input oracle for pairs of ranges and equality constraints", () => {
	const leaves = [10, 11].flatMap((value) =>
		(
			[
				"EQUAL",
				"NOT_EQUAL",
				"LESS_THAN_OR_EQUAL",
				"GREATER_THAN_OR_EQUAL",
			] as const
		).map((operator) => ({
			attribute: "HEIGHT",
			operator,
			value: String(value),
		})),
	);
	const conditions: StreamCondition[] = [
		...leaves,
		...leaves.flatMap((a) =>
			leaves.map((b) => ({
				type: "AND" as const,
				conditions: [a, b],
			})),
		),
	];
	const evaluate = (condition: StreamCondition, height: number): boolean => {
		if ("conditions" in condition)
			return condition.conditions.every((leaf) => evaluate(leaf, height));
		const value = Number(condition.value);
		switch (condition.operator) {
			case "EQUAL":
				return height === value;
			case "NOT_EQUAL":
				return height !== value;
			case "GREATER_THAN_OR_EQUAL":
				return height >= value;
			case "LESS_THAN_OR_EQUAL":
				return height <= value;
			default:
				throw new Error("Unexpected operator in fixture");
		}
	};
	for (const left of conditions) {
		for (const right of conditions) {
			const overlap = [9, 10, 11, 12].some(
				(height) => evaluate(left, height) && evaluate(right, height),
			);
			expect(streamConditionsAreExclusive(left, right)).toBe(!overlap);
		}
	}
});
