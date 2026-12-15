import { z } from "zod";

const positive = z.int().positive();
const timestamp = z.int();
const timeBaseSchema = z.strictObject({ num: positive, den: positive });
type Ratio = z.infer<typeof timeBaseSchema>;

const standardVideoRates = new Set([
	"15/1",
	"24000/1001",
	"24/1",
	"25/1",
	"30000/1001",
	"30/1",
	"48/1",
	"50/1",
	"60000/1001",
	"60/1",
	"100/1",
	"120000/1001",
	"120/1",
]);

export function isStandardFileQcFrameRate(rate: Ratio) {
	return standardVideoRates.has(`${rate.num}/${rate.den}`);
}

function gcd(a: bigint, b: bigint) {
	while (b) [a, b] = [b, a % b];
	return a;
}

/** A frame-count check only. A rounded tick is not a verified edit or playback position. */
export function fileQcQuantizedClock(timeBase: Ratio, frameRate: Ratio) {
	// Require a canonical FFmpeg rational. At 1 ms or finer, even the
	// fastest supported frame occupies more than eight distinct ticks.
	if (
		!isStandardFileQcFrameRate(frameRate) ||
		!Number.isSafeInteger(timeBase.num) ||
		!Number.isSafeInteger(timeBase.den) ||
		timeBase.num < 1 ||
		timeBase.den > 2_147_483_647 ||
		timeBase.den < 1000 * timeBase.num ||
		gcd(BigInt(timeBase.den), BigInt(timeBase.num)) !== 1n
	)
		return null;
	const ticks = BigInt(timeBase.den) * BigInt(frameRate.den);
	const frames = BigInt(timeBase.num) * BigInt(frameRate.num);
	if (ticks % frames === 0n) return null;
	return {
		// Observe at least one complete rounding cycle, e.g. 42, 41, 42 ms at 24 fps.
		cycle: frames / gcd(ticks, frames),
		// Round from the first timestamp, never from the preceding rounded tick.
		ticksAt: (ordinal: number) =>
			(BigInt(ordinal) * ticks + frames / 2n) / frames,
	};
}

export const fileQcVideoTimelineSchema = z
	.strictObject({
		clock: z.literal("FILTER_PRESENTATION"),
		streamIndex: z.int().nonnegative(),
		timeBase: timeBaseSchema,
		frameCount: positive,
		firstPts: timestamp,
		lastPts: timestamp,
		cadenceTicks: positive.nullable(),
		quantizedCadence: z
			.strictObject({
				version: z.literal(1),
				frameRate: timeBaseSchema,
				checkedFrames: positive,
			})
			.optional(),
	})
	.refine(
		({
			frameCount,
			firstPts,
			lastPts,
			cadenceTicks,
			quantizedCadence,
			timeBase,
		}) => {
			if (quantizedCadence) {
				const grid = fileQcQuantizedClock(timeBase, quantizedCadence.frameRate);
				return (
					grid !== null &&
					cadenceTicks === null &&
					quantizedCadence.checkedFrames === frameCount &&
					BigInt(frameCount - 1) >= grid.cycle &&
					BigInt(lastPts) - BigInt(firstPts) === grid.ticksAt(frameCount - 1)
				);
			}
			if (frameCount === 1)
				return firstPts === lastPts && cadenceTicks === null;
			if (firstPts >= lastPts) return false;
			return (
				cadenceTicks === null ||
				BigInt(lastPts) - BigInt(firstPts) ===
					BigInt(frameCount - 1) * BigInt(cadenceTicks)
			);
		},
	);

export type FileQcVideoTimeline = z.infer<typeof fileQcVideoTimelineSchema>;

export const fileQcTimelineOffsetSchema = z.strictObject({
	num: timestamp,
	den: positive,
});

type MissingPosition = "LEADING" | "TRAILING" | "BOTH" | "UNDETERMINED";

type FileQcTimelineComparison =
	| {
			status: "UNMEASURED";
			reason:
				| "MISSING_EVIDENCE"
				| "UNVERIFIED_ALIGNMENT"
				| "NONUNIFORM_CLOCK"
				| "DIFFERENT_CADENCE";
	  }
	| {
			status: "MATCH" | "DIFFERENT";
			frameDelta: number;
			durationDeltaSeconds: { num: string; den: string };
			missingPosition: MissingPosition | null;
	  };

function locateMissingPositions(
	frameDelta: number,
	leading: bigint,
	trailing: bigint,
	framePeriod: bigint,
): MissingPosition | null {
	if (frameDelta >= 0) return null;
	if (
		leading < 0n ||
		trailing < 0n ||
		leading % framePeriod !== 0n ||
		trailing % framePeriod !== 0n ||
		leading + trailing !== BigInt(-frameDelta) * framePeriod
	) {
		return "UNDETERMINED";
	}
	if (leading === 0n) return "TRAILING";
	return trailing === 0n ? "LEADING" : "BOTH";
}

export function compareFileQcVideoTimelines(options: {
	/** Expected output after the verified transformation of the mapped source. */
	expected: FileQcVideoTimeline | null;
	output: FileQcVideoTimeline | null;
	/** Verified translation from observed output time to the expected clock. */
	outputToExpectedOffsetSeconds: z.infer<
		typeof fileQcTimelineOffsetSchema
	> | null;
}): FileQcTimelineComparison {
	const expectedResult = fileQcVideoTimelineSchema.safeParse(options.expected);
	const outputResult = fileQcVideoTimelineSchema.safeParse(options.output);
	if (!expectedResult.success || !outputResult.success) {
		return { status: "UNMEASURED", reason: "MISSING_EVIDENCE" };
	}
	const alignment = fileQcTimelineOffsetSchema.safeParse(
		options.outputToExpectedOffsetSeconds,
	);
	if (!alignment.success) {
		return { status: "UNMEASURED", reason: "UNVERIFIED_ALIGNMENT" };
	}
	const { data: expected } = expectedResult;
	const { data: output } = outputResult;
	if (expected.cadenceTicks === null || output.cadenceTicks === null) {
		return { status: "UNMEASURED", reason: "NONUNIFORM_CLOCK" };
	}

	// Express both clocks and the verified offset on one exact integer scale.
	const expectedDen = BigInt(expected.timeBase.den);
	const outputDen = BigInt(output.timeBase.den);
	const offsetDen = BigInt(alignment.data.den);
	const expectedScale = BigInt(expected.timeBase.num) * outputDen * offsetDen;
	const outputScale = BigInt(output.timeBase.num) * expectedDen * offsetDen;
	const shift = BigInt(alignment.data.num) * expectedDen * outputDen;
	const framePeriod = BigInt(expected.cadenceTicks) * expectedScale;
	if (framePeriod !== BigInt(output.cadenceTicks) * outputScale) {
		return { status: "UNMEASURED", reason: "DIFFERENT_CADENCE" };
	}

	const leading =
		BigInt(output.firstPts) * outputScale +
		shift -
		BigInt(expected.firstPts) * expectedScale;
	const trailing =
		BigInt(expected.lastPts) * expectedScale -
		(BigInt(output.lastPts) * outputScale + shift);
	const frameDelta = output.frameCount - expected.frameCount;
	return {
		status:
			frameDelta === 0 && leading === 0n && trailing === 0n
				? "MATCH"
				: "DIFFERENT",
		frameDelta,
		durationDeltaSeconds: {
			num: String(
				BigInt(frameDelta) *
					BigInt(expected.cadenceTicks) *
					BigInt(expected.timeBase.num),
			),
			den: String(expected.timeBase.den),
		},
		missingPosition: locateMissingPositions(
			frameDelta,
			leading,
			trailing,
			framePeriod,
		),
	};
}
