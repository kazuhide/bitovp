import {
	AUDIO_MIX_CHANNEL_TYPES,
	audioMixFilterSchema,
	conformFilterSchema,
	DOLBY_METADATA_SWITCHES,
	dashAdaptationOptionsSchema,
	dashAdditionalRepresentationSchema,
	dashDetailedOptionsSchema,
	defaultDashPeriodSchema,
	deinterlaceFilterSchema,
	dolbyLoudnessFilterSchema,
	enhancedWatermarkFilterSchema,
	HE_AAC_V2_SIGNALING,
	hasPrivateStorageLocator,
	hlsAdditionalMediaSchema,
	hlsDetailedOptionsSchema,
	hlsMediaAttributesSchema,
	hlsStreamOptionsSchema,
	isObjectStorageInput,
	isPlayReadyWrmXml,
	liveDashDetailedOptionsSchema,
	liveHlsDetailedOptionsSchema,
	liveOriginPlaybackSchema,
	mediaFilterSchema,
	mpegAudioChannelLayoutSchema,
	outputKindHasAcl,
	publicHdrSourceProjection,
	streamConditionSchema,
	streamSelectionModeSchema,
	synchronousSha256,
	textFilterSchema,
	trackMetadataSchema,
	watermarkFilterSchema,
} from "@bitovp/core";
import {
	vodInputTimelineDocumentSchema,
	vodInputTimelinePreparationReferenceSchema,
} from "@bitovp/core/vod-input-timeline";
import {
	availableImplicitTrackKey,
	mainPictureSourceKey,
	type WizardInputFile,
	type WizardMuxing,
} from "@bitovp/core/wizard";
import { z } from "zod";
import type { LiveWizardState } from "@/app/live/new/build-live-plan";
import {
	clearUnsupportedLiveDrmAcls,
	syncArchivePath,
} from "@/app/live/new/live-output-model";
import type { WizardState } from "@/app/vod/new/build-plan";
import type { SessionDto } from "./auth/dto";
import { projectLiveMirrors, restoreLiveMirrors } from "./live-mirror-draft";
import type { ProtectedVodCopyReplacements } from "./protected-vod-copy";
import {
	defaultFileNames,
	draftKeepsText,
	fileJobFolder,
} from "./wizard-file-names";

export type WizardDraftKind = "vod" | "live";
export type DraftValue = Record<string, unknown>;
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export const WIZARD_DRAFT_TTL = 7 * 24 * 60 * 60 * 1000;
export const WIZARD_DRAFT_MAX_SIZE = 128_000;

export function draftIdentity(
	session: SessionDto | undefined,
): [string, string] | null {
	if (
		!session?.configured ||
		!session.authenticated ||
		session.isImpersonating ||
		session.organizationUnavailable
	)
		return null;
	if (session.mode === "users") {
		return session.organizationId &&
			session.effectiveUserId &&
			(session.role === "ADMIN" || session.role === "OPERATOR")
			? [session.organizationId, session.effectiveUserId]
			: null;
	}
	return session.mode === "password" || session.mode === "none"
		? [
				session.organizationId ?? "00000000-0000-4000-8000-000000000001",
				`main:${session.mode}`,
			]
		: null;
}

export function draftKey(
	identity: [string, string],
	kind: WizardDraftKind,
	context: string,
) {
	return `bitovp.wizard-draft:${kind === "live" ? "v4:" : ""}${JSON.stringify([...identity, kind, context])}`;
}

/** A local cache discriminator, never an authorization token or stored source document. */
export function draftFingerprint(value: unknown): string {
	let hash = 2166136261;
	for (const char of JSON.stringify(value) ?? "")
		hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	return (hash >>> 0).toString(16);
}

// Explicit form shapes only. URLs, raw DRM keys, arbitrary filter/options JSON and imported plans
// are deliberately absent; even a nested unknown property cannot enter storage.

const text = z.string().max(2048).refine(draftKeepsText).optional().catch("");
const host = text
	.refine((value) => value === undefined || !/[@/\\\s\p{Cc}]/u.test(value))
	.catch("");
const number = z.number().finite().nullable().optional().catch(undefined);
const flag = z.boolean().optional().catch(undefined);
const strings = z
	.array(text)
	.max(100)
	.transform((values) =>
		values.filter((value): value is string => typeof value === "string"),
	)
	.optional()
	.catch(undefined);
function fields(
	texts = "",
	numbers = "",
	flags = "",
	extra: Record<string, z.ZodType> = {},
) {
	const shape: Record<string, z.ZodType> = {};
	for (const [names, schema] of [
		[texts, text],
		[numbers, number],
		[flags, flag],
	] as const)
		for (const key of names.split(" ").filter(Boolean)) shape[key] = schema;
	return z.object({ ...shape, ...extra });
}
const group = (schema: z.ZodType) => schema.optional().catch(undefined);
const rows = (schema: z.ZodType) =>
	z.array(schema).max(100).optional().catch(undefined);
const location = fields(
	"credentialId kind bucket region basePath name mslStreamFormat mslVersion",
	"",
	"publicRead explicitPrivateAcl scte35Passthrough id3Passthrough",
);
// legacyAclOrigin is derived from the fresh plan only, never a stored draft.
const vodLocation = location.extend({
	expectedAccountName: z
		.string()
		.regex(/^[a-z0-9]{3,24}$/)
		.optional()
		.catch(undefined),
});
const cmaf = fields("initSegmentNameTemplate", "framesPerCmafChunk");
const advancedColorFields =
	"chromaLocation colorRange inputColorSpace inputColorRange inputColorPrimaries inputColorTransfer";
const color = fields(
	`colorSpace colorPrimaries colorTransfer ${advancedColorFields}`,
	"",
	"copyColorPrimariesFlag copyColorTransferFlag copyColorSpaceFlag copyChromaLocationFlag copyColorRangeFlag",
);
const codec = fields(
	"motionCompensatedTemporalFiltering profile level maxLevel detailPreservationMode presetConfiguration trellis subMe motionEstimationMethod adaptiveQuantizationMode mvPredictionMode weightedPredictionPFrames dynamicRangeFormat maxCtuSize motionSearch tuIntraDepth tuInterDepth masterDisplay pixelFormat quality aqMode arnrType autoLevelSetup bAdapt bAdaptiveStrategy forceFlush interlaceMode limitReferences limitTransformUnitDepthRecursion maximumTransformUnitSize minCodingUnitSize nalHrd quantizationGroupSize rateDistortionLevelForQuantization rateDistortionPenalty transformSkip videoFormat",
	"crf minBitrate minGop maxGop qp sampleAspectRatioNumerator sampleAspectRatioDenominator rate minKeyframeInterval maxKeyframeInterval slices mvSearchRangeMax rcLookahead sceneCutThreshold adaptiveQuantizationStrength psyRateDistortionOptimization psyTrellis refFrames bframes maxBitrate bufsize motionSearchRange psyRateDistortionOptimizedQuantization qpMin qpMax maxContentLightLevel maxPictureAverageLightLevel cpuUsed tileColumns rateUndershootPct rateOvershootPct arnrMaxFrames arnrStrength allowedRADLBeforeIDR bframeBias biasPct blurComplexity blurQuants clientBufferSize clientInitialBufferSize deblockAlpha deblockBeta dynamicRateDistortionStrength gopLookahead ipRatio lagInFrames lookaheadSlices maxIntraRate maxMerge noiseReductionInter noiseReductionIntra pbRatio qpOffsetChromaCb qpOffsetChromaCr qpStep quantizerCurveCompression quantizerCurveCompressionFactor rateDistortionLevelForModeDecision scenecutBias sharpness staticThresh targetLevel tileRows",
	"openGop strictCbr cabac adaptiveSpatialTransform levelHighTier weightPredictionOnPSlice weightPredictionOnBSlice sao hdr lossless adaptiveQuantizationMotion analyzeSourceFramePixels asymetricMotionPartitionsAnalysis automaticAltRefFramesEnabled codingUnitLossless constrainedIntraPrediction copyPicture cutree earlySkip enableHlgSignaling enableHrdSignaling errorResiliencyEnabled evaluationOfIntraModesInBSlices fastSearchForAngularIntraPredictions fastSkipDetectionPFrames frameParallel grainOptimizedRateControl limitModes limitSao lowpassDct macroblockTreeRatecontrol mixedReferences noiseSensitivity rectangularMotionPartitionsAnalysis recursionSkip refineRateDistortionCost rowMultiThreadingEnabled saoNonDeblock signHide skipSplitRateDistortionAnalysis ssimRateDistortionOptimization strongIntraSmoothing temporalMotionVectorPredictors wavefrontParallelProcessing weightedPredictionBFrames",
	{
		displayAspectRatio: group(fields("", "numerator denominator")),
		partitions: strings,
		cea608708SubtitleConfig: group(
			fields("passthroughMode", "", "passthroughActivated"),
		),
		presetConfiguration: z.union([z.null(), text]),
		subMe: z.union([z.number().finite().nullable(), text]),
		rateControlModeConfig: group(
			fields(
				"type perceptualEncodingMode",
				"perceptualStrength perceptualPenaltyStrength perceptualPenaltyKnee perceptualTemporalStrength pixelPerDegree",
			),
		),
		colorConfig: group(color),
		dolbyVisionMetadata: group(
			fields("profile metadataSource metadataStreamKey"),
		),
	},
);
const draftStreamPids = group(
	z.record(
		z.string().min(1).max(128).refine(draftKeepsText),
		z.number().finite(),
	),
);
const muxing = fields(
	"acl kind key name path autoPath segmentNaming segmentNamingTemplate initSegmentName initSegmentNameTemplate filename manifestType dolbyVisionTrackSampleEntryName ptsAlignMode streamConditionsMode",
	"segmentLength framesPerCmafChunk fragmentDuration minimumFragmentDuration startOffset minimumSegmentLength",
	"ownContainer autoOwnContainer progressive writeDurationPerSample",
	{
		clearFilePath: z
			.string()
			.max(2048)
			.refine(draftKeepsText)
			.nullable()
			.optional()
			.catch(null),
		muxedAudioKeys: strings,
		broadcastSubtitleTracks: rows(
			fields("sourceKey streamKey", "packetIdentifier rate"),
		),
		tsConfiguration: group(
			fields("", "programNumber pmtPid pcrPid pcrInterval", "", {
				streamPids: draftStreamPids,
			}),
		),
		broadcastTsConfiguration: group(
			fields(
				"",
				"programNumber pmtPid pcrInterval muxrate patRepetitionRatePerSec pmtRepetitionRatePerSec initialProgramClockReference initialPresentationTimeStamp",
				"variableMuxRate insertProgramClockRefOnPes stopOnError preventEmptyAdaptionFieldsInVideo",
				{
					streamPids: draftStreamPids,
					trackSettings: group(
						z.record(
							z.string().min(1).max(128).refine(draftKeepsText),
							fields(
								"setRaiOnAu",
								"maxDecodeDelay",
								"startWithDiscontinuityIndicator insertAccessUnitDelimiterInAvc useATSCBufferModel",
							),
						),
					),
					trackAlignPes: group(
						z.record(
							z.string().min(1).max(128).refine(draftKeepsText),
							z.boolean(),
						),
					),
				},
			),
		),
	},
);
const id3DraftKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const id3DraftPosition = {
	key: id3DraftKey,
	positionMode: z.enum(["TIME", "FRAME"]),
	time: z.number().nonnegative().optional().catch(undefined),
	frame: z.int().nonnegative().optional().catch(undefined),
};
const id3DraftFrame = {
	...id3DraftPosition,
	frameId: z
		.string()
		.regex(/^[A-Z0-9]{0,4}$/)
		.catch(""),
};
const id3DraftTags = z
	.array(
		z.discriminatedUnion("format", [
			z
				.object({
					...id3DraftPosition,
					format: z.literal("RAW"),
					positionMode: id3DraftPosition.positionMode
						.optional()
						.catch(undefined),
					rawBytesAuthored: z.literal(true).optional().catch(undefined),
				})
				.transform(
					({ key, format, rawBytesAuthored, positionMode, time, frame }) =>
						rawBytesAuthored
							? {
									key,
									format,
									rawBytesAuthored,
									...(positionMode === "FRAME"
										? { positionMode, frame }
										: { positionMode: "TIME" as const, time }),
								}
							: { key, format },
				),
			z.object({ ...id3DraftFrame, format: z.literal("FRAME_ID") }),
			z.object({
				...id3DraftFrame,
				format: z.literal("PLAIN_TEXT"),
				text: z.string().max(1024).refine(draftKeepsText).catch(""),
			}),
		]),
	)
	.max(40)
	.optional()
	.catch(undefined);
// Blank segment durations keep the muxing's default. Corrupt policy
// selections are also unset so another saved setting remains usable.
const draftMuxingSegmentLength = z
	.number()
	.finite()
	.optional()
	.catch(undefined);
const draftMuxingConditionMode = z
	.enum(["DROP_MUXING", "DROP_STREAM"])
	.optional()
	.catch(undefined);
const vodMuxingControls = muxing.extend({
	segmentLength: draftMuxingSegmentLength,
	streamConditionsMode: draftMuxingConditionMode,
});
const vodMuxing = vodMuxingControls
	.extend({
		id3Tags: id3DraftTags,
		rawId3SourceMuxingKey: id3DraftKey.optional().catch(undefined),
	})
	.transform(({ id3Tags, rawId3SourceMuxingKey, ...rest }) => {
		if (
			rest.kind !== "PROGRESSIVE_TS" ||
			!Array.isArray(id3Tags) ||
			!id3Tags.length
		)
			return rest;
		return {
			...rest,
			id3Tags,
			...(id3Tags.some(
				(tag) => tag.format === "RAW" && !("rawBytesAuthored" in tag),
			) &&
				rawId3SourceMuxingKey !== undefined && { rawId3SourceMuxingKey }),
		};
	});
const extras = fields(
	"key name streamName source encodingKey hlsVariantLabel hlsVariantUri dashSetKey mode",
	"",
	"createQualityMetaData",
	{
		perTitleSettings: group(
			fields(
				"bitrateSelectionMode",
				"minBitrate maxBitrate lowComplexityBoundaryForMaxBitrate highComplexityBoundaryForMaxBitrate",
			),
		),
		nexguard: group(
			fields("credentialId watermarkType preset strength", "payload"),
		),
		burnInSrt: group(fields("inputFile characterEncoding")),
		hlsMedia: group(fields("groupId name uri", "", "isDefault autoselect")),
	},
);
const rendition = fields(
	"codec encodingMode channelLayout name presetConfiguration container autoKey carriedAs",
	"width height bitrate rate cutoffFrequency",
	"ownContainer",
	{
		conditions: group(streamConditionSchema),
		signaling: group(z.enum(HE_AAC_V2_SIGNALING)),
		h264: group(codec.extend({ bPyramid: text })),
		h265: group(codec.extend({ bPyramid: flag, accessUnitDelimiter: flag })),
		vp9: group(codec),
		av1: group(codec),
		extras: group(extras),
		muxing: group(muxing),
		extraMuxings: rows(muxing),
		muxedAudioKeys: strings,
		cmaf: group(cmaf),
		loudness: group(
			fields("meteringMode dialogueIntelligence", "speechThreshold"),
		),
		atmosPreprocessing: group(
			fields("", "", "", {
				dynamicRangeCompression: group(fields("lineMode rfMode")),
			}),
		),
		dolbyDigitalMetadata: group(
			fields("", "", "", {
				evolutionFrameworkControl: group(z.enum(DOLBY_METADATA_SWITCHES)),
				loudnessControl: group(
					fields(
						"mode regulationType dialogueIntelligence",
						"dialnorm peakLimit",
					),
				),
				preprocessing: group(
					fields(
						"lfeLowPassFilter ninetyDegreePhaseShift threeDbAttenuation",
						"",
						"",
						{
							dynamicRangeCompression: group(fields("lineMode rfMode")),
						},
					),
				),
				bitstreamInfo: group(fields("surroundMode surroundExMode")),
				downmixing: group(
					fields(
						"preferredMode loRoCenterMixLevel ltRtCenterMixLevel loRoSurroundMixLevel ltRtSurroundMixLevel",
					),
				),
			}),
		),
	},
);
// Drafts retain typed edits, including a channel map in progress. Plan validation
// applies the output layout and cross-channel constraints when submitting.
const draftNumber = z.number().finite().optional();
const audioMixDraft = z.strictObject({
	...audioMixFilterSchema.shape,
	audioMixChannels: z.array(
		z.strictObject({
			channelNumber: draftNumber,
			sourceChannels: z.array(
				z.strictObject({
					type: z.enum(AUDIO_MIX_CHANNEL_TYPES),
					channelNumber: draftNumber,
					gain: draftNumber,
				}),
			),
		}),
	),
});
const draftImagePath = z
	.string()
	.max(1024)
	.catch("")
	.transform((path) =>
		draftKeepsText(path, true) &&
		!path.includes("\\") &&
		!path.split("/").includes("..") &&
		[...path].every((c) => c.charCodeAt(0) >= 32)
			? path
			: "",
	)
	.default("");
const draftImageInput = z.union([
	z.literal(""),
	enhancedWatermarkFilterSchema.shape.inputKey,
]);
const watermarkDraft = z.strictObject({
	...watermarkFilterSchema.shape,
	inputKey: draftImageInput,
	imagePath: draftImagePath,
});
const enhancedWatermarkDraft = z.strictObject({
	...enhancedWatermarkFilterSchema.shape,
	inputKey: draftImageInput,
	imagePath: draftImagePath,
	left: draftNumber,
	right: draftNumber,
	top: draftNumber,
	bottom: draftNumber,
	width: draftNumber,
	height: draftNumber,
	opacity: draftNumber,
});
const conformDraft = z.strictObject({
	...conformFilterSchema.shape,
	targetFps: draftNumber,
});
const dolbyLoudnessDraft = z.strictObject({
	...dolbyLoudnessFilterSchema.shape,
	targetLoudness: draftNumber,
	maximumTruePeakLevel: draftNumber,
	speechDetectionThreshold: draftNumber,
});
const filterDraftMetadata = z.object({ name: text, description: text });
const draftTimecode = z
	.string()
	.max(11)
	.regex(/^[0-9:;.]*$/u)
	.catch("");
const draftTimecodeRate = z
	.string()
	.trim()
	.max(32)
	.regex(/^[0-9]*(?:[./][0-9]*)?$/u)
	.optional()
	.catch(undefined);
const fontSizeExpressionSymbols = new Set([
	"main_h",
	"main_w",
	"h",
	"H",
	"w",
	"W",
	"E",
	"PI",
	"PHI",
]);
// Numeric functions documented by FFmpeg's expression evaluator.
const fontSizeExpressionFunctions = new Set([
	"abs",
	"acos",
	"asin",
	"atan",
	"atan2",
	"between",
	"bitand",
	"bitor",
	"ceil",
	"clip",
	"cos",
	"cosh",
	"eq",
	"exp",
	"floor",
	"gauss",
	"gcd",
	"gt",
	"gte",
	"hypot",
	"if",
	"ifnot",
	"isinf",
	"isnan",
	"ld",
	"lerp",
	"log",
	"lt",
	"lte",
	"max",
	"min",
	"mod",
	"not",
	"pow",
	"print",
	"random",
	"randomi",
	"root",
	"round",
	"sgn",
	"sin",
	"sinh",
	"sqrt",
	"squish",
	"st",
	"tan",
	"tanh",
	"taylor",
	"time",
	"trunc",
	"while",
]);
// Match FFmpeg's decimal and 64-bit hexadecimal literals, identifiers and operators
// without skipping characters. Check for 128-bit key shapes before ignoring leading zeros.
const fontSizeExpressionToken =
	/(?:0[xX](?![0-9A-Fa-f]{32})0*[0-9A-Fa-f]{1,16}(?![0-9A-Fa-f])|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)(?:[yzafpnumcdhkKMGTPEZY]i?)?B?(?![\w.])|([A-Za-z_]\w*)(\()?|[-+*/%^(),;]/guy;
const fontSizeSpecialNumber = /^(?:inf(?:inity)?|nan)$/iu;
const draftFontSizeExpression = z
	.string()
	.max(256)
	.refine((value) => {
		// FFmpeg removes ASCII whitespace before parsing, even inside a literal.
		const expression = value.replace(/[ \t\n\r\f\v]/gu, "");
		if (expression.includes("//")) return false;
		let consumed = 0;
		for (const [token, identifier, call] of expression.matchAll(
			fontSizeExpressionToken,
		)) {
			if (identifier !== undefined) {
				const allowed = call
					? fontSizeExpressionFunctions.has(identifier)
					: fontSizeExpressionSymbols.has(identifier) ||
						fontSizeSpecialNumber.test(identifier);
				if (!allowed) return false;
			}
			consumed += token.length;
		}
		return consumed === expression.length;
	})
	.catch("");

function projectDraftFontSizeExpression(value: unknown): string | null {
	return typeof value === "string"
		? draftFontSizeExpression.parse(value)
		: null;
}

function restoreTextFilterDraft(definition: DraftValue, item: DraftValue) {
	const { timecode, rate, fontSizeExpression, fontSize, ...row } = item;
	const restored = { ...definition, ...row };
	if (typeof timecode === "string") {
		delete restored.text;
		delete restored.rate;
		restored.timecode = timecode;
		if (typeof rate === "string") restored.rate = rate;
	} else if (timecode === null) {
		delete restored.timecode;
		delete restored.rate;
		restored.text ??= "";
	}
	if (typeof fontSizeExpression === "string") {
		delete restored.fontSize;
		restored.fontSizeExpression = fontSizeExpression;
	} else {
		if (fontSizeExpression === null) delete restored.fontSizeExpression;
		if (fontSize === null) delete restored.fontSize;
		if (typeof fontSize === "number") restored.fontSize = fontSize;
	}
	return restored;
}
function projectFilterDraft(value: unknown): (DraftValue & { key: string })[] {
	if (!draftRecord(value)) return [];
	const { name, description, ...item } = value;
	const safe = filterDraftMetadata.parse({ name, description });
	const metadata = {
		...(safe.name && { name: safe.name }),
		...(safe.description && { description: safe.description }),
	};
	if (item.kind === "TEXT") {
		const key = textFilterSchema.shape.key.safeParse(item.key);
		if (!key.success) return [];
		return [
			{
				...metadata,
				key: key.data,
				kind: "TEXT",
				...(Object.hasOwn(item, "timecode") && {
					timecode:
						typeof item.timecode === "string"
							? draftTimecode.parse(item.timecode)
							: null,
					rate: draftTimecodeRate.parse(item.rate),
				}),
				...(Object.hasOwn(item, "fontSizeExpression") && {
					fontSizeExpression: projectDraftFontSizeExpression(
						item.fontSizeExpression,
					),
				}),
				...(Object.hasOwn(item, "fontSize") && {
					fontSize:
						textFilterSchema.shape.fontSize.safeParse(item.fontSize).data ??
						null,
				}),
			},
		];
	}
	if (item.kind === undefined || item.kind === "DEINTERLACE") {
		const parsed = deinterlaceFilterSchema.safeParse({
			...item,
			kind: "DEINTERLACE",
		});
		if (!parsed.success) return [];
		// An implicit default remains implicit when the wizard reopens.
		return [
			{
				...metadata,
				...Object.fromEntries(
					Object.entries(parsed.data).filter(([name]) =>
						Object.hasOwn(item, name),
					),
				),
				key: parsed.data.key,
			},
		];
	}
	const schema =
		item.kind === "AUDIO_MIX"
			? audioMixDraft
			: item.kind === "WATERMARK"
				? watermarkDraft
				: item.kind === "ENHANCED_WATERMARK"
					? enhancedWatermarkDraft
					: item.kind === "CONFORM"
						? conformDraft
						: item.kind === "DOLBY_LOUDNESS"
							? dolbyLoudnessDraft
							: mediaFilterSchema;
	const parsed = schema.safeParse(item);
	return parsed.success ? [{ ...parsed.data, ...metadata }] : [];
}
const vodFilterDrafts = z
	.array(z.unknown())
	.max(100)
	.transform((items) => items.flatMap(projectFilterDraft))
	.optional()
	.catch(undefined);
// Only mask recognized display punctuation before the draft's locator check.
function keepTrackLabel(value: string): boolean {
	const text = value.trim();
	if (!text || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\u200c\u200d]/gu, "")))
		return false;

	for (const { 0: delimiter, index } of text.matchAll(/[?#]/gu)) {
		const suffix = text.slice(index + 1);
		if (!suffix) continue;
		const prefix = text.slice(0, index);
		if (/[/\\]|\.\S/u.test(prefix)) return false;

		const trackNumber =
			delimiter === "#" &&
			(index === 0 || /[\s\p{Ps}\p{Pi}"']$/u.test(prefix)) &&
			/^\p{Nd}+[!?\p{Pe}\p{Pf}"']*(?:$|\s)/u.test(suffix);
		const questionMark =
			delimiter === "?" && /^[!?\p{Pe}\p{Pf}"']*(?:$|\s)/u.test(suffix);
		if (!trackNumber && !questionMark) return false;
	}
	return draftKeepsText(text.replace(/[?#]/gu, " "));
}

const subtitleLabel = z
	.string()
	.max(2048)
	.refine(keepTrackLabel)
	.optional()
	.catch(undefined);
const trackMetadata = group(
	z
		.object({
			label: trackMetadataSchema.shape.label
				.pipe(subtitleLabel)
				.catch(undefined),
			language: trackMetadataSchema.shape.language.catch(undefined),
			labelLanguage: trackMetadataSchema.shape.labelLanguage.catch(undefined),
			switchingSetId: trackMetadataSchema.shape.switchingSetId.catch(undefined),
		})
		.transform((value) =>
			Object.values(value).some((part) => part !== undefined)
				? value
				: undefined,
		),
);
const vodRendition = rendition.extend({
	trackMetadata,
	h262Rate: group(z.literal([25, 29.97])),
	pcm: group(fields("presetConfiguration sampleFormat")),
	muxing: group(vodMuxing),
	extraMuxings: rows(vodMuxing),
	extras: group(
		extras.extend({
			filters: rows(
				z.object({ filterKey: text, position: z.number().int().min(0) }),
			),
		}),
	),
});
// A blank Live segment-length field inherits the shared value. Null is an
// omitted override in a stored draft, never an explicit plan duration.
const liveRendition = rendition.extend({
	muxing: group(muxing.extend({ segmentLength: draftMuxingSegmentLength })),
	dvbBurnInPosition: z
		.number()
		.int()
		.min(0)
		.max(2147483647)
		.optional()
		.catch(undefined),
	trackMetadata,
	input: group(
		fields("key inputPath", "position", "", {
			selectionMode: group(streamSelectionModeSchema),
		}),
	),
});
const perTitle = fields(
	"forcedRenditionAboveHighestFixedRepresentationCalculationMode",
	"adoptConfigurationThreshold targetQualityCrf targetQualityQp complexityFactor resolutionScaleFactor minBitrate maxBitrate minBitrateStepSize maxBitrateStepSize codecMinBitrateFactor codecMaxBitrateFactor codecBufsizeFactor forcedRenditionAboveHighestFixedRepresentation forcedRenditionAboveHighestFixedRepresentationFactor",
	"autoRepresentations",
);
const common = {
	nielsen: group(
		z.object({
			pcmToId3TaggingEnabled: z.literal(true),
			distributorId: text.default(""),
		}),
	),
	labels: strings,
	infrastructure: group(fields("infrastructureId cloudRegion")),
	output: group(location),
	videos: rows(rendition),
	audios: rows(rendition),
};
const mediaDetails = group(
	fields(
		"assocLanguage",
		"startSegmentNumber endSegmentNumber",
		"isDefault autoselect forced",
		{ characteristics: strings },
	).pipe(hlsMediaAttributesSchema),
);
const adaptationDetails = group(
	fields("", "", "", {
		roles: strings,
		labels: rows(fields("value lang", "id")),
		accessibilities: rows(fields("schemeIdUri value")),
		customAttributes: rows(fields("key value")),
	}).pipe(dashAdaptationOptionsSchema),
);
const safeRows = (schema: z.ZodType) =>
	z
		.array(group(schema))
		.max(64)
		.transform((values) => {
			const valid = values.filter((value) => value !== undefined);
			return valid.length ? valid : undefined;
		})
		.optional()
		.catch(undefined);
const safeMediaRows = safeRows(
	fields(
		"type name groupId language assocLanguage muxingKey uri drmKey instreamId",
		"startSegmentNumber endSegmentNumber",
		"isDefault autoselect forced",
		{ characteristics: strings },
	).pipe(
		z.union([
			hlsAdditionalMediaSchema.options[0].omit({ customTags: true }),
			hlsAdditionalMediaSchema.options[1].omit({ customTags: true }),
		]),
	),
);
const safeRepresentationRows = safeRows(
	fields("type muxingKey dependencyMuxingKey spriteKey", "", "", {
		roles: strings,
		labels: rows(fields("value lang", "id")),
		accessibilities: rows(fields("schemeIdUri value")),
		customAttributes: rows(fields("key value")),
	}).pipe(
		z.union([
			dashAdditionalRepresentationSchema.options[0],
			dashAdditionalRepresentationSchema.options[2],
		]),
	),
);
const hlsDetails = group(
	fields("channelsAttributeForAudio targetDurationRoundingMode", "", "", {
		audioMedia: mediaDetails,
		subtitleMedia: mediaDetails,
		additionalMedia: safeMediaRows,
		streams: group(
			fields(
				"video",
				"startSegmentNumber endSegmentNumber",
				"forceFrameRateAttribute forceVideoRangeAttribute",
				{
					audioGroups: group(
						fields("droppingMode", "", "", {
							groups: rows(fields("name", "priority")),
						}),
					),
				},
			).pipe(hlsStreamOptionsSchema),
		),
	})
		.pipe(hlsDetailedOptionsSchema)
		.transform((value) =>
			Object.values(value).some((entry) => entry !== undefined)
				? value
				: undefined,
		),
);
const dashDetails = group(
	fields(
		"dashEditionCompatibility iso8601TimestampFormat",
		"minBufferTime",
		"",
		{
			period: group(fields("", "start duration")),
			additionalRepresentations: safeRepresentationRows,
			videoAdaptationSet: adaptationDetails,
			audioAdaptationSet: adaptationDetails,
			subtitleAdaptationSet: adaptationDetails,
			representations: rows(
				fields(
					"muxingKey mode startKeyframeKey endKeyframeKey dependencyMuxingKey contentProtection",
					"startSegmentNumber endSegmentNumber",
					"drmRepresentation",
				),
			),
		},
	)
		.pipe(dashDetailedOptionsSchema)
		.transform((value) =>
			Object.values(value).some((entry) => entry !== undefined)
				? value
				: undefined,
		),
);
const hlsOptions = fields(
	"acl masterVersion mediaVersion audioGroupId audioLanguage closedCaptions videoMuxingKind audioMuxingKind audioMediaUri perTitleVariantUri drmKind jitPlacement generationMode iframeFilename",
	"",
	"omitMasterVersion omitMediaVersion variantsPerAudioGroup iframePlaylists audioVariantStreams",
	{ detailed: hlsDetails },
);
const dashOptions = fields(
	"acl audioLanguage representationType videoMuxingKind audioMuxingKind drmKind jitPlacement generationMode",
	"",
	"onDemand",
	{
		adaptationSets: rows(
			fields("key type lang label", "", "", {
				roles: strings,
				labels: rows(fields("value lang", "id")),
				accessibilities: rows(fields("schemeIdUri value")),
				customAttributes: rows(fields("key value")),
			}),
		),
		detailed: dashDetails,
		defaultPeriods: group(
			z
				.array(defaultDashPeriodSchema)
				.max(64)
				.refine((value) => !/\w+:\/\/|[?#]/u.test(JSON.stringify(value))),
		),
	},
);
function draftKeepsPlayReadyXmlValue(value: string, attribute?: string) {
	if (draftKeepsText(value)) return true;
	// Labeled public contact addresses are display text in WRM elements.
	if (
		attribute === undefined &&
		/^(?:support(?: contact| e-?mail)?|contact(?: e-?mail)?|e-?mail):[ \t]+[a-z0-9._+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}$/iu.test(
			value.trim(),
		)
	)
		return true;
	if (attribute !== "xmlns" && !attribute?.startsWith("xmlns:")) return false;
	try {
		const namespace = new URL(value);
		const fragment = decodeURIComponent(namespace.hash.slice(1));
		return (
			["http:", "https:", "urn:"].includes(namespace.protocol) &&
			!namespace.username &&
			!namespace.password &&
			!value.includes("?") &&
			(fragment === "" ||
				/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}$/u.test(fragment))
		);
	} catch {
		return false;
	}
}

const playReadyHeaderXml = z
	.string()
	.max(2048)
	.refine((xml) => isPlayReadyWrmXml(xml, draftKeepsPlayReadyXmlValue))
	.optional()
	.catch(undefined);

// Persist vault references and public text only, as in the Live draft. License
// URLs and unrecognized credential material remain outside browser drafts.
const vodDrmCommon = fields(
	"muxingKey path autoPath name description",
	"",
	"",
	{
		key: z
			.string()
			.max(100)
			.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u)
			.refine((value) => !/^[a-fA-F0-9]{32}$/u.test(value))
			.optional()
			.catch(undefined),
		credentialId: z.union([z.uuid(), z.literal("")]).catch(""),
		acl: z
			.enum(["PUBLIC_READ", "PRIVATE"])
			.nullable()
			.optional()
			.catch(undefined),
	},
).shape;
const vodDrm = z.discriminatedUnion("kind", [
	z.object({
		...vodDrmCommon,
		kind: z.literal("AES"),
		method: z.enum(["AES_128", "SAMPLE_AES"]),
		keyFileUri: text.default(""),
		iv: text,
	}),
	z.object({
		...vodDrmCommon,
		kind: z.literal("CLEARKEY"),
		kid: text.default(""),
	}),
	z.object({
		...vodDrmCommon,
		kind: z.literal("WIDEVINE"),
		kid: text.default(""),
		pssh: text.default(""),
	}),
	z.object({
		...vodDrmCommon,
		kind: z.literal("PLAYREADY"),
		keySource: z.literal("KEY_SEED").optional().catch(undefined),
		method: z.enum(["MPEG_CENC", "PIFF_CTR"]).optional(),
		kid: text.default(""),
		pssh: text,
		wrmHeaderCustomAttributes: playReadyHeaderXml,
	}),
	z.object({
		...vodDrmCommon,
		kind: z.literal("CENC"),
		...fields("kid encryptionMode widevinePssh fairPlayIv").shape,
		playReadyPssh: text,
		playReadyWrmHeaderCustomAttributes: playReadyHeaderXml,
	}),
	z.object({ ...vodDrmCommon, kind: z.literal("FAIRPLAY"), iv: text }),
	z.object({
		...vodDrmCommon,
		kind: z.literal("SPEKE"),
		...fields("kid contentId iv", "", "", { systemIds: strings }).shape,
	}),
]);
const padding = group(fields("unit", "duration"));
const encodedAudioFileConditions = {
	conditions: group(streamConditionSchema),
	streamConditionsMode: draftMuxingConditionMode,
};
const vod = fields(
	"name accountId cloudRegion encoderVersion audioInputFile timing",
	"",
	"audioGuard encoderPsnr",
	{
		...common,
		output: group(vodLocation),
		drm: rows(
			vodDrm.transform((row) => {
				// License URLs stay outside drafts. Keep the dependent header only with PSSH.
				if (row.kind === "CENC" && !row.playReadyPssh?.trim())
					delete row.playReadyWrmHeaderCustomAttributes;
				return row;
			}),
		),
		decodingErrorMode: group(z.enum(["FAIL_ON_ERROR", "DUPLICATE_FRAMES"])),
		videos: rows(vodRendition),
		audioFile: group(
			z.discriminatedUnion("mode", [
				z.object({
					...encodedAudioFileConditions,
					mode: z.literal("PCM"),
					position: z.number().int().nonnegative(),
					filename: text,
					rate: z.number().positive(),
					channelLayout: z.enum(["MONO", "STEREO"]),
					sampleFormat: z.enum(["S16LE", "S24LE", "S32LE"]),
				}),
				z.object({
					...encodedAudioFileConditions,
					mode: z.literal("MP3"),
					position: z.number().int().nonnegative(),
					filename: text,
					bitrate: z.number().nonnegative(),
					rate: z.literal([32000, 44100, 48000]).optional(),
					channelLayout: mpegAudioChannelLayoutSchema
						.optional()
						.catch(undefined),
				}),
				z.object({
					...encodedAudioFileConditions,
					mode: z.literal("PACKED_AUDIO"),
					position: z.number().int().nonnegative(),
					bitrate: z.number().nonnegative(),
					rate: z.number().positive(),
					segmentLength: z.number().nonnegative(),
					segmentNaming: text,
					segmentNamingTemplate: text,
					startOffset: z.number().int().nonnegative().optional(),
				}),
				z.object({
					mode: z.literal("COPY"),
					position: z.number().int().nonnegative(),
					filename: text,
					container: z.enum(["MP4", "PROGRESSIVE_MOV", "PROGRESSIVE_WAV"]),
					sourceCodec: z.enum(["AAC", "PCM"]),
					inspectionId: z.union([z.uuid(), z.literal("")]),
				}),
			]),
		),
		audios: rows(vodRendition),
		filters: vodFilterDrafts,
		inputTimeline: vodInputTimelineDocumentSchema.optional(),
		intakeQc: z
			.object({
				reportId: z.union([z.uuid(), z.literal("")]),
				targetDigest: z.string().regex(/^(?:[0-9a-f]{64})?$/u),
			})
			.optional(),
		inputTimelinePreparation:
			vodInputTimelinePreparationReferenceSchema.optional(),
		standaloneVodAnalysis: group(
			z.discriminatedUnion("mode", [
				z.object({ mode: z.literal("ANALYSIS") }),
				z.object({ mode: z.literal("PREPARE_CLIPS") }),
				z.object({
					mode: z.literal("GENERATE_CLIPS"),
					prompt: z.string().max(4000).refine(draftKeepsText).catch(""),
					subtitles: z.boolean().catch(false),
				}),
			]),
		),
		prewarmedEncoderPoolIds: strings,
		// A restored HEVCv2 profile replaces both the selected mode and
		// its value. Never recover an omitted BCF override from the base.
		internal: group(
			z.strictObject({
				hevcV2: z.union([
					z.strictObject({ bcfVersion: text.nonoptional() }),
					z.strictObject({ useEncoderDefault: z.literal(true) }),
				]),
			}),
		),
		delivery: group(fields("specId onDeviation")),
		qc: group(
			fields("model mirrorPath", "", "vmaf psnr banding only", {
				execution: group(fields("backend profileId localMode", "budgetUsd")),
				gate: group(
					fields("onFail", "", "", {
						rules: rows(
							fields("metric scope", "gte lte", "", {
								renditions: strings,
								severity: z.enum(["WARN", "FAIL"]).optional().catch(undefined),
							}),
						),
					}),
				),
			}),
		),
		inputFiles: rows(
			fields(
				"key inputKey kind credentialId bucket region name displayName",
				"inputDeclarationIndex",
				"",
				{
					path: z.string().max(2048).optional().catch(""),
					purpose: z.literal("FILTER_IMAGE").optional().catch(undefined),
				},
			).transform((file) => {
				const path = file.path;
				if (typeof path !== "string") return file;
				if (file.purpose === "FILTER_IMAGE") {
					return { ...file, path: draftImagePath.parse(path) };
				}
				if (draftKeepsText(path)) return file;
				// Repeated leading slashes are significant in bucket keys.
				const unsignedBucketKey =
					typeof file.kind === "string" &&
					isObjectStorageInput(file.kind) &&
					/^\/{3,}[^/]/u.test(path) &&
					!/[\\\p{Cc}]/u.test(path) &&
					draftKeepsText(path.replace(/^\/+/, "")) &&
					!hasPrivateStorageLocator(path);
				return unsignedBucketKey ? file : { ...file, path: "" };
			}),
		),
		additionalOutputs: rows(vodLocation),
		sources: group(
			fields("", "", "", {
				tracks: rows(
					fields("key inputFile selectionMode encodingKey", "position"),
				),
				fileStreams: rows(fields("fileType key inputFile encodingKey")),
				captionStreams: rows(
					fields(
						"kind key inputFile encodingKey selectionMode",
						"position",
						"",
						{
							channel: z
								.union([
									z.enum(["CC1", "CC3"]),
									z.number().int().min(1).max(63),
								])
								.optional(),
						},
					),
				),
				dolbyStreams: rows(
					fields(
						"kind key inputFile inputFormat videoInputFile metadataInputFile encodingKey",
					),
				),
				hdr10PlusStreams: rows(
					fields(
						"key videoInputFile metadataInputPath selectionMode encodingKey",
						"position",
					),
				),
				trimmingStreams: rows(
					fields(
						"kind key sourceKey encodingKey startTimeCode endTimeCode startPicTiming endPicTiming",
						"offset duration",
					),
				),
				concatenationStreams: rows(
					fields("key encodingKey", "", "", {
						sources: rows(
							fields("sourceKey aspectMode", "position", "isMain", {
								paddingBefore: padding,
								paddingAfter: padding,
							}),
						),
					}).required({ sources: true }),
				),
				encodings: rows(fields("key name cloudRegion encoderVersion")),
				keyframes: rows(fields("key encodingKey", "time")),
				implicitEncodingKeys: group(fields("video audio")),
				audioMixStreams: rows(
					fields("key channelLayout encodingKey", "", "", {
						audioMixChannels: rows(
							fields("sourceKey outputChannelType", "outputChannelNumber", "", {
								sourceChannels: rows(fields("type", "channelNumber gain")),
							}).required({ sourceChannels: true }),
						),
					}).required({ audioMixChannels: true }),
				),
			}),
		),
		subtitles: rows(
			fields("codec source language groupId uri", "", "", {
				label: subtitleLabel,
				trackMetadata,
				webVtt: group(
					fields(
						"cueIdentifierPolicy",
						"",
						"appendOptionalZeroHour ignoreRegion",
						{ styling: group(fields("mode")) },
					),
				),
				conditions: group(streamConditionSchema),
				styling: group(fields("mode")),
				extras: group(extras),
				muxing: group(vodMuxingControls),
			}),
		),
		thumbnails: rows(
			fields(
				"key streamKey pattern unit path aspectMode",
				"height width interval",
				"",
				{
					positions: rows(z.number().finite()),
				},
			),
		),
		sprites: rows(
			fields(
				"key streamKey unit spriteName filename vttName creationMode path aspectMode",
				"distance width height hTiles vTiles imagesPerFile jpegQuality",
			),
		),
		supplements: rows(
			fields(
				"key renditionKey inputFile encodingKey filename smpteTimecodeFlavor characterEncoding ccChannel",
				"distance width height",
				"",
				{
					kind: z.enum([
						"BIF",
						"SCC_CONVERSION",
						"SIDECAR",
						"WEBVTT_SIDECAR",
						"CEA_SCC",
						"CEA_SRT",
						"BURN_IN_ASSA",
						"SCTE35_TRIGGER",
					]),
					base64EncodedMetadata: group(
						z.string().max(5464).refine(draftKeepsText),
					),
					path: z
						.string()
						.max(1024)
						.refine(draftKeepsText)
						.nullable()
						.optional()
						.catch(null),
					acl: group(z.enum(["PRIVATE", "PUBLIC_READ"]).nullable()),
					aspectMode: group(z.enum(["PAD", "CROP", "STRETCH"])),
					errorMode: group(z.enum(["FAIL_ON_ERROR", "CONTINUE_ON_ERROR"])),
					segmentation: group(fields("", "segmentLength")),
					webVttSettings: group(
						fields("positionMode", "", "removeColor removeFlash"),
					),
				},
			),
		),
		kantar: group(
			fields(
				"credentialId channelName contentReference reportPath",
				"licenseId",
				"reportPrivate",
			),
		),
		manifests: group(
			fields("", "", "hls dash", {
				hlsOptions: group(hlsOptions),
				dashOptions: group(dashOptions),
				extra: rows(
					fields(
						"kind key manifestName name acl serverManifestName clientManifestName generationMode language drmKind",
						"",
						"",
						{ hls: group(hlsOptions), dash: group(dashOptions) },
					),
				),
			}),
		),
		startOptions: group(
			fields("encodingMode audioVideoSyncMode", "", "handleVariableInputFps", {
				perTitle: group(
					fields("", "", "", {
						h264: group(perTitle),
						h265: group(perTitle),
						vp9: group(perTitle),
						av1: group(perTitle),
					}),
				),
				aiSceneAnalysis: group(
					fields("filename path", "", "", {
						allSceneBoundaries: group(
							fields("", "", "isEnabled insertCueTags"),
						),
						schedule: rows(fields("", "position maxDeviation duration")),
						outputLanguageCodes: strings,
						regulatoryAdvisories: group(
							z.object({ topics: z.tuple([z.literal("TOBACCO")]) }),
						),
					}),
				),
			}),
		),
	},
);
const liveManifestDestination = group(
	fields("outputKey path acl").required({ outputKey: true, path: true }),
);
const liveHlsManifest = fields(
	"key name manifestName audioGroupId audioLanguage closedCaptions videoMuxingKind audioMuxingKind drmKind masterVersion mediaVersion",
	"timeshift liveEdgeOffset",
	"enabled insertProgramDateTime insertProgramDateTimeExplicit providerDefaultAcl",
	{
		destination: liveManifestDestination,
		detailed: group(hlsDetails.pipe(liveHlsDetailedOptionsSchema.optional())),
		programDateTimeSettings: group(
			fields("source", "", "", {
				placement: group(fields("mode", "interval")),
			}),
		),
	},
);
const liveDashManifest = fields(
	"key name manifestName audioLanguage representationType availabilityStartTimeMode drmKind",
	"timeshift liveEdgeOffset suggestedPresentationDelay minimumUpdatePeriod",
	"enabled providerDefaultAcl",
	{
		destination: liveManifestDestination,
		detailed: group(dashDetails.pipe(liveDashDetailedOptionsSchema.optional())),
	},
);
// DRM keys remain vault references; URLs still use the URL-excluding text schema.
const liveDrmDestination = z
	.object({
		outputKey: text.default(""),
		path: text.default(""),
		acl: text,
	})
	.default({ outputKey: "", path: "" })
	.catch({ outputKey: "", path: "" });
const liveDrmCommon = {
	key: text.default(""),
	muxingKey: text.default(""),
	credentialId: text.default(""),
	destination: liveDrmDestination,
	name: text,
	description: text,
};
const liveDrm = z.discriminatedUnion("kind", [
	z.object({
		...liveDrmCommon,
		kind: z.literal("CENC"),
		kid: text.default(""),
		encryptionMode: text,
		ivSize: text,
		widevine: group(fields("pssh")),
		playReady: group(fields("pssh laUrl")),
		fairPlay: group(z.object({ iv: text.default(""), uri: text.default("") })),
	}),
	z.object({
		...liveDrmCommon,
		kind: z.literal("FAIRPLAY"),
		iv: text.default(""),
		uri: text.default(""),
	}),
	z.object({
		...liveDrmCommon,
		kind: z.literal("SPEKE"),
		contentId: text,
		kid: text,
		iv: text,
		systemIds: z.array(text.default("")).max(100).default([]).catch([]),
	}),
]);
const live = fields(
	"name accountId cloudRegion encoderVersion staticIpId inputKind inputKey",
	"",
	"scte35AdMarkers",
	{
		...common,
		segmentLength: draftMuxingSegmentLength,
		output: group(
			location.extend({
				privateOnS3: flag,
				moq: group(
					fields("key draftVersion", "", "", {
						// The namespace is a tuple. Omit it as a unit if a value
						// cannot be saved, so restore can keep the source tuple.
						trackNamespace: group(
							z.array(z.string().max(2048).refine(draftKeepsText)).max(32),
						),
					}),
				),
			}),
		),
		originPlayback: group(
			z
				.object({
					hls: liveOriginPlaybackSchema.shape.hls.catch(undefined),
					dash: liveOriginPlaybackSchema.shape.dash.catch(undefined),
				})
				.transform(({ hls, dash }) =>
					hls || dash
						? { ...(hls && { hls }), ...(dash && { dash }) }
						: undefined,
				),
		),
		aisaLive: group(
			fields(
				"outputId recordingPath analysisPath esVersion aicaVersion",
				"",
				"enabled useManagedGraph",
			),
		),
		fallbackCloudRegions: strings,
		drm: rows(liveDrm),
		unencryptedMuxingKeys: strings,
		videos: rows(liveRendition),
		audios: rows(liveRendition),
		outputOrder: strings,
		ingestOrder: strings,
		manifestOrder: strings,
		adMarkerOptions: group(
			fields(
				"dashPeriodOption dashEventStreamSignalling",
				"",
				"hlsDisablePreannouncing",
				{ hlsMarkerTypes: strings },
			),
		),
		rtmp: group(fields("inputId")),
		dvbSubtitles: rows(
			fields(
				"key language label inputFormat packaging inputPath",
				"position segmentLength",
				"",
				{
					destination: group(fields("outputKey path acl")),
				},
			),
		),
		archive: group(
			fields("", "", "privateOnS3", {
				pathMode: z.enum(["auto", "manual"]).optional().catch(undefined),
				output: group(location),
				muxing: group(
					fields(
						"key kind streamKey name filename streamConditionsMode",
						"fragmentDuration",
						"",
						{
							additionalStreamKeys: strings,
							destination: group(
								fields("outputKey path acl").required({
									outputKey: true,
									path: true,
								}),
							),
						},
					).required({
						key: true,
						kind: true,
						streamKey: true,
						filename: true,
						destination: true,
					}),
				),
			}).required({ muxing: true }),
		),
		redundantRtmp: group(
			fields("name pointsMode", "delayThreshold", "", {
				ingestPoints: rows(fields("applicationName")),
				staticIngestPoints: rows(fields("name streamKeyType streamKeyId")),
			}),
		),
		srt: group(
			fields(
				"name mode path credentialId",
				"listenerPort callerPort latency keyLength backupDelayThreshold",
				"",
				{
					host,
					backups: rows(
						fields("mode path credentialId", "port latency keyLength", "", {
							host,
						}),
					),
				},
			),
		),
		zixi: group(
			fields(
				"name stream credentialId decryptionType",
				"port latency minBitrate",
				"",
				{ host },
			),
		),
		hlsIn: group(fields("name adMarkersSource")),
		manifests: group(
			fields("", "", "", {
				hls: group(liveHlsManifest),
				dash: group(liveDashManifest),
				additionalHls: rows(
					liveHlsManifest.required({
						key: true,
						enabled: true,
						manifestName: true,
						audioGroupId: true,
						audioLanguage: true,
						videoMuxingKind: true,
						audioMuxingKind: true,
						insertProgramDateTime: true,
					}),
				),
				additionalDash: rows(
					liveDashManifest.required({
						key: true,
						enabled: true,
						manifestName: true,
						audioLanguage: true,
						representationType: true,
						availabilityStartTimeMode: true,
					}),
				),
			}),
		),
		start: group(
			fields("encodingOption liveEncodingMode", "", "", {
				autoRestart: group(
					fields(
						"scheduleExpression",
						"segmentsWrittenTimeout bytesWrittenTimeout framesWrittenTimeout hlsManifestsUpdateTimeout dashManifestsUpdateTimeout",
						"restartOnEncoderError",
					),
				),
				autoShutdown: group(
					fields(
						"",
						"bytesReadTimeoutSeconds streamTimeoutMinutes waitingForFirstConnectTimeoutMinutes",
					),
				),
				reupload: group(
					fields("", "dashManifestInterval muxingInitFileInterval"),
				),
				esam: group(
					fields(
						"acquisitionPointIdentity zoneIdentity poisCredentialId",
						"adAvailOffset",
					),
				),
				adInsertion: group(
					fields(
						"clockSynchronizationMode",
						"",
						"enableEsamMediaPointInsertion",
					),
				),
				cacheControl: group(
					fields("", "", "", {
						hls: group(
							fields("", "", "", {
								multiVariantPlaylist: group(fields("cacheControl")),
								variantPlaylist: group(fields("cacheControl")),
							}),
						),
						dash: group(
							fields("", "", "", {
								timelineManifest: group(fields("cacheControl")),
								templateManifest: group(fields("cacheControl")),
							}),
						),
						segments: group(
							fields("", "", "", {
								initSegment: group(fields("cacheControl")),
								mediaSegment: group(fields("cacheControl")),
							}),
						),
					}),
				),
			}),
		),
		schedule: group(
			fields(
				"streamUpLocal programStartLocal programEndLocal",
				"",
				"enabled slateEnabled",
				{
					slateSource: group(fields("credentialId bucket key").nullable()),
				},
			),
		),
	},
);

// When the title survives screening, its exact generated filenames and directories
// can be reconstructed without admitting any additional text from the draft.
function retainGeneratedFileOutputs(source: unknown, projected: DraftValue) {
	if (
		!draftRecord(source) ||
		!projected.name ||
		typeof projected.name !== "string"
	)
		return;
	const folder = fileJobFolder(projected.name);
	function retain(row: unknown, raw: unknown, key: string, expected: string) {
		if (
			expected.length <= 2048 &&
			draftRecord(row) &&
			draftRecord(raw) &&
			raw[key] === expected
		)
			row[key] = expected;
	}
	const rawOptions = source.startOptions;
	const options = projected.startOptions;
	if (draftRecord(rawOptions) && draftRecord(options))
		retain(options.aiSceneAnalysis, rawOptions.aiSceneAnalysis, "path", folder);
	retain(projected.qc, source.qc, "mirrorPath", folder);
	retain(projected.kantar, source.kantar, "reportPath", folder);
	const rows = projected.videos;
	const rawRows = source.videos;
	if (
		!Array.isArray(rows) ||
		!Array.isArray(rawRows) ||
		rows.length !== rawRows.length
	)
		return;
	const files = rows.map((row) => ({
		height: typeof row?.height === "number" ? row.height : null,
		muxing: {
			kind: typeof row?.muxing?.kind === "string" ? row.muxing.kind : undefined,
		},
	}));
	const names = defaultFileNames(projected.name, files);
	for (const [index, expected] of names.entries())
		retain(rows[index]?.muxing, rawRows[index]?.muxing, "filename", expected);
}
export function projectWizardDraft(
	kind: WizardDraftKind,
	value: unknown,
	liveVersion?: number,
): DraftValue {
	let source = value;
	// A row reused by the audio selector can still carry its original artwork role.
	if (
		kind === "vod" &&
		draftRecord(value) &&
		typeof value.audioInputFile === "string" &&
		Array.isArray(value.inputFiles)
	) {
		source = {
			...value,
			inputFiles: value.inputFiles.map((row: unknown) => {
				if (!draftRecord(row) || row.key !== value.audioInputFile) return row;
				const { purpose: _outdatedRole, ...media } = row;
				return media;
			}),
		};
	}
	const projected = (kind === "vod" ? vod : live).parse(source);
	if (kind === "live" && draftRecord(source)) {
		const legacy = liveVersion !== undefined && liveVersion < 4;
		if (
			source.mirror !== undefined ||
			source.additionalMirrors !== undefined ||
			source.mirrorSet !== undefined ||
			source.invalidMirrorDraft ||
			source.inputKind !== undefined ||
			liveVersion === 4
		) {
			projected.mirrorSet =
				liveVersion === 4 && source.mirrorSet === undefined
					? { invalid: true }
					: projectLiveMirrors(source, legacy);
		}
	}
	if (kind === "vod") {
		retainGeneratedFileOutputs(value, projected);
		const filters = vodFilterDrafts.parse(projected.filters) ?? [];
		const keys = new Set(filters.map((filter) => filter.key));
		for (const renditions of [projected.videos, projected.audios]) {
			if (!Array.isArray(renditions)) continue;
			for (const row of renditions) {
				if (!draftRecord(row) || !draftRecord(row.extras)) continue;
				const attachments = row.extras.filters;
				if (!Array.isArray(attachments)) continue;
				row.extras.filters = attachments.filter(
					(item) =>
						draftRecord(item) &&
						typeof item.filterKey === "string" &&
						keys.has(item.filterKey),
				);
			}
		}
	}
	return projected;
}
function draftRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMuxingDraftPath(path: string): boolean {
	return /(?:^|\.)(?:muxing|(?:extraM|m)uxings\.\*)$/u.test(path);
}

function rawId3TagsFromPlan(value: unknown) {
	const bySource = new Map<string, NonNullable<WizardMuxing["id3Tags"]>>();
	if (!draftRecord(value)) return bySource;
	for (const tracks of [value.videos, value.audios]) {
		if (!Array.isArray(tracks)) continue;
		for (const track of tracks) {
			if (!draftRecord(track)) continue;
			const extras: unknown[] = Array.isArray(track.extraMuxings)
				? track.extraMuxings
				: [];
			for (const muxing of [track.muxing, ...extras]) {
				if (
					draftRecord(muxing) &&
					muxing.kind === "PROGRESSIVE_TS" &&
					typeof muxing.rawId3SourceMuxingKey === "string" &&
					Array.isArray(muxing.id3Tags)
				)
					bySource.set(muxing.rawId3SourceMuxingKey, muxing.id3Tags);
			}
		}
	}
	return bySource;
}

function restoreId3DraftTags(
	value: unknown,
	freshTags: WizardMuxing["id3Tags"],
) {
	const tags = (id3DraftTags.parse(value) ?? []).flatMap(
		(tag): NonNullable<WizardMuxing["id3Tags"]> => {
			if (tag.format === "FRAME_ID") return [{ ...tag, bytes: "" }];
			if (tag.format === "PLAIN_TEXT") return [tag];
			if ("rawBytesAuthored" in tag) return [{ ...tag, bytes: "" }];
			// Imported packets are read-only. Resolve them from their fresh source.
			const original = freshTags?.find(
				(candidate) =>
					candidate.format === "RAW" &&
					!candidate.rawBytesAuthored &&
					candidate.key === tag.key,
			);
			return original ? [original] : [];
		},
	);
	return tags.length ? tags : undefined;
}

/** Missing unsafe leaves retain the fresh base; saved form values never supply secrets. */
export function mergeWizardDraft<T>(
	base: T,
	value: DraftValue,
	kind: WizardDraftKind,
	vodInputOrder?: "authored",
	legacyAdvancedOptions = false,
	legacyPerTitleQuality = false,
): T {
	// Required form leaves retain the fresh base if a stored snapshot is damaged.
	// Every other allowlisted leaf has snapshot semantics: absent means cleared.
	// Excluded secrets are outside the projected base and are never removed here.
	const outputFields = [
		"credentialId",
		"kind",
		"bucket",
		"basePath",
		"name",
		"publicRead",
	];
	const required: Record<string, readonly string[]> = {
		"": [
			"name",
			"accountId",
			"cloudRegion",
			"encoderVersion",
			"output",
			"videos",
			"audios",
			"manifests",
			...(kind === "vod"
				? ["inputFiles", "additionalOutputs", "audioGuard", "timing"]
				: [
						"inputKind",
						"rtmp",
						"redundantRtmp",
						"srt",
						"zixi",
						"hlsIn",
						"start",
						"segmentLength",
						"scte35AdMarkers",
						"schedule",
					]),
		],
		output: outputFields,
		"output.moq": ["key", "draftVersion", "trackNamespace"],
		"additionalOutputs.*": outputFields,
		"archive.output": outputFields,
		"inputFiles.*": [
			"key",
			"inputKey",
			"kind",
			"credentialId",
			"bucket",
			"path",
		],
		"videos.*": ["height", "bitrate", ...(kind === "live" ? ["codec"] : [])],
		"audios.*": ["bitrate", "rate", ...(kind === "live" ? ["codec"] : [])],
		rtmp: ["inputId"],
		redundantRtmp: ["name", "pointsMode", "ingestPoints", "staticIngestPoints"],
		"redundantRtmp.ingestPoints.*": ["applicationName"],
		"redundantRtmp.staticIngestPoints.*": [
			"name",
			"streamKeyType",
			"streamKeyId",
		],
		srt: [
			"name",
			"mode",
			"host",
			"listenerPort",
			"path",
			"credentialId",
			"keyLength",
			"backups",
		],
		"srt.backups.*": ["mode", "host", "path", "credentialId"],
		zixi: ["name", "host", "stream", "credentialId", "decryptionType"],
		hlsIn: ["name", "adMarkersSource"],
		start: ["autoRestart", "autoShutdown", "reupload"],
		"start.autoRestart": ["scheduleExpression", "restartOnEncoderError"],
		manifests: ["hls", "dash"],
		"manifests.hls": [
			"enabled",
			"manifestName",
			"audioGroupId",
			"audioLanguage",
			"videoMuxingKind",
			"audioMuxingKind",
			"insertProgramDateTime",
		],
		"manifests.dash": [
			"enabled",
			"manifestName",
			"audioLanguage",
			"representationType",
			"availabilityStartTimeMode",
		],
		delivery: ["specId"],
		infrastructure: ["infrastructureId", "cloudRegion"],
		qc: ["vmaf", "psnr", "model"],
		"qc.gate": ["rules", "onFail"],
		"qc.gate.rules.*": ["metric", "scope", "gte"],
		archive: ["muxing"],
		"archive.muxing": ["key", "kind", "streamKey", "filename", "destination"],
		"archive.muxing.destination": ["outputKey", "path"],
		"sources.tracks.*": ["key", "inputFile", "selectionMode", "position"],
		"sources.fileStreams.*": ["key", "inputFile"],
		"sources.captionStreams.*": ["key", "inputFile", "kind"],
		"sources.dolbyStreams.*": ["kind", "key"],
		"sources.hdr10PlusStreams.*": [
			"key",
			"videoInputFile",
			"metadataInputPath",
			"selectionMode",
		],
		"sources.trimmingStreams.*": ["kind", "key", "sourceKey"],
		"sources.concatenationStreams.*": ["key", "sources"],
		"sources.concatenationStreams.*.sources.*": ["sourceKey"],
		"sources.encodings.*": ["key", "name"],
		"sources.keyframes.*": ["key", "time"],
		"sources.audioMixStreams.*": ["key", "audioMixChannels"],
		"sources.audioMixStreams.*.audioMixChannels.*": [
			"sourceKey",
			"outputChannelType",
			"sourceChannels",
		],
		"subtitles.*": ["source"],
		"thumbnails.*": ["key", "streamKey"],
		"sprites.*": ["key", "streamKey", "distance", "filename"],
		"supplements.*": ["kind", "key"],
		kantar: ["credentialId", "channelName", "contentReference", "reportPath"],
		nielsen: ["pcmToId3TaggingEnabled", "distributorId"],
		"startOptions.aiSceneAnalysis": ["filename", "path"],
		schedule: [
			"enabled",
			"streamUpLocal",
			"programStartLocal",
			"programEndLocal",
			"slateEnabled",
			"slateSource",
		],
		"schedule.slateSource": ["credentialId", "bucket", "key"],
	};
	const preservesLegacyField = (path: string, key: string) => {
		// Older VOD snapshots could not express either field. Within a
		// retained codec row, absence was not an intentional clear.
		if (
			legacyPerTitleQuality &&
			kind === "vod" &&
			path.startsWith("startOptions.perTitle.") &&
			(key === "targetQualityQp" || key === "resolutionScaleFactor")
		)
			return true;
		if (!legacyAdvancedOptions) return false;
		if (path === "" && key === "supplements") return true;
		if (
			path === "audios.*" &&
			(key === "dolbyDigitalMetadata" || key === "atmosPreprocessing")
		)
			return true;
		if (path === "drm.*" && key === "description") return true;
		if (path.endsWith(".colorConfig"))
			return advancedColorFields.split(" ").includes(key);
		if (key === "colorConfig") return true;
		return (
			isMuxingDraftPath(path) &&
			[
				"id3Tags",
				"rawId3SourceMuxingKey",
				"minimumSegmentLength",
				"tsConfiguration",
				"broadcastTsConfiguration",
			].includes(key)
		);
	};
	// Bind read-only packets to their original plan, even if a height change
	// reassigns the same derived muxing key to another rendition.
	const freshId3BySource =
		kind === "vod" ? rawId3TagsFromPlan(base) : undefined;
	const merge = (
		previous: unknown,
		next: unknown,
		safePrevious: unknown,
		path = "",
	): unknown => {
		if (next === undefined) return previous;
		// Restore omitted overlay content from the same filter in the fresh preset.
		if (kind === "vod" && path === "filters" && Array.isArray(next)) {
			const original = Array.isArray(previous) ? previous : [];
			return next.map((item) => {
				if (
					!draftRecord(item) ||
					(item.kind !== "TEXT" && !legacyAdvancedOptions)
				)
					return item;
				const matched = original.find(
					(row) =>
						draftRecord(row) && row.kind === item.kind && row.key === item.key,
				);
				const { name, description, ...definition } = draftRecord(matched)
					? matched
					: {};
				const metadata = legacyAdvancedOptions ? { name, description } : {};
				return item.kind === "TEXT"
					? restoreTextFilterDraft(
							{
								...(matched ? definition : { text: "", x: "0", y: "0" }),
								...metadata,
							},
							item,
						)
					: { ...metadata, ...item };
			});
		}
		if (path === "drm" && Array.isArray(next)) {
			const bindings = ["kind", "muxingKey", "credentialId"] as const;
			const previousRows = Array.isArray(previous) ? previous : [];
			const safeRows = Array.isArray(safePrevious) ? safePrevious : [];
			return next.map((item) => {
				if (!draftRecord(item)) return item;
				const sameBinding = (candidate: unknown) =>
					draftRecord(candidate) &&
					candidate.key === item.key &&
					(kind === "vod" ||
						(typeof item.key === "string" && item.key !== "")) &&
					bindings.every(
						(field) =>
							typeof item[field] === "string" &&
							item[field] !== "" &&
							candidate[field] === item[field],
					);
				return merge(
					previousRows.find(sameBinding),
					item,
					safeRows.find(sameBinding),
					"drm.*",
				);
			});
		}
		if (Array.isArray(next))
			return next.map((item, index) =>
				merge(
					Array.isArray(previous)
						? (previous[index] ?? previous[0])
						: undefined,
					item,
					Array.isArray(safePrevious)
						? (safePrevious[index] ?? safePrevious[0])
						: undefined,
					`${path}.*`,
				),
			);
		if (draftRecord(next)) {
			const result: DraftValue =
				previous !== null &&
				typeof previous === "object" &&
				!Array.isArray(previous)
					? { ...previous }
					: {};
			// This is a complete allowlisted snapshot. Missing safe properties mean
			// the operator disabled them; only excluded leaves retain the fresh base.
			const safe =
				safePrevious &&
				typeof safePrevious === "object" &&
				!Array.isArray(safePrevious)
					? (safePrevious as DraftValue)
					: {};
			const requiredFields =
				path === "qc.gate.rules.*" &&
				(next.metric ?? result.metric) === "CAMBI_MAX"
					? ["metric", "scope"]
					: required[path];
			// Older copies could not record an omitted ACL. Retain that intent
			// only for the original credential, never for fresh file drafts.
			const keepOmittedAcl =
				kind === "vod" &&
				path === "output" &&
				safe.explicitPrivateAcl === false &&
				next.publicRead === false &&
				next.kind === safe.kind &&
				next.credentialId === safe.credentialId;
			for (const key of Object.keys(safe))
				if (
					(!Object.hasOwn(next, key) || next[key] === undefined) &&
					!(keepOmittedAcl && key === "explicitPrivateAcl") &&
					!requiredFields?.includes(key) &&
					!preservesLegacyField(path, key)
				)
					delete result[key];
			for (const [key, item] of Object.entries(next)) {
				if (item === undefined) continue;
				if (
					kind === "vod" &&
					key === "id3Tags" &&
					next.kind === "PROGRESSIVE_TS" &&
					isMuxingDraftPath(path)
				) {
					const sourceKey = next.rawId3SourceMuxingKey;
					result[key] = restoreId3DraftTags(
						item,
						typeof sourceKey === "string"
							? freshId3BySource?.get(sourceKey)
							: undefined,
					);
					continue;
				}
				result[key] = merge(
					result[key],
					item,
					safe[key],
					path ? `${path}.${key}` : key,
				);
			}
			return result;
		}
		return next;
	};
	// Older VOD drafts without a version used STABLE, independently of new-form defaults.
	const snapshot =
		kind === "vod" && value.encoderVersion === undefined
			? { ...value, encoderVersion: "STABLE" }
			: value;
	const baseDraft = projectWizardDraft(kind, base);
	const restored =
		kind === "vod" && vodInputOrder !== "authored"
			? restoreCopiedHdrInputs(
					snapshot,
					baseDraft,
					draftRecord(base) ? base.copiedPictureSource : undefined,
				)
			: snapshot;
	if (kind === "live" && draftRecord(base)) {
		// Do not let the generic array merger see any mirror. Its fallback
		// deliberately uses the previous row at the same index for other forms.
		const { mirrorSet, mirror, mirrorKey, additionalMirrors, ...fields } =
			restored;
		const {
			mirror: _first,
			mirrorKey: _firstKey,
			additionalMirrors: _other,
			invalidMirrorDraft: _invalid,
			...fresh
		} = base;
		const saved =
			mirrorSet ??
			projectLiveMirrors({ mirror, mirrorKey, additionalMirrors }, true);
		return Object.assign(
			merge(fresh, fields, baseDraft) as object,
			restoreLiveMirrors(base as unknown as LiveWizardState, saved),
		) as T;
	}
	return merge(base, restored, baseDraft) as T;
}

/** Old copies used the provider declaration order as the implicit video input. */
function restoreCopiedHdrInputs(
	snapshot: DraftValue,
	base: DraftValue,
	copiedPictureSource: unknown,
): DraftValue {
	if (
		!draftRecord(base.sources) ||
		!Array.isArray(base.sources.hdr10PlusStreams) ||
		!base.sources.hdr10PlusStreams.length ||
		!Array.isArray(base.inputFiles) ||
		!Array.isArray(snapshot.inputFiles)
	)
		return snapshot;
	const primary = base.inputFiles[0];
	const first = snapshot.inputFiles[0];
	if (!draftRecord(primary) || !draftRecord(first)) return snapshot;
	const records = (value: unknown) =>
		Array.isArray(value) ? value.filter(draftRecord) : [];
	const copySources = records(base.sources.hdr10PlusStreams);
	// Fresh Copy identifies what actually supplied row zero: a declared ordinary
	// ingest or the leaf of the named main picture. Editing a file in place
	// cannot turn an independent ordinary ingest into the first HDR rendition.
	const originalSource =
		typeof copiedPictureSource === "string"
			? copiedPictureSource
			: copiedPictureSource === null
				? undefined
				: copySources.find((stream) => stream.videoInputFile === primary.key)
						?.key;
	// The named source carries its own picture binding. If the original
	// first media object survives, implicit renditions still use that object.
	// A file key alone can be recycled for another account, bucket or path.
	const originalPictureStillFirst = [
		"key",
		"inputKey",
		"kind",
		"credentialId",
		"bucket",
		"path",
		"region",
	].every((field) => first[field] === primary[field]);
	let primaryKey = primary.key;
	let firstOwnsImplicitAudio = false;
	if (
		originalSource &&
		!originalPictureStillFirst &&
		draftRecord(snapshot.sources)
	) {
		const sources = snapshot.sources;
		const declarations = [
			"tracks",
			"fileStreams",
			"dolbyStreams",
			"hdr10PlusStreams",
		].flatMap((name) => records(sources[name]));
		const trims = records(sources.trimmingStreams);
		const concats = records(sources.concatenationStreams);
		const mixes = records(sources.audioMixStreams);
		const declaredKeys = new Set(
			[...declarations, ...trims, ...concats, ...mixes].map((row) => row.key),
		);
		const usesImplicit = (kind: "video" | "audio", renditions: unknown) => {
			const key = availableImplicitTrackKey(declaredKeys, kind);
			return (
				records(renditions).some(
					(row) =>
						!draftRecord(row.extras) ||
						row.extras.source === undefined ||
						row.extras.source === key,
				) ||
				trims.some((row) => row.sourceKey === key) ||
				concats.some((row) =>
					records(row.sources).some((part) => part.sourceKey === key),
				) ||
				mixes.some((row) =>
					records(row.audioMixChannels).some((part) => part.sourceKey === key),
				)
			);
		};
		// When the original plan supplied only a named picture, any ordinary
		// ingest authored in the saved form reads its first file. Promoting the
		// named picture must preserve the independent ordinary audio binding.
		const namedPicture = typeof copiedPictureSource === "string";
		const savedOwnsPrimary =
			namedPicture && usesImplicit("video", snapshot.videos);
		firstOwnsImplicitAudio =
			namedPicture && usesImplicit("audio", snapshot.audios);
		if (savedOwnsPrimary) primaryKey = first.key;
		else {
			let binding = declarations.find(
				(source) => source.key === originalSource,
			);
			if (!binding) {
				// A removed stream may leave its file key available for a different
				// object. Prefer the replacement source named by the saved rendition.
				const firstVideo = records(snapshot.videos)[0];
				const selected = mainPictureSourceKey(
					draftRecord(firstVideo?.extras)
						? firstVideo.extras.source
						: undefined,
					sources,
				);
				binding = declarations.find((source) => source.key === selected);
			}
			primaryKey = binding?.videoInputFile ?? binding?.inputFile ?? primary.key;
		}
	}
	const index = snapshot.inputFiles.findIndex(
		(f) => draftRecord(f) && f.key === primaryKey,
	);
	if (index < 0) return snapshot;
	// Declaration order belongs to the provider input, independently of which
	// file on it is currently being edited.
	const originalFiles = records(base.inputFiles);
	const byRow = new Map(originalFiles.map((file) => [file.key, file]));
	const byInput = new Map(
		originalFiles.map((file) => [file.inputKey, file.inputDeclarationIndex]),
	);
	const files = snapshot.inputFiles.map((f) => {
		if (!draftRecord(f)) return f;
		const row = byRow.get(f.key);
		const rank =
			row && row.inputKey === f.inputKey
				? row.inputDeclarationIndex
				: byInput.get(f.inputKey);
		return rank === undefined ? f : { inputDeclarationIndex: rank, ...f };
	});
	if (index > 0) files.unshift(...files.splice(index, 1));
	// Promoting a replacement HDR picture must keep an unchanged copied audio
	// master, including the implicit audio that previously shared the picture.
	const copiedAudioKey = base.audioInputFile ?? primary.key;
	const audioInputFile =
		snapshot.audioInputFile ??
		(index > 0 && (first.key === copiedAudioKey || firstOwnsImplicitAudio)
			? first.key
			: undefined);
	return {
		...snapshot,
		...(audioInputFile !== undefined ? { audioInputFile } : {}),
		inputFiles: files,
	};
}

export type WizardDraft = {
	step: number;
	value: DraftValue;
	vodInputOrder?: "authored";
	legacyVodFilters?: true;
	legacyRenditions?: true;
	legacyAdvancedOptions?: true;
	legacyBandingSettings?: true;
	legacyPerTitleQuality?: true;
	legacyVodOutputAcl?: true;
	legacyVodAudioLanguage?: true;
};

/** Older writers omitted stream conditions and HE-AAC signaling. Only reattach those
 * fields to an identified rendition. A replaced or renamed legacy row is ambiguous. */
function recoverRenditionSettings(
	base: unknown,
	kind: WizardDraftKind,
	draft: WizardDraft,
): DraftValue | null {
	if (!draft.legacyRenditions) return draft.value;
	const original = projectWizardDraft(kind, base);
	const value = { ...draft.value };
	for (const field of ["videos", "audios", "subtitles"]) {
		const rows = original[field],
			saved = value[field];
		if (
			!Array.isArray(rows) ||
			!rows.some((r) => r.conditions !== undefined || r.signaling !== undefined)
		)
			continue;
		if (!Array.isArray(saved)) continue;
		function identity(row: DraftValue): string {
			if (draftRecord(row.extras) && typeof row.extras.key === "string")
				return `key:${row.extras.key}`;
			const { conditions: _conditions, signaling: _signaling, ...rest } = row;
			return `row:${JSON.stringify(rest)}`;
		}
		const byId = new Map(rows.map((row) => [identity(row), row]));
		const savedIds = new Set(saved.map(identity));
		if (byId.size !== rows.length || savedIds.size !== saved.length)
			return null;
		if (
			saved.some((row) => !byId.has(identity(row))) &&
			rows.some(
				(row) =>
					(row.conditions !== undefined || row.signaling !== undefined) &&
					!savedIds.has(identity(row)),
			)
		)
			return null;
		value[field] = saved.map((row) => {
			const prior = byId.get(identity(row));
			if (!prior) return row;
			return {
				...(prior.conditions !== undefined
					? { conditions: prior.conditions }
					: {}),
				...(prior.signaling !== undefined && prior.codec === row.codec
					? { signaling: prior.signaling }
					: {}),
				...row,
			};
		});
	}
	return value;
}

function restoreMetadata<T>(base: T, value: DraftValue): T {
	const { name, labels } = value;
	return {
		...base,
		...(typeof name === "string" ? { name } : {}),
		...(Array.isArray(labels) &&
		labels.every((label) => typeof label === "string")
			? { labels }
			: {}),
	};
}

export function legacyLiveMetadataOnly(
	base: unknown,
	draft?: WizardDraft | null,
): boolean {
	return (
		!!draft?.legacyRenditions &&
		recoverRenditionSettings(base, "live", draft) === null
	);
}
export function restoreLiveWizardDraft<T extends LiveWizardState>(
	base: T,
	draft: WizardDraft,
): T {
	const value = recoverRenditionSettings(base, "live", draft);
	const restored =
		value === null
			? restoreMetadata(base, draft.value)
			: mergeWizardDraft(
					base,
					value,
					"live",
					undefined,
					draft.legacyAdvancedOptions,
				);
	if (value === null) {
		// A metadata-only fallback must not silently reintroduce base mirrors.
		const mirrors = projectLiveMirrors(draft.value);
		if (
			base.mirror ||
			base.additionalMirrors?.length ||
			"invalid" in mirrors ||
			mirrors.rows.length
		) {
			delete restored.mirror;
			delete restored.mirrorKey;
			delete restored.additionalMirrors;
			restored.invalidMirrorDraft = true;
		}
	}
	return clearUnsupportedLiveDrmAcls(syncArchivePath(restored));
}

/** V1 omitted non-watermark filters and audio attachments. An edit, detach and
 * unchanged preset can therefore produce exactly the same saved data. */
function missingLegacyFilters(base: WizardState, draft: WizardDraft): boolean {
	return (
		!!draft.legacyVodFilters &&
		(base.filters ?? []).some((f) => f.kind !== "WATERMARK")
	);
}
export function legacyVodMetadataOnly(
	base: WizardState,
	draft?: WizardDraft | null,
): boolean {
	return (
		!!draft &&
		(missingLegacyFilters(base, draft) ||
			recoverRenditionSettings(base, "vod", draft) === null)
	);
}

/** Older writers stored the QC-only intent but omitted banding settings. */
function recoverLegacyBanding(
	base: WizardState,
	value: DraftValue,
): DraftValue {
	if (!draftRecord(value.qc)) return value;
	const qc = { ...value.qc };
	const gate = draftRecord(qc.gate) ? qc.gate : undefined;
	const savedRules = Array.isArray(gate?.rules) ? gate.rules : undefined;
	const cloud = draftRecord(qc.execution) && qc.execution.backend === "CLOUD";
	// A disabled VMAF job can retain only:true. Recover banding from the
	// preset or a saved CAMBI rule, which actually identifies the measure.
	if (
		qc.banding === undefined &&
		!cloud &&
		(base.qc?.banding === true ||
			savedRules?.some(
				(rule: unknown) => draftRecord(rule) && rule.metric === "CAMBI_MAX",
			))
	) {
		qc.banding = true;
	}
	if (gate && savedRules) {
		const rules = savedRules.map((rule: unknown) => {
			if (!draftRecord(rule) || rule.metric !== "CAMBI_MAX") return rule;
			const targets = Array.isArray(rule.renditions)
				? new Set(rule.renditions)
				: new Set();
			const matches = base.qc?.gate?.rules.filter(
				(original) =>
					original.metric === "CAMBI_MAX" &&
					original.scope === rule.scope &&
					new Set(original.renditions).size === targets.size &&
					(original.renditions ?? []).every((key) => targets.has(key)),
			);
			const original = matches?.length === 1 ? matches[0] : undefined;
			if (original?.metric !== "CAMBI_MAX") return rule;
			return {
				...rule,
				lte: rule.lte ?? original.lte,
				severity: rule.severity ?? original.severity,
			};
		});
		qc.gate = { ...gate, rules };
	}
	return { ...value, qc };
}

export function restoreVodWizardDraft(
	base: WizardState,
	draft: WizardDraft,
	replacements?: ProtectedVodCopyReplacements,
): WizardState {
	let value = missingLegacyFilters(base, draft)
		? null
		: recoverRenditionSettings(base, "vod", draft);
	if (value && draft.legacyBandingSettings) {
		value = recoverLegacyBanding(base, value);
	}
	if (Array.isArray(value?.inputFiles) && replacements) {
		const inputFields = [
			"inputKey",
			"kind",
			"credentialId",
			"bucket",
			"region",
		] as const;
		const sameInput = (
			file: WizardInputFile | undefined,
			saved: DraftValue,
		): file is WizardInputFile =>
			!!file && inputFields.every((field) => file[field] === saved[field]);
		const baseFiles = new Map(base.inputFiles.map((file) => [file.key, file]));
		const repairedFiles = new Set<string>();
		const unchangedFiles = new Set<string>();
		const inputFiles = value.inputFiles.map((saved: unknown) => {
			if (!draftRecord(saved) || typeof saved.key !== "string") return saved;
			const original = baseFiles.get(saved.key);
			let file = saved;
			if (sameInput(original, saved)) {
				if (saved.path === original.path) unchangedFiles.add(saved.key);
				// An input label belongs to the shared HTTPS input resource.
				if (
					saved.name === "" &&
					original.name &&
					original.kind === "HTTPS" &&
					replacements.protectedInputKeys.has(original.inputKey)
				)
					file = { ...saved, name: original.name };
			}
			const replacement = replacements.inputFiles.get(saved.key);
			if (saved.path !== "" || !sameInput(replacement, saved)) return file;
			repairedFiles.add(saved.key);
			return { ...file, path: replacement.path };
		});
		const sources = value.sources;
		if (draftRecord(sources) && Array.isArray(sources.hdr10PlusStreams)) {
			const hdr10PlusStreams = sources.hdr10PlusStreams.map(
				(saved: unknown) => {
					if (!draftRecord(saved) || typeof saved.videoInputFile !== "string")
						return saved;
					const pictureReplaced = repairedFiles.has(saved.videoInputFile);
					const sidecarWithheld =
						typeof saved.key === "string" &&
						replacements.hdr10PlusMetadataKeys.has(saved.key) &&
						saved.metadataInputPath === "" &&
						unchangedFiles.has(saved.videoInputFile);
					if (!pictureReplaced && !sidecarWithheld) return saved;
					// A fresh picture needs a matching sidecar. With the same picture,
					// only a withheld blank sidecar is filled.
					const replacement = base.sources?.hdr10PlusStreams?.find(
						(row) =>
							row.key === saved.key &&
							row.videoInputFile === saved.videoInputFile,
					);
					return {
						...saved,
						metadataInputPath: replacement?.metadataInputPath ?? "",
					};
				},
			);
			value = {
				...value,
				sources: { ...sources, hdr10PlusStreams },
				inputFiles,
			};
		} else value = { ...value, inputFiles };
	}
	if (value === null) return restoreMetadata(base, draft.value);
	const restored = mergeWizardDraft(
		base,
		value,
		"vod",
		draft.vodInputOrder,
		draft.legacyAdvancedOptions,
		draft.legacyPerTitleQuality,
	);
	// Old VOD drafts omitted each primary manifest's implicit language,
	// including on imported plans. Pin only the enabled manual outputs so
	// resaving them retains their tags while new forms keep the shared default.
	if (draft.legacyVodAudioLanguage && draftRecord(value.manifests)) {
		const { hlsOptions, dashOptions } = restored.manifests;
		if (
			value.manifests.hls === true &&
			hlsOptions?.generationMode !== "DEFAULT" &&
			hlsOptions?.audioLanguage === undefined
		)
			restored.manifests.hlsOptions = { ...hlsOptions, audioLanguage: "en" };
		if (
			value.manifests.dash === true &&
			dashOptions?.generationMode !== "DEFAULT" &&
			dashOptions?.audioLanguage === undefined
		)
			restored.manifests.dashOptions = { ...dashOptions, audioLanguage: "ja" };
	}
	// Before the private default, an unchecked ACL in a new or public-based
	// draft meant omission. An imported explicit grant or omission already
	// has its own provenance in the base. Do not reinterpret a newer choice.
	if (
		draft.legacyVodOutputAcl &&
		base.output.explicitPrivateAcl === undefined &&
		restored.output.explicitPrivateAcl === undefined &&
		restored.output.publicRead === false &&
		outputKindHasAcl(restored.output.kind)
	) {
		restored.output = { ...restored.output, explicitPrivateAcl: false };
	}
	// Older drafts omitted storage account pins. Keep the loaded preset's
	// constraint by credential, even after mirror removal or reordering.
	const pins = new Map<string, string>();
	for (const output of [base.output, ...base.additionalOutputs])
		if (
			output.kind === "AZURE" &&
			output.credentialId &&
			output.expectedAccountName
		)
			pins.set(output.credentialId, output.expectedAccountName);
	if (!pins.size) return restored;
	function retainPin<T extends WizardState["additionalOutputs"][number]>(
		output: T,
	): T {
		const pin = output.kind === "AZURE" && pins.get(output.credentialId);
		return pin ? { ...output, expectedAccountName: pin } : output;
	}
	return {
		...restored,
		output: retainPin(restored.output),
		additionalOutputs: restored.additionalOutputs.map(retainPin),
	};
}
const draftHash = z.string().regex(/^[a-f0-9]{64}$/);
const liveMigration = z.object({
	legacyRevision: draftHash,
	legacyProjection: draftHash.optional(),
	legacyReceipt: draftHash.optional(),
});
export type LiveDraftMigration = z.infer<typeof liveMigration>;
const envelope = z
	.object({
		version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
		vodInputOrder: z.literal("authored").optional(),
		...liveMigration.partial().shape,
		renditionSettings: z.literal("complete").optional(),
		advancedOptions: z.literal("complete").optional(),
		bandingSettings: z.literal("complete").optional(),
		perTitleQuality: z.literal("complete").optional(),
		vodOutputAcl: z.literal("complete").optional(),
		vodAudioLanguage: z.literal("und").optional(),
		kind: z.enum(["vod", "live"]),
		savedAt: z.number().finite(),
		step: z.number().int().min(0).max(8),
		value: z.unknown(),
	})
	.refine((record) =>
		record.kind === "live"
			? record.version !== 1 || record.step <= 7
			: record.step <= 7 && (record.version === 1 || record.version === 3),
	);

/** A protected projection changes the old plan fingerprint. The copied job
 * itself still identifies the same draft family within one account. */
export function copiedJobDraftSlot(
	identity: [string, string],
	jobId: string,
	canonicalKey: string,
	storage: Pick<Storage, "getItem" | "key" | "length">,
	now = Date.now(),
) {
	function savedAt(slot: string) {
		try {
			const raw = storage.getItem(slot);
			if (!raw || raw.length > WIZARD_DRAFT_MAX_SIZE) return;
			const record = envelope.parse(JSON.parse(raw));
			if (
				record.kind === "vod" &&
				record.savedAt <= now &&
				now - record.savedAt < WIZARD_DRAFT_TTL &&
				draftRecord(record.value)
			)
				return record.savedAt;
		} catch {
			// Inspection never overwrites a slot owned by another open form.
		}
	}
	const prefix = draftKey(identity, "vod", `job:${jobId}:`).slice(0, -2);
	try {
		if (
			savedAt(canonicalKey) !== undefined ||
			savedAt(`${canonicalKey}:working`) !== undefined
		)
			return canonicalKey;
		let newest = { key: canonicalKey, savedAt: -Infinity };
		for (let index = 0; index < storage.length; index++) {
			const slot = storage.key(index);
			if (
				!slot?.startsWith(prefix) ||
				!/^[a-f\d]{1,8}"\](?::working)?$/u.test(slot.slice(prefix.length))
			)
				continue;
			const time = savedAt(slot);
			if (time !== undefined && time > newest.savedAt)
				newest = { key: slot.replace(/:working$/u, ""), savedAt: time };
		}
		return newest.key;
	} catch {
		return canonicalKey;
	}
}
// Version 2 separates packaging from manifests in the Live navigation only.
const LEGACY_LIVE_STEPS = [0, 1, 2, 3, 6, 5, 7, 8] as const;
export function previousLiveSlot(key: string) {
	const prefix = "bitovp.wizard-draft:v4:";
	return key.startsWith(prefix)
		? `bitovp.wizard-draft:${key.slice(prefix.length)}`
		: null;
}
// Keep the fingerprint of the original record across autosaves. A second tab
// running an earlier client can write an unrelated revision to the old slot.
function liveMigrationFor(
	key: string,
	store: DraftStorage,
	capture = false,
	restore?: LiveDraftMigration,
): LiveDraftMigration | undefined {
	const legacy = previousLiveSlot(key);
	if (!legacy) return;
	const current = store.getItem(key);
	if (current !== null) {
		try {
			if (current.length > WIZARD_DRAFT_MAX_SIZE) return;
			return liveMigration.safeParse(JSON.parse(current)).data;
		} catch {
			return;
		}
	}
	if (!capture) return;
	const raw = store.getItem(legacy);
	if (!raw || raw.length > WIZARD_DRAFT_MAX_SIZE) return;
	const legacyRevision = synchronousSha256(raw);
	return restore?.legacyRevision === legacyRevision
		? restore
		: { legacyRevision };
}
/** Prefer the V4 slot. Suppress only the legacy revision actually retired. */
export function wizardDraftReadSlot(
	key: string,
	storage: DraftStorage = localStorage,
) {
	const legacy = previousLiveSlot(key);
	if (!legacy || storage.getItem(key) !== null) return key;
	const raw = storage.getItem(legacy);
	if (raw === null) return key;
	const retired = storage.getItem(`${key}:migrated`);
	return retired &&
		raw.length <= WIZARD_DRAFT_MAX_SIZE &&
		synchronousSha256(raw) === retired
		? key
		: legacy;
}
export function discardWizardDraft(key: string, storage?: DraftStorage) {
	try {
		const store = storage ?? localStorage;
		const slot = wizardDraftReadSlot(key, store);
		// Deleting the newer slot must not revive a legacy destination. Leave
		// the legacy copy untouched for rollback. Write the marker first so a
		// quota failure retains the new draft rather than exposing an old one.
		const retired = liveMigrationFor(key, store)?.legacyRevision;
		if (retired) store.setItem(`${key}:migrated`, retired);
		store.removeItem(slot);
	} catch {
		/* Browser storage is best effort. */
	}
}
export function writeWizardDraft(
	key: string,
	kind: WizardDraftKind,
	value: unknown,
	step: number,
	storage?: DraftStorage,
	now = Date.now(),
	restore?: LiveDraftMigration,
) {
	try {
		// Capture the revision checked under the shared lock before projecting
		// the new value. Later autosaves carry this same fingerprint forward.
		const migration =
			kind === "live"
				? liveMigrationFor(key, storage ?? localStorage, true, restore)
				: undefined;
		const projected = projectWizardDraft(
			kind,
			publicHdrSourceProjection(value, "draft"),
		);
		if (kind === "live" && !projected.mirrorSet)
			projected.mirrorSet = projectLiveMirrors({});
		const hasInputOrder = kind === "vod" && Array.isArray(projected.inputFiles);
		const record = envelope.parse({
			version: kind === "live" ? 4 : 3,
			...migration,
			renditionSettings: "complete",
			advancedOptions: "complete",
			...(kind === "vod"
				? {
						bandingSettings: "complete",
						perTitleQuality: "complete",
						vodOutputAcl: "complete",
						vodAudioLanguage: "und",
					}
				: {}),
			...(hasInputOrder ? { vodInputOrder: "authored" } : {}),
			kind,
			savedAt: now,
			step,
			value: projected,
		});
		const serialized = JSON.stringify(record);
		if (serialized.length <= WIZARD_DRAFT_MAX_SIZE) {
			(storage ?? localStorage).setItem(key, serialized);
			return serialized;
		}
	} catch {
		/* Invalid/oversized forms and quota failures must not interrupt editing. */
	}
}
export function readWizardDraft(
	key: string,
	kind: WizardDraftKind,
	storage?: DraftStorage,
	now = Date.now(),
): WizardDraft | null {
	return readWizardDraftRecord(key, kind, storage, now)?.draft ?? null;
}
/** Scrub stored TextFilter expressions without changing the age or legacy fields of the draft. */
function scrubStoredTextFilterExpressions(value: unknown): unknown {
	if (!draftRecord(value) || !Array.isArray(value.filters)) return value;
	let changed = false;
	const filters = value.filters.map((filter: unknown) => {
		if (
			!draftRecord(filter) ||
			filter.kind !== "TEXT" ||
			!Object.hasOwn(filter, "fontSizeExpression")
		)
			return filter;
		const fontSizeExpression = projectDraftFontSizeExpression(
			filter.fontSizeExpression,
		);
		if (fontSizeExpression === filter.fontSizeExpression) return filter;
		changed = true;
		return { ...filter, fontSizeExpression };
	});
	return changed ? { ...value, filters } : value;
}

export function readWizardDraftRecord(
	key: string,
	kind: WizardDraftKind,
	storage?: DraftStorage,
	now = Date.now(),
	mode: "read" | "snapshot" = "read",
): {
	draft: WizardDraft;
	serialized: string;
	savedAt: number;
	legacySlot?: string;
} | null {
	try {
		const slot = wizardDraftReadSlot(key, storage);
		let serialized = (storage ?? localStorage).getItem(slot);
		if (!serialized) return null;
		if (serialized.length > WIZARD_DRAFT_MAX_SIZE) throw new Error("size");
		const record = envelope.parse(JSON.parse(serialized));
		if (
			record.kind !== kind ||
			record.savedAt > now ||
			now - record.savedAt >= WIZARD_DRAFT_TTL
		)
			throw new Error("expired");
		const step =
			kind === "live" && record.version === 1
				? LEGACY_LIVE_STEPS[record.step]
				: record.step;
		if (step === undefined) throw new Error("step");
		const safeLocations = publicHdrSourceProjection(record.value, "draft");
		let safeValue =
			kind === "vod"
				? scrubStoredTextFilterExpressions(safeLocations)
				: safeLocations;
		const value = projectWizardDraft(kind, safeValue, record.version);
		if (
			kind === "live" &&
			draftRecord(safeValue) &&
			Object.hasOwn(safeValue, "originPlayback") &&
			JSON.stringify(safeValue.originPlayback) !==
				JSON.stringify(value.originPlayback)
		) {
			// Older drafts may still contain a publishing point. Scrub storage and
			// the serialized snapshot as well as the form restored into memory.
			safeValue = { ...safeValue, originPlayback: value.originPlayback };
		}
		// Receipt checks take a read-only snapshot outside the lock. Only a
		// locked read may replace a record or remove an invalid one.
		if (mode === "read" && safeValue !== record.value) {
			serialized = JSON.stringify({ ...record, value: safeValue });
			(storage ?? localStorage).setItem(slot, serialized);
		}
		return {
			serialized,
			...(slot !== key && record.version < 4 && { legacySlot: slot }),
			savedAt: record.savedAt,
			draft: {
				step,
				value,
				...(!record.advancedOptions
					? { legacyAdvancedOptions: true as const }
					: {}),
				...(kind === "vod" && !record.bandingSettings
					? { legacyBandingSettings: true as const }
					: {}),
				...(kind === "vod" && !record.vodAudioLanguage
					? { legacyVodAudioLanguage: true as const }
					: {}),
				...(kind === "vod" && !record.vodOutputAcl
					? { legacyVodOutputAcl: true as const }
					: {}),
				...(kind === "vod" && !record.perTitleQuality
					? { legacyPerTitleQuality: true as const }
					: {}),
				...(!record.renditionSettings &&
				[value.videos, value.audios, value.subtitles].some(Array.isArray)
					? { legacyRenditions: true as const }
					: {}),
				...(kind === "vod" && record.vodInputOrder
					? { vodInputOrder: record.vodInputOrder }
					: {}),
				...(kind === "vod" && record.version === 1
					? { legacyVodFilters: true as const }
					: {}),
			},
		};
	} catch {
		if (mode === "read") discardWizardDraft(key, storage);
		return null;
	}
}
