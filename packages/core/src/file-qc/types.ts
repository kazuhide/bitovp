import { z } from "zod";

export const fileQcDirectionSchema = z.enum(["INTAKE", "OUTPUT"]);
export const fileQcOnFailSchema = z.enum(["MARK_ONLY", "BLOCK_PUBLISH"]);
export const fileQcSeveritySchema = z.enum(["INFO", "WARN", "ERROR", "FATAL"]);

export const fileQcRuleIdSchema = z
	.string()
	.min(1)
	.max(80)
	.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u);

// The Unicode flag matches a valid surrogate pair as a single scalar.
export const fileQcTextSchema = z
	.string()
	.refine(
		(value) => !/[\uD800-\uDFFF]/u.test(value),
		"Expected Unicode scalar text",
	);

function nonblank(value: string): boolean {
	return value.trim().length > 0;
}

export const fileQcNonblankTextSchema = fileQcTextSchema.refine(
	nonblank,
	"Expected nonblank text",
);

// PostgreSQL text and jsonb cannot store the null character.
export const fileQcStoredTextSchema = fileQcTextSchema.refine(
	(value) => !value.includes("\u0000"),
	"Expected text without U+0000",
);

export const fileQcStoredNonblankTextSchema = fileQcStoredTextSchema.refine(
	nonblank,
	"Expected nonblank text",
);

export type FileQcDirection = z.infer<typeof fileQcDirectionSchema>;
export type FileQcOnFail = z.infer<typeof fileQcOnFailSchema>;
