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

export const fileQcNonblankTextSchema = fileQcTextSchema.refine(
	(value) => value.trim().length > 0,
	"Expected nonblank text",
);

export type FileQcDirection = z.infer<typeof fileQcDirectionSchema>;
export type FileQcOnFail = z.infer<typeof fileQcOnFailSchema>;
