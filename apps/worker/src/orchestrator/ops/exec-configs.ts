/**
 *  half 2: the configs cases of executor.ts' 84-case switch,
 * moved VERBATIM. executor.ts keeps every case LABEL (grouped, so its
 * `never` default still proves exhaustiveness and the freeze scan still
 * reads all 84) and dispatches here; this switch narrows the same way the
 * monolithic one did. The default is unreachable by construction.
 */
import type { CompiledOperation } from "@bitovp/core";
import {
	checkDolbyDigitalPreprocessing,
	codecDetailControls,
	dolbyAtmosPreprocessing,
	dolbyAtmosPreprocessingSchema,
	dolbyDigitalMetadata,
	dolbyDigitalMetadataSchema,
	h264RenditionSchema,
	h265V2QualityControlsSchema,
	heAacV1ConfigSchema,
	heAacV2ConfigSchema,
	webVttCodecOptionsSchema,
} from "@bitovp/core";
import { z } from "zod";
import type { StepResult } from "../executor";
import type { ExecStepContext } from "./exec-shared";
import {
	colorConfigOf,
	num,
	optBool,
	optNum,
	optStr,
	str,
} from "./exec-shared";

const dolbyDigitalCodecMetadataSchema = dolbyDigitalMetadataSchema
	.extend({ channelLayout: z.string() })
	.superRefine(checkDolbyDigitalPreprocessing);

export async function executeConfigStep(
	op: CompiledOperation,
	ec: ExecStepContext,
): Promise<StepResult> {
	const { ctx, request } = ec;
	const p = op.payload;
	switch (op.kind) {
		case "CREATE_CODEC_H264": {
			const resourceId = await ctx.sdk.createH264Config({
				...codecDetailControls("H264", p),
				minGop: optNum(p.minGop),
				maxGop: optNum(p.maxGop),
				openGop: optBool(p.openGop),
				sampleAspectRatioNumerator: optNum(p.sampleAspectRatioNumerator),
				sampleAspectRatioDenominator: optNum(p.sampleAspectRatioDenominator),
				displayAspectRatio: h264RenditionSchema.shape.displayAspectRatio.parse(
					p.displayAspectRatio,
				),
				crf: optNum(p.crf),
				minBitrate: optNum(p.minBitrate),
				maxBitrate: optNum(p.maxBitrate),
				bufsize: optNum(p.bufsize),
				encodingMode: optStr(p.encodingMode),
				name: optStr(p.name),
				...(p.width !== undefined ? { width: optNum(p.width) } : {}),
				height: optNum(p.height),
				bitrate: optNum(p.bitrate),
				rate: optNum(p.rate),
				level: optStr(p.level),
				presetConfiguration: optStr(p.presetConfiguration),
				profile: optStr(p.profile),
				minKeyframeInterval: optNum(p.minKeyframeInterval),
				maxKeyframeInterval: optNum(p.maxKeyframeInterval),
				slices: optNum(p.slices),
				trellis: optStr(p.trellis),
				mvSearchRangeMax: optNum(p.mvSearchRangeMax),
				rcLookahead: optNum(p.rcLookahead),
				subMe: optStr(p.subMe),
				motionEstimationMethod: optStr(p.motionEstimationMethod),
				sceneCutThreshold: optNum(p.sceneCutThreshold),
				adaptiveQuantizationMode: optStr(p.adaptiveQuantizationMode),
				adaptiveQuantizationStrength: optNum(p.adaptiveQuantizationStrength),
				mvPredictionMode: optStr(p.mvPredictionMode),
				psyRateDistortionOptimization: optNum(p.psyRateDistortionOptimization),
				psyTrellis: optNum(p.psyTrellis),
				refFrames: optNum(p.refFrames),
				bframes: optNum(p.bframes),
				cabac: optBool(p.cabac),
				adaptiveSpatialTransform: optBool(p.adaptiveSpatialTransform),
				weightedPredictionPFrames: optStr(p.weightedPredictionPFrames),
				colorConfig: colorConfigOf(p.colorConfig),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_H265": {
			// Parse raw controls before opt helpers can silently drop malformed
			// values; validate nested extras at the execution boundary as well.
			const quality = h265V2QualityControlsSchema.parse({
				motionCompensatedTemporalFiltering:
					p.motionCompensatedTemporalFiltering,
				rateControlModeConfig: p.rateControlModeConfig,
			});
			const resourceId = await ctx.sdk.createH265Config({
				...codecDetailControls("H265", p),
				...(p.width !== undefined ? { width: optNum(p.width) } : {}),
				bframes: optNum(p.bframes),
				refFrames: optNum(p.refFrames),
				qp: optNum(p.qp),
				qpMax: optNum(p.qpMax),
				strictCbr: optBool(p.strictCbr),
				minGop: optNum(p.minGop),
				maxGop: optNum(p.maxGop),
				openGop: optBool(p.openGop),
				sampleAspectRatioNumerator: optNum(p.sampleAspectRatioNumerator),
				sampleAspectRatioDenominator: optNum(p.sampleAspectRatioDenominator),
				displayAspectRatio: h264RenditionSchema.shape.displayAspectRatio.parse(
					p.displayAspectRatio,
				),
				crf: optNum(p.crf),
				minBitrate: optNum(p.minBitrate),
				...quality,
				encodingMode: optStr(p.encodingMode),
				...(p.internalHevcV2 === true
					? {
							internalHevcV2: true as const,
						}
					: {}),
				name: optStr(p.name),
				profile: optStr(p.profile),
				height: optNum(p.height),
				bitrate: optNum(p.bitrate),
				rate: optNum(p.rate),
				level: optStr(p.level),
				pixelFormat: optStr(p.pixelFormat),
				minKeyframeInterval: optNum(p.minKeyframeInterval),
				maxKeyframeInterval: optNum(p.maxKeyframeInterval),
				rcLookahead: optNum(p.rcLookahead),
				subMe: optNum(p.subMe),
				maxCTUSize: optStr(p.maxCTUSize),
				motionSearch: optStr(p.motionSearch),
				tuIntraDepth: optStr(p.tuIntraDepth),
				tuInterDepth: optStr(p.tuInterDepth),
				weightPredictionOnPSlice: optBool(p.weightPredictionOnPSlice),
				weightPredictionOnBSlice: optBool(p.weightPredictionOnBSlice),
				sceneCutThreshold: optNum(p.sceneCutThreshold),
				motionSearchRange: optNum(p.motionSearchRange),
				adaptiveQuantizationMode: optStr(p.adaptiveQuantizationMode),
				adaptiveQuantizationStrength: optNum(p.adaptiveQuantizationStrength),
				psyRateDistortionOptimization: optNum(p.psyRateDistortionOptimization),
				psyRateDistortionOptimizedQuantization: optNum(
					p.psyRateDistortionOptimizedQuantization,
				),
				qpMin: optNum(p.qpMin),
				sao: optBool(p.sao),
				hdr: optBool(p.hdr),
				masterDisplay: optStr(p.masterDisplay),
				maxContentLightLevel: optNum(p.maxContentLightLevel),
				maxPictureAverageLightLevel: optNum(p.maxPictureAverageLightLevel),
				colorConfig: colorConfigOf(p.colorConfig),
				presetConfiguration: optStr(p.presetConfiguration),
				maxBitrate: optNum(p.maxBitrate),
				bufsize: optNum(p.bufsize),
				dynamicRangeFormat: optStr(p.dynamicRangeFormat),
				levelHighTier: optBool(p.levelHighTier),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_VP9": {
			const resourceId = await ctx.sdk.createVp9Config({
				...codecDetailControls("VP9", p),
				encodingMode: optStr(p.encodingMode),
				name: optStr(p.name),
				width: optNum(p.width),
				height: optNum(p.height),
				bitrate: optNum(p.bitrate),
				rate: optNum(p.rate),
				cpuUsed: optNum(p.cpuUsed),
				tileColumns: optNum(p.tileColumns),
				qpMin: optNum(p.qpMin),
				qpMax: optNum(p.qpMax),
				rateUndershootPct: optNum(p.rateUndershootPct),
				rateOvershootPct: optNum(p.rateOvershootPct),
				quality: optStr(p.quality),
				lossless: optBool(p.lossless),
				aqMode: optStr(p.aqMode),
				arnrType: optStr(p.arnrType),
				arnrMaxFrames: optNum(p.arnrMaxFrames),
				arnrStrength: optNum(p.arnrStrength),
				colorConfig: colorConfigOf(p.colorConfig),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_AV1": {
			const resourceId = await ctx.sdk.createAv1Config({
				...codecDetailControls("AV1", p),
				encodingMode: optStr(p.encodingMode),
				name: optStr(p.name),
				width: optNum(p.width),
				height: optNum(p.height),
				bitrate: optNum(p.bitrate),
				rate: optNum(p.rate),
				presetConfiguration: optStr(p.presetConfiguration),
				autoLevelSetup: optStr(p.autoLevelSetup),
				maxLevel: optStr(p.maxLevel),
				dynamicRangeFormat: optStr(p.dynamicRangeFormat),
				masterDisplay: optStr(p.masterDisplay),
				maxContentLightLevel: optNum(p.maxContentLightLevel),
				maxPictureAverageLightLevel: optNum(p.maxPictureAverageLightLevel),
				colorConfig: colorConfigOf(p.colorConfig),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_IMSC": {
			const resourceId = await ctx.sdk.createImscConfig({
				styling: p.styling as { mode?: string } | undefined,
			});
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_PCM": {
			const resourceId = await ctx.sdk.createPcmConfig({
				name: str(p.name),
				bitrate: num(p.bitrate, 0),
				rate: optNum(p.rate),
				sampleFormat: optStr(p.sampleFormat),
				channelLayout: optStr(p.channelLayout),
				presetConfiguration: optStr(p.presetConfiguration),
			});
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_AUDIO_PASSTHROUGH": {
			const resourceId = await ctx.sdk.createPassthroughAudioConfig({
				name: str(p.name),
			});
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_OPUS": {
			const resourceId = await ctx.sdk.createOpusConfig({
				name: optStr(p.name),
				bitrate: num(p.bitrate, 0),
				rate: num(p.rate, 48000),
				channelLayout: str(p.channelLayout),
			});
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_HE_AAC_V1":
		case "CREATE_CODEC_HE_AAC_V2": {
			const resourceId =
				op.kind === "CREATE_CODEC_HE_AAC_V1"
					? await ctx.sdk.createHeAacV1Config(heAacV1ConfigSchema.parse(p))
					: await ctx.sdk.createHeAacV2Config(heAacV2ConfigSchema.parse(p));
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_AAC": {
			const resourceId = await ctx.sdk.createAacConfig({
				cutoffFrequency: optNum(p.cutoffFrequency),
				name: optStr(p.name),
				bitrate: num(p.bitrate, 0),
				rate: num(p.rate, 0),
				channelLayout: str(p.channelLayout),
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_DOLBY_ATMOS": {
			const preprocessing = dolbyAtmosPreprocessing(
				dolbyAtmosPreprocessingSchema.optional().parse(p.preprocessing),
			);
			const resourceId = await ctx.sdk.createDolbyAtmosConfig({
				name: optStr(p.name),
				bitrate: num(p.bitrate, 0),
				rate: num(p.rate, 0),
				preprocessing,
				loudnessControl: p.loudnessControl as
					| {
							meteringMode?: string;
							dialogueIntelligence?: string;
							speechThreshold?: number;
					  }
					| undefined,
			});
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_AC3":
		case "CREATE_CODEC_EAC3": {
			const params = {
				name: optStr(p.name),
				bitrate: num(p.bitrate, 0),
				rate: num(p.rate, 0),
				channelLayout: str(p.channelLayout),
				cutoffFrequency: optNum(p.cutoffFrequency),
			};
			const resourceId =
				op.kind === "CREATE_CODEC_AC3"
					? await ctx.sdk.createAc3Config(params)
					: await ctx.sdk.createEac3Config(params);
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_DDPLUS":
		case "CREATE_CODEC_DD": {
			const metadata = dolbyDigitalCodecMetadataSchema.parse({
				evolutionFrameworkControl: p.evolutionFrameworkControl,
				channelLayout: p.channelLayout,
				loudnessControl: p.loudnessControl,
				preprocessing: p.preprocessing,
				bitstreamInfo: p.bitstreamInfo,
				downmixing: p.downmixing,
			});
			const params = {
				name: optStr(p.name),
				bitrate: num(p.bitrate, 0),
				rate: num(p.rate, 0),
				channelLayout: str(p.channelLayout),
				...dolbyDigitalMetadata(metadata),
			};
			const resourceId =
				op.kind === "CREATE_CODEC_DD"
					? await ctx.sdk.createDolbyDigitalConfig(params)
					: await ctx.sdk.createDolbyDigitalPlusConfig(params);
			return { resourceId, request, response: { id: resourceId } };
		}

		case "CREATE_CODEC_DVB_SUBTITLE": {
			const resourceId = await ctx.sdk.createDvbSubtitleConfig();
			return { resourceId, request, response: { id: resourceId } };
		}
		case "CREATE_CODEC_WEBVTT": {
			const resourceId = await ctx.sdk.createWebVttConfig({
				...webVttCodecOptionsSchema.parse({
					appendOptionalZeroHour: p.appendOptionalZeroHour,
					ignoreRegion: p.ignoreRegion,
					cueIdentifierPolicy: p.cueIdentifierPolicy,
					styling: p.styling,
				}),
				name: optStr(p.name),
			});
			return { resourceId, request, response: { id: resourceId } };
		}
		default:
			throw new Error(
				`executeConfigStep: unhandled kind ${String(op.kind)} — the executor dispatch and this switch have diverged`,
			);
	}
}
