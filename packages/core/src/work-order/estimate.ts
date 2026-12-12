import { renditionSetsVideoEncodingMode } from "../plan/codec-controls";
import type { EncodingPlan, PlanRendition } from "../plan/schema";
import type { WorkOrder } from "./import";

export const BITMOVIN_METHODOLOGY = "https://legal.bitmovin.com/legal/emcm";
export const BITMOVIN_PAYG = "https://bitmovin.com/pricing/";
const PAYG_AISA_USD_PER_INPUT_MINUTE = 0.09;
const AISA_CONTRACT_ADDEND = 7;
const MS_PER_MINUTE = 60_000;

export function workOrderCodecMultiplierPercent(codec: string) {
	const normalized = codec.toUpperCase().replace(/[^A-Z0-9]/g, "");
	if (/^(PRORES[A-Z0-9]*|J2K|JPEG2000|JP2|MJPEG2000)$/u.test(normalized))
		return 200;
	if (/^(H264|AVC|H265|HEVC|VP8|VP9|AV1|MPEG2|MPEG4)$/u.test(normalized))
		return 100;
	return null;
}

export function workOrderBitrateMultiplierPercent(mbps: number) {
	if (!Number.isFinite(mbps) || mbps < 0) return null;
	if (mbps <= 100) return 100;
	if (mbps <= 200) return 125;
	if (mbps <= 500) return 175;
	if (mbps <= 1000) return 250;
	if (mbps <= 2000) return 400;
	return null;
}

/** Round up once, after the 10-second duration increment and multiplication.
 * Both percentages and factors are scaled integers for the Lean agreement fixture. */
export function workOrderBaseMilliMinutes(
	durationMs: number,
	outputFactorMilli: number,
	codecPercent: number,
	bitratePercent: number,
	jobPercent: number,
) {
	return Number(
		(BigInt(Math.ceil(durationMs / 10_000)) *
			BigInt(outputFactorMilli) *
			BigInt(codecPercent) *
			BigInt(bitratePercent) *
			BigInt(jobPercent) +
			5_999_999n) /
			6_000_000n,
	);
}

const resolutionBands = [
	[719, 1279, 1000],
	[1080, 1920, 2000],
	[2160, 3840, 4000],
	[4320, 7680, 120_000],
] as const;

function resolutionFactorMilli(width: number, height: number) {
	const short = Math.min(width, height);
	const long = Math.max(width, height);
	return (
		resolutionBands.find(
			([shortMax, longMax]) => short <= shortMax && long <= longMax,
		)?.[2] ?? null
	);
}

const standardH26xPresets: Readonly<Record<string, number>> = Object.freeze({
	VOD_ULTRA_HIGH_SPEED: 500,
	VOD_SUPER_HIGH_SPEED: 1000,
	VOD_VERY_HIGH_SPEED: 1000,
	VOD_SPEED: 750,
	VOD_STANDARD: 1000,
	VOD_HIGH_QUALITY: 2200,
});

const audioFactors: Partial<Record<PlanRendition["codec"], number>> = {
	AAC: 250,
	MP3: 250,
	OPUS: 250,
	PCM: 250,
	DD: 1000,
	DDPLUS: 1000,
	AC3: 1000,
	EAC3: 1000,
	HE_AAC_V1: 250,
	HE_AAC_V2: 250,
	DOLBY_ATMOS: 4000,
};

function renditionFactorMilli(stream: PlanRendition): number | null {
	if ("encodingMode" in stream && stream.encodingMode) return null;
	if ("conditions" in stream && stream.conditions) return null;
	if (!("height" in stream)) return audioFactors[stream.codec] ?? null;
	if (
		!stream.width ||
		!stream.height ||
		stream.bitrate === null ||
		stream.mode !== "STANDARD"
	)
		return null;
	const resolution = resolutionFactorMilli(stream.width, stream.height);
	if (resolution === null) return null;
	if (stream.codec === "H264" || stream.codec === "H265") {
		const preset = stream.presetConfiguration;
		if (!preset) return null;
		const weight =
			stream.codec === "H264" && preset === "VOD_QUALITY"
				? 1800
				: stream.codec === "H265" &&
						(preset === "VOD_EXTRA_HIGH_SPEED" || preset === "VOD_HIGH_SPEED")
					? 1000
					: Object.hasOwn(standardH26xPresets, preset)
						? standardH26xPresets[preset]
						: undefined;
		return weight === undefined
			? null
			: (resolution * (stream.codec === "H264" ? 1 : 2) * weight) / 1000;
	}
	if (
		stream.codec === "AV1" &&
		stream.dynamicRangeFormat !== "DOLBY_VISION_PROFILE_10_0"
	) {
		const presets = { VOD_SPEED: 1000, VOD_STANDARD: 1000, VOD_QUALITY: 1800 };
		return stream.presetConfiguration
			? (resolution * 2 * presets[stream.presetConfiguration]) / 1000
			: null;
	}
	return null;
}

function estimateSimpleOutputFactor(plan: EncodingPlan) {
	const inputPaths = new Set(
		plan.ingest.map((stream) =>
			JSON.stringify([stream.inputKey, stream.inputPath]),
		),
	);
	// Unknown duration, output count, paid features or format variants are
	// outside this estimate.
	if (
		inputPaths.size !== 1 ||
		plan.encodings?.length ||
		plan.supplements?.length ||
		plan.internal ||
		plan.perTitle ||
		plan.filters.length ||
		plan.qc?.psnr ||
		plan.drm.length ||
		plan.trimmingStreams.length ||
		plan.concatenationStreams.length ||
		plan.audioMixStreams.length ||
		plan.fileStreams.length ||
		plan.captionStreams.length ||
		plan.dolbyStreams.length ||
		plan.hdr10PlusStreams.length ||
		new Set(plan.muxings.map((muxing) => muxing.kind)).size !== 1
	)
		return null;
	const weights = plan.renditions.map(renditionFactorMilli);
	if (weights.some((weight) => weight === null)) return null;
	return weights.reduce<number>((sum, weight) => sum + (weight ?? 0), 0);
}

export type WorkOrderEstimate = ReturnType<typeof estimateWorkOrder>;

export function estimateWorkOrder(order: WorkOrder, plan: EncodingPlan) {
	const codecPercent = order.inputCodec
		? workOrderCodecMultiplierPercent(order.inputCodec)
		: null;
	const bitratePercent =
		order.inputBitrateMbps === undefined
			? null
			: workOrderBitrateMultiplierPercent(order.inputBitrateMbps);
	const outputFactorMilli = estimateSimpleOutputFactor(plan);
	const mode = plan.generation.encodingMode;
	const modeConflict =
		mode !== undefined && plan.renditions.some(renditionSetsVideoEncodingMode);
	const jobPercent =
		mode === "SMART_PASS" || modeConflict
			? null
			: mode === "THREE_PASS"
				? 200
				: mode === "TWO_PASS"
					? 125
					: 100;
	const baseMilliMinutes =
		order.durationMs !== undefined &&
		codecPercent !== null &&
		bitratePercent !== null &&
		outputFactorMilli !== null &&
		jobPercent !== null
			? workOrderBaseMilliMinutes(
					order.durationMs,
					outputFactorMilli,
					codecPercent,
					bitratePercent,
					jobPercent,
				)
			: null;
	return {
		baseMilliMinutes,
		weightedOutputFactor:
			outputFactorMilli === null ? null : outputFactorMilli / 1000,
		codecMultiplier: codecPercent === null ? null : codecPercent / 100,
		bitrateMultiplier: bitratePercent === null ? null : bitratePercent / 100,
		passMultiplier: jobPercent === null ? null : jobPercent / 100,
		missingInput:
			order.durationMs === undefined ||
			!order.inputCodec ||
			order.inputBitrateMbps === undefined,
		supportedModel: [
			codecPercent,
			bitratePercent,
			outputFactorMilli,
			jobPercent,
		].every((input) => input !== null),
	};
}

export type WorkOrderPricing = {
	/** Optional supplied USD per billable output minute, before discounts and allowances. */
	contractUsdPerBillableMinute?: number;
	monthlyRepeats: number;
	aisaBilling: "CONTRACT" | "PAYG";
	/** PAYG unused AISA minutes available this month. */
	paygAisaAllowanceMinutes: number;
};

export function estimateWorkOrderScenarios(
	rows: readonly Pick<WorkOrder, "durationMs" | "aisa">[],
	pricing: WorkOrderPricing,
) {
	function scenario(include: (row: Pick<WorkOrder, "aisa">) => boolean) {
		const selected = rows.filter(include);
		const missing = selected.some((order) => order.durationMs === undefined);
		const inputMinutes = missing
			? null
			: (selected.reduce((sum, row) => sum + (row.durationMs ?? 0), 0) *
					pricing.monthlyRepeats) /
				MS_PER_MINUTE;
		const contracted = pricing.aisaBilling === "CONTRACT";
		const contractAddend =
			contracted && inputMinutes !== null
				? inputMinutes * AISA_CONTRACT_ADDEND
				: null;
		const costUsd =
			inputMinutes === null
				? null
				: contracted
					? contractAddend !== null &&
						pricing.contractUsdPerBillableMinute !== undefined
						? contractAddend * pricing.contractUsdPerBillableMinute
						: null
					: Math.max(0, inputMinutes - pricing.paygAisaAllowanceMinutes) *
						PAYG_AISA_USD_PER_INPUT_MINUTE;
		return { inputMinutes, contractAddend, costUsd };
	}
	return {
		all: scenario(() => true),
		flagged: scenario((row) => row.aisa),
	};
}
