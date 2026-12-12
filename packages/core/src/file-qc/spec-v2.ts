import { z } from "zod";
import {
	fileQcRuleIdSchema,
	fileQcSeveritySchema,
	fileQcStoredNonblankTextSchema,
	fileQcStoredTextSchema,
	fileQcTextSchema,
} from "./types";

export const artifactRationalSchema = z.strictObject({
	num: z.int(),
	den: z.int().positive(),
});

export const artifactNumberSchema = z.union([
	z
		.number()
		.finite()
		.refine(
			(value) => !Number.isInteger(value) || Number.isSafeInteger(value),
			"Expected a safe integer or finite decimal",
		),
	artifactRationalSchema,
]);

const artifactNontextValueSchema = z.union([
	z.null(),
	z.boolean(),
	artifactNumberSchema,
]);
export const artifactValueSchema =
	artifactNontextValueSchema.or(fileQcTextSchema);
const artifactStoredValueSchema = artifactNontextValueSchema.or(
	fileQcStoredTextSchema,
);

function validRegex(pattern: string): boolean {
	try {
		new RegExp(pattern);
		return true;
	} catch {
		return false;
	}
}

const artifactRegexSchema = fileQcStoredTextSchema
	.min(1)
	.max(200)
	.refine(validRegex, "Invalid regular expression");

const normalizedArtifactExpectSchema = z
	.strictObject({
		eq: artifactValueSchema.optional(),
		notEq: artifactValueSchema.optional(),
		oneOf: z.array(artifactValueSchema).min(1).optional(),
		gte: artifactNumberSchema.optional(),
		lte: artifactNumberSchema.optional(),
		regex: fileQcTextSchema.min(1).optional(),
	})
	.refine(
		(expect) => Object.values(expect).some((value) => value !== undefined),
		"At least one constraint operator is required",
	);

// Authoring validates what the database can store and the matcher can compile.
export const artifactConstraintExpectSchema =
	normalizedArtifactExpectSchema.safeExtend({
		eq: artifactStoredValueSchema.optional(),
		notEq: artifactStoredValueSchema.optional(),
		oneOf: z.array(artifactStoredValueSchema).min(1).optional(),
		regex: artifactRegexSchema.optional(),
	});

const forbiddenSegments = new Set(["__proto__", "constructor", "prototype"]);

const artifactPathSchema = z
	.string()
	.min(1)
	.max(160)
	.refine(
		(path) =>
			path
				.split(".")
				.every(
					(segment) =>
						/^[A-Za-z0-9_][A-Za-z0-9_-]*$/u.test(segment) &&
						!forbiddenSegments.has(segment),
				),
		"Expected a dot path into normalized artifact facts",
	);

export const artifactConstraintSchema = z.strictObject({
	id: fileQcRuleIdSchema,
	requirement: fileQcStoredNonblankTextSchema.max(300),
	path: artifactPathSchema,
	expect: artifactConstraintExpectSchema,
	severity: fileQcSeveritySchema.default("ERROR"),
	requireMeasured: z.boolean().default(true),
});

export type ArtifactConstraint = z.infer<typeof artifactConstraintSchema>;
type ArtifactNumber = z.infer<typeof artifactNumberSchema>;
type ArtifactValue = z.infer<typeof artifactValueSchema>;

export type ArtifactConstraintFailure =
	| "invalidConstraint"
	| "invalidMeasurement"
	| "invertedRange"
	| "mismatch";

export type ArtifactConstraintOutcome =
	| "pass"
	| "unmeasuredFail"
	| "skippedOptional"
	| { fail: { reason: ArtifactConstraintFailure } };

/** Advisory severity applies to observed differences. Unavailable or invalid checks are blocking. */
export function artifactConstraintFindingSeverity(
	outcome: ArtifactConstraintOutcome,
	configuredSeverity: ArtifactConstraint["severity"],
): ArtifactConstraint["severity"] | null {
	if (outcome === "pass" || outcome === "skippedOptional") return null;
	if (typeof outcome === "object" && outcome.fail.reason === "mismatch") {
		return configuredSeverity;
	}
	return configuredSeverity === "FATAL" ? "FATAL" : "ERROR";
}

type ArtifactFraction = { num: bigint; den: bigint };

function fraction(value: ArtifactNumber): ArtifactFraction {
	if (typeof value !== "number") {
		return { num: BigInt(value.num), den: BigInt(value.den) };
	}
	// The decimal spelling is the JSON numeric contract. Cross multiplication
	// uses exact integers even when the bounds round to the same binary value.
	const [mantissa = "", exponent = "0"] = value.toString().split("e");
	const point = mantissa.indexOf(".");
	const digits = point < 0 ? 0 : mantissa.length - point - 1;
	const scale = digits - Number(exponent);
	const num = BigInt(mantissa.replace(".", ""));
	return scale >= 0
		? { num, den: 10n ** BigInt(scale) }
		: { num: num * 10n ** BigInt(-scale), den: 1n };
}

function difference(left: ArtifactNumber, right: ArtifactNumber): bigint {
	const a = fraction(left);
	const b = fraction(right);
	return a.num * b.den - b.num * a.den;
}

function isNumeric(value: ArtifactValue): value is ArtifactNumber {
	return (
		typeof value === "number" || (typeof value === "object" && value !== null)
	);
}

function sameValue(left: ArtifactValue, right: ArtifactValue): boolean {
	return isNumeric(left) && isNumeric(right)
		? difference(left, right) === 0n
		: left === right;
}

function fail(reason: ArtifactConstraintFailure): ArtifactConstraintOutcome {
	return { fail: { reason } };
}

export type ArtifactRegexEvidence = {
	pattern: string;
	input: string;
	matched: boolean;
};

export type ArtifactCheck = {
	actual?: unknown;
	constraint: { requireMeasured: boolean; expect: unknown };
	regexEvidence?: ArtifactRegexEvidence | null;
};

/** Evaluate a resolved normalized fact. Undefined encodes a missing fact. */
export function evaluateArtifactCheck({
	actual,
	constraint,
	regexEvidence,
}: ArtifactCheck): ArtifactConstraintOutcome {
	// Normalized checks consume a bound result from the matcher.
	const parsed = normalizedArtifactExpectSchema.safeParse(constraint.expect);
	if (!parsed.success || typeof constraint.requireMeasured !== "boolean") {
		return fail("invalidConstraint");
	}

	const { gte, lte, eq, notEq, oneOf, regex } = parsed.data;
	if (gte !== undefined && lte !== undefined && difference(gte, lte) > 0n) {
		return fail("invertedRange");
	}
	if (actual === undefined) {
		return constraint.requireMeasured ? "unmeasuredFail" : "skippedOptional";
	}
	const measurement = artifactValueSchema.safeParse(actual);
	if (!measurement.success) return fail("invalidMeasurement");

	const value = measurement.data;
	if (
		(eq !== undefined && !sameValue(value, eq)) ||
		(notEq !== undefined && sameValue(value, notEq)) ||
		(oneOf !== undefined &&
			!oneOf.some((candidate) => sameValue(value, candidate))) ||
		(gte !== undefined && (!isNumeric(value) || difference(value, gte) < 0n)) ||
		(lte !== undefined && (!isNumeric(value) || difference(value, lte) > 0n))
	) {
		return fail("mismatch");
	}
	if (regex === undefined) return "pass";
	if (typeof value !== "string") return fail("mismatch");

	// The measurement adapter supplies the match outcome. Evidence belongs to
	// the exact pattern and string, so a match on another fact proves nothing.
	if (regexEvidence?.pattern !== regex || regexEvidence.input !== value) {
		return "unmeasuredFail";
	}
	return regexEvidence.matched === true ? "pass" : fail("mismatch");
}

/** Resolve a normalized fact without invoking getters or inherited properties. */
export function resolveArtifactFact(facts: unknown, path: string): unknown {
	if (!artifactPathSchema.safeParse(path).success) return undefined;
	let value = facts;
	for (const segment of path.split(".")) {
		if (typeof value !== "object" || value === null) return undefined;
		if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/u.test(segment)) {
			return undefined;
		}
		value = Object.getOwnPropertyDescriptor(value, segment)?.value;
	}
	return value;
}

export function evaluateArtifactConstraint(
	constraint: ArtifactConstraint,
	facts: unknown,
	regexEvidence?: ArtifactRegexEvidence | null,
): ArtifactConstraintOutcome {
	if (!artifactPathSchema.safeParse(constraint.path).success) {
		return fail("invalidConstraint");
	}

	return evaluateArtifactCheck({
		actual: resolveArtifactFact(facts, constraint.path),
		constraint,
		regexEvidence,
	});
}

/** The empty artifact checklist preserves the plan-only verdict for v1. */
export function evaluateArtifactDeliverySpec(
	planCompliant: boolean,
	checks: readonly ArtifactCheck[],
): boolean {
	return (
		planCompliant &&
		checks.every((check) => {
			const outcome = evaluateArtifactCheck(check);
			return outcome === "pass" || outcome === "skippedOptional";
		})
	);
}
