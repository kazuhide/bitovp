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
export const DOLBY_ATMOS_DYNAMIC_RANGE_COMPRESSION_MODES = [
	"AUTO",
	...DOLBY_DYNAMIC_RANGE_COMPRESSION_MODES,
] as const;
const atmosDrcMode = z.enum(DOLBY_ATMOS_DYNAMIC_RANGE_COMPRESSION_MODES);
export const DOLBY_METADATA_SWITCHES = ["ENABLED", "DISABLED"] as const;
const dolbySwitch = z.enum(DOLBY_METADATA_SWITCHES);
const dolbyLfeLayouts = new Set([
	"CL_3_1",
	"CL_BACK_SURROUND_LFE",
	"CL_QUAD_LFE",
	"CL_4_1",
	"CL_5_1",
]);

export function dolbyChannelLayoutHasLfe(channelLayout: string | undefined) {
	return channelLayout !== undefined && dolbyLfeLayouts.has(channelLayout);
}

export const dolbyAtmosPreprocessingSchema = z.strictObject({
	dynamicRangeCompression: z
		.strictObject({
			lineMode: atmosDrcMode.optional(),
			rfMode: atmosDrcMode.optional(),
		})
		.optional(),
});
export type DolbyAtmosPreprocessing = z.infer<
	typeof dolbyAtmosPreprocessingSchema
>;

export function dolbyAtmosPreprocessing(
	source: DolbyAtmosPreprocessing | undefined,
): DolbyAtmosPreprocessing | undefined {
	const compression = source?.dynamicRangeCompression;
	return compression &&
		(compression.lineMode !== undefined || compression.rfMode !== undefined)
		? { dynamicRangeCompression: compression }
		: undefined;
}

export const DOLBY_PEAK_LIMIT_MIN_DB = -8;
export const DOLBY_PEAK_LIMIT_MAX_DB = -0.1;

const loudnessControl = z
	.strictObject({
		mode: z.enum(["PASSTHROUGH", "CORRECTION"]),
		regulationType: z.literal("MANUAL").optional(),
		dialnorm: z.number().int().min(-31).max(-1).optional(),
		dialogueIntelligence: dolbySwitch.optional(),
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
	evolutionFrameworkControl: dolbySwitch.optional(),
	loudnessControl: loudnessControl.optional(),
	preprocessing: z
		.strictObject({
			lfeLowPassFilter: dolbySwitch.optional(),
			ninetyDegreePhaseShift: dolbySwitch.optional(),
			threeDbAttenuation: dolbySwitch.optional(),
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

export function checkDolbyDigitalPreprocessing(
	value: DolbyDigitalMetadata & { channelLayout?: string },
	ctx: z.RefinementCtx,
) {
	if (
		value.preprocessing?.lfeLowPassFilter !== undefined &&
		!dolbyChannelLayoutHasLfe(value.channelLayout)
	) {
		ctx.addIssue({
			code: "custom",
			path: ["preprocessing", "lfeLowPassFilter"],
			message:
				"The LFE low-pass filter requires a channel layout with an LFE channel.",
		});
	}
}

export function dolbyDigitalMetadata(
	source: DolbyDigitalMetadata | undefined,
	channelLayout?: string,
): DolbyDigitalMetadata {
	const {
		evolutionFrameworkControl,
		loudnessControl,
		preprocessing,
		bitstreamInfo,
		downmixing,
	} = source ?? {};
	const {
		dynamicRangeCompression: compression,
		lfeLowPassFilter,
		...switches
	} = preprocessing ?? {};
	const processing = {
		...switches,
		...(lfeLowPassFilter !== undefined &&
		(channelLayout === undefined || dolbyChannelLayoutHasLfe(channelLayout))
			? { lfeLowPassFilter }
			: {}),
		...(compression &&
		(compression.lineMode !== undefined || compression.rfMode !== undefined)
			? { dynamicRangeCompression: compression }
			: {}),
	};
	return {
		...(evolutionFrameworkControl !== undefined
			? { evolutionFrameworkControl }
			: {}),
		...(loudnessControl ? { loudnessControl } : {}),
		...(Object.values(processing).some((value) => value !== undefined)
			? { preprocessing: processing }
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
