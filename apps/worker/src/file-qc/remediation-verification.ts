import { type RemediationRecipe, remediationRecipeSchema } from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { z } from "zod";
import {
	canonicalAvcPixelFormat,
	matchesRemediationAvc,
	type RemediationAvcTarget,
	remediationAvcRange,
} from "./remediation-avc";
import {
	conflictsWithScanType,
	needsDecodedOrder,
	remediationOrders,
} from "./remediation-decoded-video";
import type { NormalizedStructuralProbe } from "./structure";
import type { FileQcVideoTimeline } from "./timeline";

const cadencePoint = z.strictObject({
	frameCount: z.int().positive(),
	rateNumerator: z.union([z.literal(24_000), z.literal(30_000)]),
});
export type RemediationCadencePoint = z.infer<typeof cadencePoint>;
export const remediationCadenceSchema = z
	.strictObject({ source: cadencePoint, output: cadencePoint })
	.refine(
		({ source, output }) =>
			BigInt(source.frameCount) * BigInt(output.rateNumerator) ===
			BigInt(output.frameCount) * BigInt(source.rateNumerator),
	);
export type RemediationCadence = z.infer<typeof remediationCadenceSchema>;
export type CadenceRecipe = Extract<
	RemediationRecipe,
	{ kind: "HARD_TELECINE" | "INVERSE_TELECINE" }
>;

export function isCadenceRecipe(
	recipe: RemediationRecipe,
): recipe is CadenceRecipe {
	return recipe.kind === "HARD_TELECINE" || recipe.kind === "INVERSE_TELECINE";
}

export function expectedRemediationCadence(
	recipe: CadenceRecipe,
	sourceFrames: number,
): RemediationCadence {
	const hard = recipe.kind === "HARD_TELECINE";
	const group = hard ? 4 : 5;
	if (
		!Number.isSafeInteger(sourceFrames) ||
		sourceFrames < group ||
		sourceFrames % group !== 0
	)
		throw new Error(
			"Telecine remediation requires a complete pulldown cycle at the video end",
		);
	return remediationCadenceSchema.parse({
		source: { frameCount: sourceFrames, rateNumerator: hard ? 24_000 : 30_000 },
		output: {
			frameCount: (sourceFrames / group) * (hard ? 5 : 4),
			rateNumerator: hard ? 30_000 : 24_000,
		},
	});
}

export function matchesRemediationCadence(
	observed: FileQcVideoTimeline | null | undefined,
	expected: RemediationCadencePoint,
) {
	return (
		observed?.frameCount === expected.frameCount &&
		observed.cadenceTicks !== null &&
		BigInt(observed.cadenceTicks) *
			BigInt(observed.timeBase.num) *
			BigInt(expected.rateNumerator) ===
			1_001n * BigInt(observed.timeBase.den)
	);
}

export type RemediationOutputMismatch = {
	ruleId: string;
	category: "CONTAINER" | "VIDEO_TECH";
	message: string;
	measured: Prisma.InputJsonObject;
};

/** Check the intended attributes against freshly probed output bytes. */
export function remediationStructureMismatches(
	recipes: readonly RemediationRecipe[],
	structure: NormalizedStructuralProbe,
	avcTarget?: RemediationAvcTarget,
): RemediationOutputMismatch[] {
	const video = structure.video.filter((track) => !track.attachedPicture);
	const primary = video.length === 1 ? video[0] : undefined;
	const findings: RemediationOutputMismatch[] = [];
	const orders = remediationOrders(primary);
	const scanTypeConflict = orders.some((order) =>
		conflictsWithScanType(primary, order),
	);
	const range = remediationAvcRange(primary);
	const decodedFormat = primary?.pixelFormat
		? canonicalAvcPixelFormat(primary.pixelFormat)
		: null;
	if (avcTarget) {
		const measured = {
			codec: primary?.codec ?? null,
			profile: primary?.profile ?? null,
			pixelFormat: decodedFormat,
			range,
			orders,
			scanType: primary?.scanType ?? null,
		};
		if (
			needsDecodedOrder(primary) ||
			scanTypeConflict ||
			range === "conflict" ||
			!matchesRemediationAvc(avcTarget, measured)
		)
			findings.push({
				ruleId: "REMEDIATION_AVC_MISMATCH",
				category: "VIDEO_TECH",
				message:
					"The encoded AVC format, color range or field order differs from the planned correction",
				measured: { ...measured, expected: avcTarget },
			});
	}
	const timecodeRecipe = recipes.findLast(
		(recipe) => recipe.kind === "REMUX_TIMECODE" || isCadenceRecipe(recipe),
	);
	if (timecodeRecipe) {
		const expected =
			timecodeRecipe.kind === "REMUX_TIMECODE" ? timecodeRecipe.timecode : null;
		const timecode = structure.timecode;
		const tmcd = timecode.tmcdTracks[0];
		const additional = timecode.ffprobeTracks.filter(
			({ index }) => index === primary?.index,
		);
		const matches =
			expected === null
				? timecode.tmcdTracks.length === 0 &&
					timecode.container === null &&
					additional.length === 0
				: primary !== undefined &&
					timecode.tmcdTracks.length === 1 &&
					tmcd?.first === expected &&
					(timecode.container === null || timecode.container === expected) &&
					additional.every(({ first }) => first === expected);
		if (!matches)
			findings.push({
				ruleId: "REMEDIATION_TIMECODE_MISMATCH",
				category: "CONTAINER",
				message:
					"The output timecode track does not match the requested correction",
				measured: {
					expected,
					container: timecode.container,
					tmcdTracks: timecode.tmcdTracks,
				},
			});
	}
	const canvas = recipes.findLast(
		(recipe) => recipe.kind === "PILLARBOX_SCALE_PAD",
	);
	if (canvas?.kind === "PILLARBOX_SCALE_PAD") {
		const sar = canvas.sar ?? { num: 1, den: 1 };
		const measured = primary?.sampleAspectRatio;
		if (
			primary?.width !== canvas.width ||
			primary.height !== canvas.height ||
			!measured ||
			BigInt(measured.num) * BigInt(sar.den) !==
				BigInt(sar.num) * BigInt(measured.den)
		)
			findings.push({
				ruleId: "REMEDIATION_CANVAS_MISMATCH",
				category: "VIDEO_TECH",
				message:
					"The output canvas or sample aspect ratio does not match the requested correction",
				measured: {
					width: primary?.width ?? null,
					height: primary?.height ?? null,
					sar: measured ?? null,
					expected: { width: canvas.width, height: canvas.height, sar },
				},
			});
	}
	const intermediate = recipes.findLast(
		(recipe) => recipe.kind === "NORMALIZE_INTERMEDIATE_CODEC",
	);
	if (intermediate?.kind === "NORMALIZE_INTERMEDIATE_CODEC") {
		const pixelFormat =
			intermediate.codec === "H264_INTRA_10BIT" ? "yuv422p10le" : "yuv422p";
		if (
			primary?.codec !== "h264" ||
			primary.profile !== "High 4:2:2 Intra" ||
			decodedFormat !== pixelFormat ||
			(!avcTarget && range === "conflict")
		)
			findings.push({
				ruleId: "REMEDIATION_CODEC_MISMATCH",
				category: "VIDEO_TECH",
				message:
					"The output coded profile, pixel format or color range does not match the requested intermediate codec",
				measured: {
					codec: primary?.codec ?? null,
					profile: primary?.profile ?? null,
					pixelFormat: primary?.pixelFormat ?? null,
					range,
					expected: intermediate.codec,
				},
			});
	}
	const cadence = recipes.findLast(isCadenceRecipe);
	if (!avcTarget && !cadence && (canvas || intermediate) && scanTypeConflict)
		findings.push({
			ruleId: "REMEDIATION_FIELD_ORDER_MISMATCH",
			category: "VIDEO_TECH",
			message: "The output field order conflicts with the scan type",
			measured: { orders, scanType: primary?.scanType ?? null },
		});
	if (cadence) {
		const expected = cadence.kind === "HARD_TELECINE" ? "TFF" : "PROGRESSIVE";
		if (
			needsDecodedOrder(primary) ||
			scanTypeConflict ||
			!orders.length ||
			orders.some((order) => order !== expected)
		)
			findings.push({
				ruleId: "REMEDIATION_FIELD_ORDER_MISMATCH",
				category: "VIDEO_TECH",
				message:
					"The output field order does not match the requested telecine correction",
				measured: { orders, expected, scanType: primary?.scanType ?? null },
			});
	}
	return findings;
}

const storedLoudnessTarget = z.strictObject({
	audioOrdinal: z.int().nonnegative(),
	recipeIndex: z.int().min(0).max(7).optional(),
	targetCentiLufs: z.int().min(-7_000).max(-500),
	maximumCentiDbTp: z.int().min(-900).max(0),
});
export type StoredRemediationLoudnessTarget = z.infer<
	typeof storedLoudnessTarget
>;
const storedVerification = z.object({
	loudnessTargets: z.array(storedLoudnessTarget).max(16).optional(),
	cadence: remediationCadenceSchema.nullish(),
});
export type RemediationLoudnessTarget = {
	audioOrdinal: number;
	targetLufs: number;
	maximumDbTp: number;
	maximumLra: number;
};

export function readRemediationVerification(
	rawRecipes: unknown,
	rawReceipt: unknown,
) {
	const recipes = z
		.array(remediationRecipeSchema)
		.min(1)
		.max(8)
		.parse(rawRecipes);
	const receipt = storedVerification.parse(rawReceipt ?? {});
	const replacement = recipes.findLastIndex(
		(recipe) => recipe.kind === "REMUX_AUDIO_PASSTHROUGH",
	);
	const conversions = recipes.filter(isCadenceRecipe);
	const planner = recipes
		.map((recipe, recipeIndex) => ({ recipe, recipeIndex }))
		.filter(
			({ recipe, recipeIndex }) =>
				recipeIndex > replacement && recipe.kind === "LOUDNESS_2PASS_NORMALIZE",
		);
	const stored = receipt.loudnessTargets ?? [];
	if (
		Boolean(planner.length) !== Boolean(stored.length) ||
		new Set(stored.map(({ audioOrdinal }) => audioOrdinal)).size !==
			stored.length ||
		Boolean(conversions.length) !== Boolean(receipt.cadence)
	)
		throw new Error("Stored remediation verification is incomplete");
	if (
		receipt.cadence &&
		(receipt.cadence.source.rateNumerator !==
			(conversions[0]?.kind === "HARD_TELECINE" ? 24_000 : 30_000) ||
			receipt.cadence.output.rateNumerator !==
				(conversions.at(-1)?.kind === "HARD_TELECINE" ? 30_000 : 24_000))
	)
		throw new Error("Stored remediation cadence does not identify its recipes");
	const loudness = stored.map((target): RemediationLoudnessTarget => {
		const matches = planner.flatMap(({ recipe, recipeIndex }) =>
			recipe.kind === "LOUDNESS_2PASS_NORMALIZE" &&
			(target.recipeIndex === undefined ||
				target.recipeIndex === recipeIndex) &&
			target.targetCentiLufs === Math.round(recipe.targetLufs * 100) &&
			target.maximumCentiDbTp === Math.round(recipe.truePeakDbtp * 100)
				? [recipe]
				: [],
		);
		const [recipe] = matches;
		if (!recipe || matches.length !== 1)
			throw new Error(
				"Stored remediation loudness target does not identify its recipe",
			);
		return {
			audioOrdinal: target.audioOrdinal,
			targetLufs: recipe.targetLufs,
			maximumDbTp: recipe.truePeakDbtp,
			maximumLra: recipe.targetLra,
		};
	});
	return { recipes, loudness, cadence: receipt.cadence ?? null };
}

type TerminalLoudness = {
	integratedCentiLufs: number | null;
	rangeCentiLu: number | null;
	truePeakCentiDbTp: number | null;
};
const summaryRoundingCenti = 5;
export const REMEDIATION_INTEGRATED_TOLERANCE_LU = 0.5;

export function remediationLoudnessMeetsTarget(
	report: TerminalLoudness | null | undefined,
	target: RemediationLoudnessTarget,
) {
	if (
		!report ||
		report.integratedCentiLufs === null ||
		report.rangeCentiLu === null ||
		report.truePeakCentiDbTp === null
	)
		return false;
	// Native terminal estimates are rounded to tenths. The whole possible
	// interval must meet the exact request, including at a fractional cap.
	return (
		report.integratedCentiLufs - summaryRoundingCenti >=
			Math.ceil(
				(target.targetLufs - REMEDIATION_INTEGRATED_TOLERANCE_LU) * 100,
			) &&
		report.integratedCentiLufs + summaryRoundingCenti <=
			Math.floor(
				(target.targetLufs + REMEDIATION_INTEGRATED_TOLERANCE_LU) * 100,
			) &&
		report.rangeCentiLu + summaryRoundingCenti <=
			Math.floor(target.maximumLra * 100) &&
		report.truePeakCentiDbTp + summaryRoundingCenti <=
			Math.floor(target.maximumDbTp * 100)
	);
}
