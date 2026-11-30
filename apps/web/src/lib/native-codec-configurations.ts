import { colorConfigSchema, mpegAudioChannelLayoutSchema } from "@bitovp/core";
import { z } from "zod";

export const nativeCodecKinds = [
	"dts",
	"dts-passthrough",
	"dtsx",
	"mp2",
	"mp3",
	"vorbis",
	"dvb-subtitle",
	"h262",
	"mjpeg",
	"vp8",
] as const;
export const dtsXBitrates = [
	160000, 192000, 224000, 256000, 288000, 320000, 384000, 448000,
] as const;
export const dtsXAutomaticLoudnessMode = "DTSX_OTT_LOUDNESS_DETECT";
export const dtsXManualLoudnessModes = [
	"DTSX_OTT_LOUDNESS_INPUT",
	"DTSX_OTT_LOUDNESS_TARGET",
] as const;
export const vorbisChannelLayouts = [
	"NONE",
	"MONO",
	"STEREO",
	"SURROUND",
	"QUAD",
	"2.1",
	"2.2",
	"3.1",
	"4.0",
	"5.1",
	"5.1_BACK",
] as const;
export const h262Profile = "MPEG2_422";
export const h262InterlaceModes = [
	"NONE",
	"TOP_FIELD_FIRST",
	"BOTTOM_FIELD_FIRST",
] as const;
export const h262Levels = ["MAIN", "HIGH"] as const;
export const vp8Qualities = ["REALTIME", "GOOD", "BEST"] as const;
export const vp8ArnrTypes = ["BACKWARD", "FORWARD", "CENTERED"] as const;
export const vp8NoiseSensitivityModes = [
	"OFF",
	"ON_Y_ONLY",
	"ON_YUV",
	"ON_YUV_AGGRESSIVE",
	"ADAPTIVE",
] as const;
// SMART_PASS is reserved for the internal HEVC v2 profile.
export const nativeCodecEncodingModes = [
	"STANDARD",
	"SINGLE_PASS",
	"TWO_PASS",
	"THREE_PASS",
] as const;
// The SDK's shared PixelFormat enum also includes formats outside these encoders.
export const nativeCodecPixelFormats = {
	h262: ["YUV420P", "YUV422P"],
	mjpeg: ["YUV420P", "YUV422P", "YUV444P", "YUVJ420P", "YUVJ422P", "YUVJ444P"],
	vp8: ["YUV420P"],
} as const;
export const nativeCodecTuningLimits = {
	bframes: { min: 0, max: 16 },
	crf: { min: 0, max: 63 },
	gopFrames: { min: 0, max: 2_147_483_647 },
	sampleAspectRatio: { min: 1, max: 2_147_483_647 },
	lagInFrames: { min: 0, max: 25 },
	qpMin: { min: 0, max: 63 },
	qpMax: { min: 0, max: 63 },
	rateOvershootPct: { min: 0, max: 100 },
	rateUndershootPct: { min: 0, max: 100 },
	arnrMaxFrames: { min: 0, max: 15 },
	arnrStrength: { min: 0, max: 6 },
	sharpness: { min: 0, max: 7 },
	staticThresh: { min: 0, max: 2_147_483_647 },
	lkfsValue: { min: -40, max: 0 },
	syncInterval: { min: 1, max: 10 },
} as const;
export const nativeCodecKind = z.enum(nativeCodecKinds);
export type NativeCodecKind = z.infer<typeof nativeCodecKind>;

export const nativeCodecLabels = {
	dts: "DTS",
	"dts-passthrough": "DTS Passthrough",
	dtsx: "DTS:X",
	mp2: "MP2",
	mp3: "MP3",
	vorbis: "Vorbis",
	"dvb-subtitle": "DVB-SUB",
	h262: "H.262",
	mjpeg: "MJPEG",
	vp8: "VP8",
} satisfies Record<NativeCodecKind, string>;

export const nativeCodecUuid = z.uuid().toLowerCase();
const scope = {
	bitmovinAccountId: nativeCodecUuid,
	scopeVersion: nativeCodecUuid,
};
const configuration = {
	...scope,
	name: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.regex(/^[^\p{Cc}]+$/u),
	description: z.string().trim().min(1).max(1000).optional(),
};
const bitrate = z.int().min(1).max(2_147_483_647);
const audio = {
	...configuration,
	bitrate,
	rate: z.int().min(1).max(768_000).optional(),
};
const videoSize = {
	width: z.int().min(1).max(16_384).optional(),
	height: z.int().min(1).max(16_384).optional(),
};
const videoRate = z.number().positive().max(240);
const video = { ...configuration, ...videoSize, rate: videoRate.optional() };
const videoPicture = {
	sampleAspectRatioNumerator: optionalTuningInteger("sampleAspectRatio"),
	sampleAspectRatioDenominator: optionalTuningInteger("sampleAspectRatio"),
	colorConfig: colorConfigSchema.optional(),
	displayAspectRatio: z
		.strictObject({
			numerator: z.int().positive(),
			denominator: z.int().positive(),
		})
		.optional(),
};
const nonnegativeInt = z.int().min(0).max(2_147_483_647);

function optionalTuningInteger(field: keyof typeof nativeCodecTuningLimits) {
	const { min, max } = nativeCodecTuningLimits[field];
	return z.int().min(min).max(max).optional();
}

export const createNativeCodecSchema = z
	.discriminatedUnion("codec", [
		z.strictObject({
			...audio,
			codec: z.literal("dts"),
			mode: z.enum(["EXPRESS_AUDIO", "DIGITAL_SURROUND"]).optional(),
		}),
		z.strictObject({ ...configuration, codec: z.literal("dts-passthrough") }),
		z.strictObject({
			...configuration,
			codec: z.literal("dtsx"),
			bitrate: z.literal(dtsXBitrates),
			channelLayout: z.enum(["5.1", "5.1.4"]),
			ottLoudnessMode: z
				.enum([dtsXAutomaticLoudnessMode, ...dtsXManualLoudnessModes])
				.optional(),
			lkfsValue: z
				.number()
				.min(nativeCodecTuningLimits.lkfsValue.min)
				.max(nativeCodecTuningLimits.lkfsValue.max)
				.optional(),
			syncInterval: optionalTuningInteger("syncInterval"),
		}),
		z.strictObject({
			...audio,
			codec: z.literal("mp2"),
			channelLayout: mpegAudioChannelLayoutSchema.optional(),
		}),
		z.strictObject({
			...audio,
			codec: z.literal("mp3"),
			channelLayout: mpegAudioChannelLayoutSchema.optional(),
		}),
		z.strictObject({
			...audio,
			codec: z.literal("vorbis"),
			channelLayout: z.enum(vorbisChannelLayouts).optional(),
		}),
		z.strictObject({ ...configuration, codec: z.literal("dvb-subtitle") }),
		z.strictObject({
			...video,
			...videoPicture,
			codec: z.literal("h262"),
			profile: z.literal(h262Profile),
			bitrate,
			encodingMode: z.enum(nativeCodecEncodingModes).optional(),
			pixelFormat: z.enum(nativeCodecPixelFormats.h262).optional(),
			minBitrate: bitrate.optional(),
			maxBitrate: bitrate.optional(),
			bufsize: bitrate.optional(),
			gopSize: z.int().positive().max(2_147_483_647).optional(),
			bframes: optionalTuningInteger("bframes"),
			interlaceMode: z.enum(h262InterlaceModes).optional(),
			level: z.enum(h262Levels).optional(),
		}),
		z.strictObject({
			...video,
			codec: z.literal("mjpeg"),
			qScale: z.int().min(1).max(2_147_483_647),
			rate: videoRate,
			pixelFormat: z.enum(nativeCodecPixelFormats.mjpeg).optional(),
		}),
		z.strictObject({
			...video,
			...videoPicture,
			codec: z.literal("vp8"),
			bitrate: bitrate.optional(),
			encodingMode: z.enum(nativeCodecEncodingModes).optional(),
			pixelFormat: z.enum(nativeCodecPixelFormats.vp8).optional(),
			arnrMaxFrames: optionalTuningInteger("arnrMaxFrames"),
			arnrStrength: optionalTuningInteger("arnrStrength"),
			arnrType: z.enum(vp8ArnrTypes).optional(),
			noiseSensitivity: z.enum(vp8NoiseSensitivityModes).optional(),
			sharpness: optionalTuningInteger("sharpness"),
			staticThresh: optionalTuningInteger("staticThresh"),
			crf: optionalTuningInteger("crf"),
			minGop: optionalTuningInteger("gopFrames"),
			maxGop: optionalTuningInteger("gopFrames"),
			lagInFrames: optionalTuningInteger("lagInFrames"),
			maxIntraRate: nonnegativeInt.optional(),
			qpMin: optionalTuningInteger("qpMin"),
			qpMax: optionalTuningInteger("qpMax"),
			minKeyframeInterval: z.number().nonnegative().optional(),
			maxKeyframeInterval: z.number().positive().optional(),
			quality: z.enum(vp8Qualities).optional(),
			rateOvershootPct: optionalTuningInteger("rateOvershootPct"),
			rateUndershootPct: optionalTuningInteger("rateUndershootPct"),
		}),
	])
	.superRefine((body, ctx) => {
		if (body.codec === "dtsx") {
			const manual =
				body.ottLoudnessMode !== undefined &&
				body.ottLoudnessMode !== dtsXAutomaticLoudnessMode;
			if (manual !== (body.lkfsValue !== undefined))
				ctx.addIssue({
					code: "custom",
					path: ["lkfsValue"],
					message: manual
						? "Set the loudness for the selected OTT mode"
						: "Select input or target loudness to set the LKFS value",
				});
			return;
		}
		if (body.codec !== "h262" && body.codec !== "vp8") return;
		const hasNumerator = body.sampleAspectRatioNumerator !== undefined;
		const hasDenominator = body.sampleAspectRatioDenominator !== undefined;
		if (hasNumerator !== hasDenominator)
			ctx.addIssue({
				code: "custom",
				path: [
					hasNumerator
						? "sampleAspectRatioDenominator"
						: "sampleAspectRatioNumerator",
				],
				message: "Set both parts of the sample aspect ratio",
			});
		if (body.displayAspectRatio && (hasNumerator || hasDenominator))
			ctx.addIssue({
				code: "custom",
				path: ["displayAspectRatio"],
				message: "Choose the display or sample aspect ratio",
			});
		if (body.codec === "h262") {
			if (
				body.minBitrate !== undefined &&
				body.maxBitrate !== undefined &&
				body.minBitrate > body.maxBitrate
			)
				ctx.addIssue({
					code: "custom",
					path: ["maxBitrate"],
					message: "Maximum bitrate must be at least the minimum bitrate",
				});
			return;
		}
		if ((body.bitrate === undefined) === (body.crf === undefined))
			ctx.addIssue({
				code: "custom",
				path: ["crf"],
				message: "Choose either target bitrate or CRF",
			});
		if (
			body.minGop !== undefined &&
			body.maxGop !== undefined &&
			body.minGop > body.maxGop
		)
			ctx.addIssue({
				code: "custom",
				path: ["maxGop"],
				message: "Maximum GOP length must be at least the minimum GOP length",
			});
		if (
			body.qpMin !== undefined &&
			body.qpMax !== undefined &&
			body.qpMin > body.qpMax
		)
			ctx.addIssue({
				code: "custom",
				path: ["qpMax"],
				message: "Maximum quantizer must be at least the minimum quantizer",
			});
		if (
			body.minKeyframeInterval !== undefined &&
			body.maxKeyframeInterval !== undefined &&
			body.minKeyframeInterval > body.maxKeyframeInterval
		)
			ctx.addIssue({
				code: "custom",
				path: ["maxKeyframeInterval"],
				message:
					"Maximum keyframe interval must be at least the minimum interval",
			});
	});
export type CreateNativeCodec = z.infer<typeof createNativeCodecSchema>;
export const checkNativeCodecSchema = z.strictObject({
	...scope,
	id: nativeCodecUuid,
});
export const patchNativeCodecSchema = checkNativeCodecSchema.extend({
	resume: z.literal(true).optional(),
});
export const deleteNativeCodecSchema = checkNativeCodecSchema.extend({
	confirmProviderId: nativeCodecUuid,
});
export type CheckNativeCodec = z.infer<typeof checkNativeCodecSchema>;
export type DeleteNativeCodec = z.infer<typeof deleteNativeCodecSchema>;

export type NativeCodecState =
	| "CREATING"
	| "ACTIVE"
	| "DELETING"
	| "REMOVED"
	| "REJECTED";
export type NativeCodecReceipt = {
	id: string;
	codec: NativeCodecKind;
	name: string;
	state: NativeCodecState;
	providerId: string | null;
	canAct: boolean;
	canRetryDelete: boolean;
	canResumeCreate: boolean;
};
export type NativeCodecList = {
	rows: NativeCodecReceipt[];
	scopeVersion: string;
	hasMore: boolean;
};
