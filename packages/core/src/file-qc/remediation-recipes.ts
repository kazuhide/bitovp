import { z } from "zod";

export const remediationStreamIndexSchema = z.int().min(0).max(2_147_483_647);
const dimensionSchema = z.int().min(16).max(8192).multipleOf(2);
const sarSchema = z.strictObject({
	num: z.int().min(1).max(65_535),
	den: z.int().min(1).max(65_535),
});
export const remediationTimecodePattern =
	/^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)([:;])(\d{2})$/u;

export const remediationLoudnessRecipeSchema = z.strictObject({
	kind: z.literal("LOUDNESS_2PASS_NORMALIZE"),
	audioStreamIndex: remediationStreamIndexSchema.optional(),
	targetLufs: z.number().min(-70).max(-5).default(-24),
	truePeakDbtp: z.number().min(-9).max(0).default(-2),
	targetLra: z.number().min(1).max(50).default(7),
});
export type RemediationLoudnessRecipe = z.infer<
	typeof remediationLoudnessRecipeSchema
>;

export const remediationRecipeSchema = z.discriminatedUnion("kind", [
	remediationLoudnessRecipeSchema,
	z.strictObject({
		kind: z.literal("INVERSE_TELECINE"),
		order: z.enum(["tff", "bff"]),
	}),
	z.strictObject({ kind: z.literal("HARD_TELECINE") }),
	z.strictObject({
		kind: z.literal("PILLARBOX_SCALE_PAD"),
		width: dimensionSchema,
		height: dimensionSchema,
		sar: sarSchema.optional(),
	}),
	z.strictObject({
		kind: z.literal("REMUX_TIMECODE"),
		timecode: z.string().regex(remediationTimecodePattern),
	}),
	z.strictObject({
		kind: z.literal("REMUX_AUDIO_PASSTHROUGH"),
		audioStreamIndexes: z
			.array(remediationStreamIndexSchema)
			.min(1)
			.max(16)
			.refine((indexes) => new Set(indexes).size === indexes.length, {
				message: "Passthrough stream indices must be unique",
			}),
	}),
	z.strictObject({
		kind: z.literal("NORMALIZE_INTERMEDIATE_CODEC"),
		codec: z.enum(["H264_INTRA_8BIT", "H264_INTRA_10BIT"]),
	}),
]);

export type RemediationRecipe = z.infer<typeof remediationRecipeSchema>;
