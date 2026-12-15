import { z } from "zod";

const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = integer.positive();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const rational = z.strictObject({ num: positive, den: positive });
type SourceGeometry = {
	width: number;
	height: number;
	/** Omitted for the existing square-pixel profile, including persisted receipts. */
	sampleAspectRatio?: { num: number; den: number } | undefined;
};

function reducedRatio(num: number, den: number) {
	while (den !== 0) [num, den] = [den, num % den];
	return num === 1;
}

/**
 * Retain the entire picture with no upscaling. Round only the shrinking axis
 * to the nearest 4:2:0 pair (ties up), limiting the rounding error to 0.25%.
 * The dimension and H.264 Extended_SAR bounds keep every product exact.
 */
export function editingSquarePixelDimensions({
	width,
	height,
	sampleAspectRatio,
}: SourceGeometry): { width: number; height: number } | null {
	if (
		![width, height].every(
			(n) => Number.isInteger(n) && n >= 2 && n <= 8192 && n % 2 === 0,
		)
	)
		return null;
	if (sampleAspectRatio === undefined) return { width, height };
	const { num, den } = sampleAspectRatio;
	if (
		![num, den].every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) ||
		num === den ||
		!reducedRatio(num, den)
	)
		return null;
	const shrinkHeight = num > den;
	const numerator = shrinkHeight ? height * den : width * num;
	const divisor = shrinkHeight ? num : den;
	const side = 2 * Math.floor((numerator + divisor) / (2 * divisor));
	if (side < 2 || Math.abs(side * divisor - numerator) * 400 > numerator)
		return null;
	return shrinkHeight ? { width, height: side } : { width: side, height };
}

export const editingNormalizationSourceSchema = z
	.strictObject({
		width: positive.min(2).max(8192),
		height: positive.min(2).max(8192),
		sampleAspectRatio: rational.optional(),
		codec: z.enum(["h264", "hevc"]),
		fps: rational.refine(
			({ num, den }) =>
				(num === 24 && den === 1) ||
				(num === 25 && den === 1) ||
				(num === 30000 && den === 1001) ||
				(num === 30 && den === 1),
		),
		timeBase: rational,
		frameCount: positive.max(108000),
		durationUs: positive.max(3_600_000_000),
		videoPtsHash: sha,
		colorProfile: z.enum(["BT709_8BIT_LIMITED", "BT709_8BIT_LIMITED_ASSUMED"]),
		audio: z
			.strictObject({
				sampleRate: z.union([z.literal(44100), z.literal(48000)]),
				channels: z.union([z.literal(1), z.literal(2)]),
				sampleCount: positive.max(180_000_000),
				ptsHash: sha,
			})
			.nullable(),
	})
	.refine(
		(source) => editingSquarePixelDimensions(source) !== null,
		"Unsupported source pixel geometry",
	);
export type EditingNormalizationSource = z.infer<
	typeof editingNormalizationSourceSchema
>;

/** The writer and the persisted receipt verifier must hash the identical filter chain. */
export function editingNormalizationFilters(
	source: SourceGeometry & { audio: object | null },
	count: number,
) {
	const dimensions = editingSquarePixelDimensions(source);
	if (!dimensions) return null;
	const resize = source.sampleAspectRatio
		? `,scale=${dimensions.width}:${dimensions.height}:flags=lanczos`
		: "";
	return {
		dimensions,
		videoFilter: `fps=fps=30:start_time=0:round=up:eof_action=pass,trim=end_frame=${count},setpts=N/(30*TB)${resize},setsar=1/1`,
		audioFilter: source.audio
			? `aresample=48000:async=0:first_pts=0,apad=whole_len=${count * 1600},atrim=end_sample=${count * 1600},asetpts=N/SR/TB`
			: null,
	};
}

export const editingNormalizationEvidenceSchema = z
	.strictObject({
		schemaVersion: z.literal(1),
		profile: z.literal("SDR_CFR30_INDEXED_V1"),
		mode: z.enum(["IDENTITY_COPY", "NORMALIZE"]),
		originalSha256: sha,
		preparedSha256: sha,
		originalBytes: positive,
		preparedBytes: positive,
		source: editingNormalizationSourceSchema,
		output: z.strictObject({
			width: positive,
			height: positive,
			frameCount: positive.max(108000),
			durationUs: positive,
			fps: z.strictObject({ num: z.literal(30), den: z.literal(1) }),
			hasAudio: z.boolean(),
		}),
		sourceStartUs: z.literal(0),
		sourceEndUs: positive,
		sourceFrameIndex: z.array(integer).min(1).max(108000),
		indexMapHash: sha,
		recipeHash: sha,
	})
	.superRefine((value, ctx) => {
		const dimensions = editingSquarePixelDimensions(value.source);
		const target = Number(
			(BigInt(value.source.frameCount) * 30n * BigInt(value.source.fps.den)) /
				BigInt(value.source.fps.num),
		);
		if (
			value.output.frameCount !== target ||
			value.sourceFrameIndex.length !== target ||
			value.sourceEndUs !== Math.ceil((target * 1_000_000) / 30) ||
			value.output.durationUs !== value.sourceEndUs ||
			dimensions?.width !== value.output.width ||
			dimensions.height !== value.output.height ||
			value.output.hasAudio !== (value.source.audio !== null)
		)
			ctx.addIssue({
				code: "custom",
				message:
					"Normalization must preserve the original clock, geometry and audio presence",
			});
		if (
			value.sourceFrameIndex.some(
				(entry, index) =>
					entry !==
					Number(
						(BigInt(index) * BigInt(value.source.fps.num)) /
							(30n * BigInt(value.source.fps.den)),
					),
			)
		)
			ctx.addIssue({
				code: "custom",
				path: ["sourceFrameIndex"],
				message:
					"Normalization index must identify each sampled original frame",
			});
		if (
			value.mode === "IDENTITY_COPY" &&
			(value.source.sampleAspectRatio !== undefined ||
				value.source.fps.num !== 30 ||
				value.source.fps.den !== 1 ||
				value.source.codec !== "h264" ||
				value.source.colorProfile !== "BT709_8BIT_LIMITED" ||
				value.originalSha256 !== value.preparedSha256 ||
				value.originalBytes !== value.preparedBytes)
		)
			ctx.addIssue({
				code: "custom",
				message: "Identity preparation must preserve the original bytes",
			});
	});
export type EditingNormalizationEvidence = z.infer<
	typeof editingNormalizationEvidenceSchema
>;

/** IDs are added by READY preparation, not by the byte-only native normalizer. */
export const normalizationCaptureReceiptSchema =
	editingNormalizationEvidenceSchema.safeExtend({
		organizationId: z.uuid(),
		sourceId: z.uuid(),
		mediaVersionId: z.uuid(),
		timeMapId: z.uuid(),
	});
export type NormalizationCaptureReceipt = z.infer<
	typeof normalizationCaptureReceiptSchema
>;
