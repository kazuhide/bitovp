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

export const DOLBY_DYNAMIC_RANGE_COMPRESSION_MODES = [
	"NONE",
	"FILM_STANDARD",
	"FILM_LIGHT",
	"MUSIC_STANDARD",
	"MUSIC_LIGHT",
	"SPEECH",
] as const;

const dolbyDynamicRangeCompressionMode = z.enum(
	DOLBY_DYNAMIC_RANGE_COMPRESSION_MODES,
);

export const DOLBY_PEAK_LIMIT_MIN_DB = -8;
export const DOLBY_PEAK_LIMIT_MAX_DB = -0.1;

const loudnessControl = z
	.strictObject({
		mode: z.enum(["PASSTHROUGH", "CORRECTION"]),
		regulationType: z.literal("MANUAL").optional(),
		dialnorm: z.number().int().min(-31).max(-1).optional(),
		peakLimit: z
			.number()
			.min(DOLBY_PEAK_LIMIT_MIN_DB)
			.max(DOLBY_PEAK_LIMIT_MAX_DB)
			.optional(),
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
	preprocessing: z
		.strictObject({
			dynamicRangeCompression: z
				.strictObject({
					lineMode: dolbyDynamicRangeCompressionMode.optional(),
					rfMode: dolbyDynamicRangeCompressionMode.optional(),
				})
				.optional(),
		})
		.optional(),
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
	const { loudnessControl, preprocessing, bitstreamInfo, downmixing } =
		source ?? {};
	const compression = preprocessing?.dynamicRangeCompression;
	return {
		...(loudnessControl ? { loudnessControl } : {}),
		...(compression &&
		(compression.lineMode !== undefined || compression.rfMode !== undefined)
			? { preprocessing: { dynamicRangeCompression: compression } }
			: {}),
		...(bitstreamInfo &&
		Object.values(bitstreamInfo).some((v) => v !== undefined)
			? { bitstreamInfo }
			: {}),
		...(downmixing && Object.values(downmixing).some((v) => v !== undefined)
			? { downmixing }
			: {}),
	};
}
