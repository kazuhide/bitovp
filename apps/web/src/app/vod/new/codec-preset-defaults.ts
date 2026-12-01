import type { DetailCodec } from "@bitovp/core";

type PresetField = string | number | boolean;
type PresetFields = Readonly<Record<string, PresetField>>;

// Explicit values from the Bitmovin preset tables, checked 2026-12-01. Leave conditional values
// and cells marked "-" blank because they depend on the encoder.
const baseUrl = "https://developer.bitmovin.com/encoding/docs/";
const vp9: PresetFields = {
	qpMin: 0,
	qpMax: 63,
	lagInFrames: 25,
	tileRows: 0,
	quality: "GOOD",
	aqMode: "VARIANCE",
	frameParallel: true,
	lossless: false,
	rateUndershootPct: 25,
	rateOvershootPct: 25,
};
const h264 = (
	profile: string,
	bframes: number,
	refFrames: number,
	rcLookahead: number,
	bAdaptiveStrategy: string,
	cabac = true,
) => ({ profile, bframes, refFrames, rcLookahead, bAdaptiveStrategy, cabac });

const h265 = (
	bframes: number,
	refFrames: number,
	rcLookahead: number,
	bAdapt: string,
	maxMerge?: number,
): PresetFields =>
	maxMerge === undefined
		? { profile: "MAIN", bframes, refFrames, rcLookahead, bAdapt }
		: { profile: "MAIN", bframes, refFrames, rcLookahead, bAdapt, maxMerge };

const presets: Partial<
	Record<DetailCodec, Readonly<Record<string, PresetFields>>>
> = {
	VP9: { VOD_STANDARD: vp9, VOD_HIGH_QUALITY: vp9, VOD_SPEED: vp9 },
	H264: {
		VOD_STANDARD: h264("MAIN", 3, 3, 40, "FAST"),
		VOD_QUALITY: h264("MAIN", 3, 4, 60, "FULL"),
		VOD_HIGH_QUALITY: h264("HIGH", 8, 16, 60, "FULL"),
		VOD_SPEED: h264("HIGH", 3, 5, 50, "FAST"),
		VOD_HIGH_SPEED: h264("HIGH", 3, 2, 30, "FAST"),
		VOD_VERYHIGH_SPEED: h264("HIGH", 3, 1, 10, "FAST"),
		VOD_EXTRAHIGH_SPEED: h264("HIGH", 3, 2, 20, "FAST"),
		VOD_SUPERHIGH_SPEED: h264("HIGH", 3, 1, 0, "FAST"),
		VOD_ULTRAHIGH_SPEED: h264("HIGH", 0, 1, 0, "NONE", false),
		VOD_HARDWARE_SHORTFORM: h264("MAIN", 3, 5, 50, "FULL"),
		LIVE_STANDARD: h264("HIGH", 3, 2, 20, "FAST"),
		LIVE_HIGH_QUALITY: h264("HIGH", 3, 2, 30, "FAST"),
		LIVE_VERYHIGH_QUALITY: h264("HIGH", 3, 3, 40, "FAST"),
		LIVE_ULTRAHIGH_QUALITY: h264("HIGH", 3, 5, 50, "FULL"),
		LIVE_LOW_LATENCY: h264("HIGH", 3, 1, 10, "FAST"),
		LIVE_LOWER_LATENCY: h264("HIGH", 3, 1, 0, "FAST"),
		LIVE_VERYLOW_LATENCY: h264("BASELINE", 0, 1, 0, "NONE", false),
	},
	H265: {
		VOD_STANDARD: h265(4, 3, 20, "FULL", 2),
		VOD_HIGH_QUALITY: h265(4, 5, 25, "FULL", 4),
		VOD_SPEED: h265(4, 3, 20, "FULL", 2),
		VOD_HIGH_SPEED: h265(4, 3, 15, "NONE", 2),
		VOD_VERYHIGH_SPEED: h265(4, 2, 15, "NONE", 2),
		VOD_EXTRAHIGH_SPEED: h265(4, 2, 15, "NONE", 2),
		VOD_SUPERHIGH_SPEED: h265(3, 1, 10, "NONE", 2),
		VOD_ULTRAHIGH_SPEED: h265(3, 1, 5, "NONE", 2),
		VOD_HARDWARE_SHORTFORM: {
			profile: "MAIN",
			bframes: 4,
			refFrames: 4,
			rcLookahead: 25,
		},
		LIVE_STANDARD: h265(4, 3, 20, "FULL", 2),
		LIVE_HIGH_QUALITY: h265(4, 3, 20, "FULL", 2),
		LIVE_LOW_LATENCY: h265(3, 2, 10, "FAST", 2),
	},
};

export function codecPresetDefaults(
	codec: DetailCodec,
	preset: string | null | undefined,
) {
	if (!preset) return undefined;
	const fields = presets[codec]?.[preset];
	if (!fields || !Object.hasOwn(presets[codec] ?? {}, preset)) return undefined;
	const liveSuffix = preset.startsWith("LIVE_") ? "-live" : "";
	return {
		fields,
		source: `${baseUrl}${codec.toLowerCase()}-presets${liveSuffix}`,
	};
}
