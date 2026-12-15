import { CODEC_OPTIONS, type DetailCodec } from "@bitovp/core";
import type { OptionFieldSpec } from "./wizard-fields";

/** Optional fields retain their API parameter names for field help and plan mapping. */
export const CODEC_DETAIL_FIELDS: Record<DetailCodec, OptionFieldSpec[]> = {
	H264: [
		{
			key: "autoLevelSetup",
			control: { options: CODEC_OPTIONS.AutoLevelSetup },
			help: "Explicit bitrate or buffer controls override automatic level-derived limits.",
		},
		{
			key: "bAdaptiveStrategy",
			control: { options: CODEC_OPTIONS.BAdapt },
		},
		{
			key: "bPyramid",
			control: { options: CODEC_OPTIONS.H264BPyramid },
		},
		{ key: "deblockAlpha", control: "num" },
		{ key: "deblockBeta", control: "num" },
		{
			key: "dynamicRangeFormat",
			control: { options: CODEC_OPTIONS.H264DynamicRangeFormat },
		},
		{
			key: "fastSkipDetectionPFrames",
			control: "bool",
		},
		{
			key: "interlaceMode",
			control: { options: CODEC_OPTIONS.H264InterlaceMode },
		},
		{
			key: "macroblockTreeRatecontrol",
			control: "bool",
		},
		{ key: "mixedReferences", control: "bool" },
		{
			key: "nalHrd",
			control: { options: CODEC_OPTIONS.H264NalHrd },
			help: "HRD decoder-buffer signaling requires a positive bufsize.",
		},
		{
			key: "pixelFormat",
			control: { options: CODEC_OPTIONS.PixelFormat },
			help: "Output pixel layout, bit depth and chroma subsampling. Encoder and profile compatibility still applies.",
		},
		{ key: "qpMax", control: "num" },
		{ key: "qpMin", control: "num" },
		{
			key: "quantizerCurveCompression",
			control: "num",
		},
		{
			key: "weightedPredictionBFrames",
			control: "bool",
		},
	],
	H265: [
		{
			key: "accessUnitDelimiter",
			control: "bool",
			help: "Insert an access unit delimiter (AUD) before each access unit.",
		},
		{
			key: "bPyramid",
			control: "bool",
			help: "Allow B-frames to serve as reference frames.",
		},
		{
			key: "adaptiveQuantizationMotion",
			control: "bool",
		},
		{
			key: "allowedRADLBeforeIDR",
			control: "num",
			help: "Requires a fixed keyframe interval; must not exceed bframes.",
		},
		{
			key: "analyzeSourceFramePixels",
			control: "bool",
		},
		{
			key: "asymetricMotionPartitionsAnalysis",
			control: "bool",
		},
		{
			key: "autoLevelSetup",
			control: { options: CODEC_OPTIONS.AutoLevelSetup },
			help: "Explicit bitrate or buffer controls override automatic level-derived limits.",
		},
		{
			key: "bAdapt",
			control: { options: CODEC_OPTIONS.BAdapt },
		},
		{ key: "bframeBias", control: "num" },
		{ key: "blurComplexity", control: "num" },
		{ key: "blurQuants", control: "num" },
		{ key: "codingUnitLossless", control: "bool" },
		{
			key: "constrainedIntraPrediction",
			control: "bool",
		},
		{ key: "copyPicture", control: "bool" },
		{ key: "cutree", control: "bool" },
		{
			key: "dynamicRateDistortionStrength",
			control: "num",
		},
		{ key: "earlySkip", control: "bool" },
		{ key: "enableHlgSignaling", control: "bool" },
		{ key: "enableHrdSignaling", control: "bool" },
		{
			key: "evaluationOfIntraModesInBSlices",
			control: "bool",
		},
		{
			key: "fastSearchForAngularIntraPredictions",
			control: "bool",
		},
		{
			key: "forceFlush",
			control: { options: CODEC_OPTIONS.ForceFlushMode },
		},
		{
			key: "gopLookahead",
			control: "num",
			help: "Frames used for GOP boundary lookahead; must not exceed rcLookahead.",
		},
		{
			key: "grainOptimizedRateControl",
			control: "bool",
		},
		{ key: "ipRatio", control: "num" },
		{ key: "limitModes", control: "bool" },
		{
			key: "limitReferences",
			control: { options: CODEC_OPTIONS.LimitReferences },
		},
		{ key: "limitSao", control: "bool" },
		{
			key: "limitTransformUnitDepthRecursion",
			control: { options: CODEC_OPTIONS.LimitTransformUnitDepthRecursionMode },
		},
		{
			key: "lookaheadSlices",
			control: "num",
			help: "Parallel lookahead slices (0\u201316); higher values trade decision accuracy for speed.",
		},
		{ key: "lowpassDct", control: "bool" },
		{
			key: "maximumTransformUnitSize",
			control: { options: CODEC_OPTIONS.MaxTransformUnitSize },
		},
		{
			key: "maxMerge",
			control: "num",
			help: "Maximum merge candidates (1\u20135).",
		},
		{
			key: "minCodingUnitSize",
			control: { options: CODEC_OPTIONS.MinCodingUnitSize },
		},
		{
			key: "noiseReductionInter",
			control: "num",
		},
		{
			key: "noiseReductionIntra",
			control: "num",
		},
		{ key: "pbRatio", control: "num" },
		{ key: "qpOffsetChromaCb", control: "num" },
		{ key: "qpOffsetChromaCr", control: "num" },
		{ key: "qpStep", control: "num" },
		{
			key: "quantizationGroupSize",
			control: { options: CODEC_OPTIONS.QuantizationGroupSize },
		},
		{
			key: "quantizerCurveCompressionFactor",
			control: "num",
		},
		{
			key: "rateDistortionLevelForModeDecision",
			control: "num",
			help: "Mode decision effort (0\u20134); higher values take more time.",
		},
		{
			key: "rateDistortionLevelForQuantization",
			control: { options: CODEC_OPTIONS.RateDistortionLevelForQuantization },
		},
		{
			key: "rateDistortionPenalty",
			control: { options: CODEC_OPTIONS.RateDistortionPenaltyMode },
		},
		{
			key: "rectangularMotionPartitionsAnalysis",
			control: "bool",
		},
		{ key: "recursionSkip", control: "bool" },
		{
			key: "refineRateDistortionCost",
			control: "bool",
		},
		{ key: "saoNonDeblock", control: "bool" },
		{ key: "scenecutBias", control: "num" },
		{ key: "signHide", control: "bool" },
		{
			key: "skipSplitRateDistortionAnalysis",
			control: "bool",
		},
		{ key: "slices", control: "num" },
		{
			key: "ssimRateDistortionOptimization",
			control: "bool",
		},
		{
			key: "strongIntraSmoothing",
			control: "bool",
		},
		{
			key: "temporalMotionVectorPredictors",
			control: "bool",
		},
		{
			key: "transformSkip",
			control: { options: CODEC_OPTIONS.TransformSkipMode },
		},
		{
			key: "videoFormat",
			control: { options: CODEC_OPTIONS.VideoFormat },
		},
		{
			key: "wavefrontParallelProcessing",
			control: "bool",
		},
	],
	VP9: [
		{
			key: "autoLevelSetup",
			control: { options: CODEC_OPTIONS.AutoLevelSetup },
			help: "Explicit bitrate or buffer controls override automatic level-derived limits.",
		},
		{
			key: "automaticAltRefFramesEnabled",
			control: "bool",
			help: "Available with two-pass encoding.",
		},
		{ key: "biasPct", control: "num" },
		{
			key: "clientBufferSize",
			control: "num",
			help: "Client buffer size in milliseconds.",
		},
		{
			key: "clientInitialBufferSize",
			control: "num",
			help: "Initial client buffer in milliseconds.",
		},
		{ key: "crf", control: "num" },
		{
			key: "dynamicRangeFormat",
			control: { options: CODEC_OPTIONS.Vp9DynamicRangeFormat },
		},
		{
			key: "errorResiliencyEnabled",
			control: "bool",
		},
		{ key: "frameParallel", control: "bool" },
		{ key: "lagInFrames", control: "num" },
		{ key: "maxGop", control: "num" },
		{
			key: "maxIntraRate",
			control: "num",
			help: "Maximum I-frame bitrate as a percentage; zero is unlimited.",
		},
		{
			key: "maxKeyframeInterval",
			control: "num",
		},
		{ key: "minGop", control: "num" },
		{
			key: "minKeyframeInterval",
			control: "num",
		},
		{ key: "noiseSensitivity", control: "bool" },
		{
			key: "pixelFormat",
			control: { options: CODEC_OPTIONS.PixelFormat },
			help: "Output pixel layout, bit depth and chroma subsampling. Encoder and profile compatibility still applies.",
		},
		{
			key: "presetConfiguration",
			control: {
				options: CODEC_OPTIONS.PresetConfiguration.filter((value) =>
					value.startsWith("VOD_"),
				),
			},
		},
		{
			key: "rowMultiThreadingEnabled",
			control: "bool",
		},
		{
			key: "sampleAspectRatioDenominator",
			control: "num",
		},
		{
			key: "sampleAspectRatioNumerator",
			control: "num",
		},
		{ key: "sharpness", control: "num" },
		{ key: "staticThresh", control: "num" },
		{
			key: "targetLevel",
			control: "num",
			help: "255 disables level targeting; 10 means level 1.0, 11 means 1.1, and so on.",
		},
		{
			key: "tileRows",
			control: "num",
			help: "Number of tile rows as log2: 0 = one row, 1 = two, 2 = four.",
		},
	],
	AV1: [
		{
			key: "pixelFormat",
			control: { options: CODEC_OPTIONS.PixelFormat },
			help: "Output pixel layout, bit depth and chroma subsampling. Encoder and profile compatibility still applies.",
		},
		{
			key: "sampleAspectRatioDenominator",
			control: "num",
		},
		{
			key: "sampleAspectRatioNumerator",
			control: "num",
		},
	],
};
