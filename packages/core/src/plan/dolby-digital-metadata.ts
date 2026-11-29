import { z } from "zod";

export const DOLBY_SURROUND_MODES = [
	"NOT_INDICATED",
	"DISABLED",
	"ENABLED",
] as const;
export const DOLBY_DOWNMIX_MODES = ["LO_RO", "LT_RT", "PRO_LOGIC_II"] as const;
export const DOLBY_SURROUND_MIX_LEVELS = [
	"MINUS_1_5_DB",
	"MINUS_3_DB",
	"MINUS_4_5_DB",
	"MINUS_6_DB",
	"MINUS_INFINITY_DB",
] as const;
export const DOLBY_CENTER_MIX_LEVELS = [
	"PLUS_3_DB",
	"PLUS_1_5_DB",
	"ZERO_DB",
	...DOLBY_SURROUND_MIX_LEVELS,
] as const;

const loudnessControl = z
	.strictObject({
		mode: z.enum(["PASSTHROUGH", "CORRECTION"]),
		regulationType: z.literal("MANUAL").optional(),
		dialnorm: z.number().int().min(-31).max(-1).optional(),
	})
	.superRefine((value, ctx) => {
		if ((value.mode === "CORRECTION") !== (value.regulationType === "MANUAL"))
			ctx.addIssue({
				code: "custom",
				path: ["regulationType"],
				message: "Manual regulation applies only to loudness correction.",
			});
		if (value.dialnorm === undefined)
			ctx.addIssue({
				code: "custom",
				path: ["dialnorm"],
				message: "Set a dialogue level between −31 and −1 dBFS.",
			});
	});

export const dolbyDigitalMetadataSchema = z.strictObject({
	loudnessControl: loudnessControl.optional(),
	bitstreamInfo: z
		.strictObject({
			surroundMode: z.enum(DOLBY_SURROUND_MODES).optional(),
			surroundExMode: z.enum(DOLBY_SURROUND_MODES).optional(),
		})
		.optional(),
	downmixing: z
		.strictObject({
			preferredMode: z.enum(DOLBY_DOWNMIX_MODES).optional(),
			loRoCenterMixLevel: z.enum(DOLBY_CENTER_MIX_LEVELS).optional(),
			ltRtCenterMixLevel: z.enum(DOLBY_CENTER_MIX_LEVELS).optional(),
			loRoSurroundMixLevel: z.enum(DOLBY_SURROUND_MIX_LEVELS).optional(),
			ltRtSurroundMixLevel: z.enum(DOLBY_SURROUND_MIX_LEVELS).optional(),
		})
		.optional(),
});

export type DolbyDigitalMetadata = z.infer<typeof dolbyDigitalMetadataSchema>;

export function dolbyDigitalMetadata(
	source: DolbyDigitalMetadata | undefined,
): DolbyDigitalMetadata {
	const { loudnessControl, bitstreamInfo, downmixing } = source ?? {};
	return {
		...(loudnessControl ? { loudnessControl } : {}),
		...(bitstreamInfo &&
		Object.values(bitstreamInfo).some((v) => v !== undefined)
			? { bitstreamInfo }
			: {}),
		...(downmixing && Object.values(downmixing).some((v) => v !== undefined)
			? { downmixing }
			: {}),
	};
}
