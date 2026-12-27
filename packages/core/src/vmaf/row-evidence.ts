import { z } from "zod";

const positive = z.number().int().safe().positive();
const tick = z.number().int().safe().nonnegative();
/**
 * Ticks lie on the comparison grid (num/den seconds per frame). Each run
 * records actual scored ticks start+first+i*stride. A new run after a gap
 * preserves missing samples without materialising a second full frame log.
 * The interval [start,end) is independent of the sampling phase.
 */
const measurementClock = z
	.strictObject({
		num: positive.max(1e9),
		den: positive.max(1e9),
		origin: z.number().int().safe(),
		start: tick,
		end: positive,
		stride: positive,
		runs: z
			.array(z.strictObject({ first: tick, count: positive }))
			.min(1)
			.max(4096),
	})
	.refine((c) => {
		if (
			c.origin > c.start ||
			c.start >= c.end ||
			!Number.isSafeInteger(c.end - c.origin)
		)
			return false;
		let previous = -1;
		for (const run of c.runs) {
			const last = run.first + (run.count - 1) * c.stride;
			if (
				!Number.isSafeInteger(last) ||
				last >= c.end - c.start ||
				run.first <= previous
			)
				return false;
			previous = last;
		}
		return true;
	});
export const vmafRowEvidenceSchema = z.strictObject({
	version: z.literal(2),
	width: positive.max(65536),
	height: positive.max(65536),
	outputHeight: positive.max(65536).nullable().optional(),
	model: z.string().min(1).max(256),
	scoringVersion: positive.nullable(),
	color: z.string().min(1).max(512).nullable(),
	clock: measurementClock.nullable(),
});
export type VmafRowEvidence = z.infer<typeof vmafRowEvidenceSchema>;
export type VmafComparisonDecision = {
	sync: boolean;
	rank: boolean;
	reason: "UNKNOWN" | "SOURCE" | "INTERVAL" | "SCORING" | "SAMPLES" | "MATCH";
};
export type PublicVmafClock = {
	fps: number;
	startSeconds: number;
	frameCount: number;
};
export type VmafRowComparison = {
	version: 2;
	reference: { width?: number; height?: number; fps?: number } | null;
	clock: PublicVmafClock | null;
	pairs: Record<string, VmafComparisonDecision>;
};
