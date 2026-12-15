import { z } from "zod";
export const observationsSchema = z.object({
	continuousPts: z.boolean(),
	fadeOut: z.boolean(),
	fadeIn: z.boolean(),
	soundFade: z.boolean().optional(),
	sound: z.enum(["PRESENT", "SILENT", "UNKNOWN"]),
	overlapMs: z.int().nonnegative(),
});
export const resultSchema = z.strictObject({
	opinion: z.enum(["TRANSITION", "RISK", "UNSURE"]),
	focus: z.enum(["PICTURE", "SOUND", "BOTH"]),
});
export const assessmentSchema = z.strictObject({
	findingId: z.uuid(),
	jobId: z.uuid(),
	organizationId: z.uuid(),
	previous: z.strictObject({
		intentional: z.int().nonnegative(),
		mistaken: z.int().nonnegative(),
		other: z.int().nonnegative(),
		partial: z.boolean(),
	}),
	advice: resultSchema.nullable(),
});
export const ruleSchema = z.enum([
	"VIDEO_BLACK",
	"VIDEO_FREEZE",
	"AUDIO_SILENCE",
]);
