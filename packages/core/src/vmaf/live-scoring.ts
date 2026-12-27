import { z } from "zod";
import { computePooled, type PooledMetrics, type VmafFrame } from "./pooled";

// Positions are on the output grid. Runs cover actual samples in that grid,
// including both endpoints. A missing sample always breaks the run.
const reasonSchema = z.enum([
	"included",
	"reference-hole",
	"unaligned",
	"outside-window",
	"unknown-position",
]);
export type LiveScoreReason = z.infer<typeof reasonSchema>;
const count = z.int().nonnegative();
const scoringSchema = z.object({
	version: z.literal(1),
	status: z.enum(["comparable", "reference", "unavailable"]),
	total: count.positive(),
	scored: count,
	included: count,
	sampledOut: count,
	missing: count,
	stride: count.positive(),
	counts: z.record(reasonSchema, count),
	runs: z.array(z.object({ first: count, last: count, reason: reasonSchema })),
	issues: z.array(z.string().min(1)),
	commonSeconds: z.number().positive().nullable(),
});
export type LiveScoring = z.infer<typeof scoringSchema>;

function emptyCounts(): LiveScoring["counts"] {
	return {
		included: 0,
		"reference-hole": 0,
		unaligned: 0,
		"outside-window": 0,
		"unknown-position": 0,
	};
}

/** Read the persisted decision without guessing a historical mask from offsets. */
export function liveScoringOf(pooled: unknown): LiveScoring | null {
	const parsed = z
		.object({ live: z.object({ scoring: scoringSchema }) })
		.safeParse(pooled);
	if (!parsed.success) return null;
	const s = parsed.data.live.scoring;
	const counted = emptyCounts();
	let last = -1;
	const unknown = s.counts["unknown-position"] > 0;
	if (unknown && s.counts["unknown-position"] !== s.scored) return null;
	for (const run of s.runs) {
		const span = run.last - run.first;
		if (
			run.first <= last ||
			span < 0 ||
			run.last >= s.total ||
			span % s.stride !== 0 ||
			(!unknown && run.first % s.stride !== 0)
		)
			return null;
		counted[run.reason] += span / s.stride + 1;
		last = run.last;
	}
	if (
		reasonSchema.options.some((reason) => s.counts[reason] !== counted[reason])
	)
		return null;
	const samples = Object.values(counted).reduce((a, b) => a + b, 0);
	if (
		s.included !== counted.included ||
		samples !== s.scored ||
		s.scored > s.total ||
		s.sampledOut !== (unknown ? 0 : s.total - Math.ceil(s.total / s.stride)) ||
		s.missing !== s.total - s.sampledOut - s.scored ||
		(s.included === 0) !== (s.status === "unavailable") ||
		(s.status === "comparable" &&
			(!s.commonSeconds ||
				s.issues.length ||
				s.missing ||
				s.included !== s.scored))
	)
		return null;
	return s;
}

/** Binary search keeps streaming chart and export readers independent of the movie length. */
export function liveFrameReason(
	scoring: LiveScoring | null,
	frameNum: number,
): LiveScoreReason | "unknown" {
	if (!scoring || !Number.isSafeInteger(frameNum)) return "unknown";
	let lo = 0,
		hi = scoring.runs.length - 1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const run = scoring.runs[mid];
		if (!run) break;
		if (frameNum < run.first) hi = mid - 1;
		else if (frameNum > run.last) lo = mid + 1;
		else
			return (frameNum - run.first) % scoring.stride === 0
				? run.reason
				: "unknown";
	}
	return "unknown";
}

type LiveScoreInput = {
	frames: readonly VmafFrame[];
	inferredFrameNumbers?: boolean;
	stride: number;
	masked: readonly boolean[];
	aligned: readonly boolean[];
	cautions?: readonly string[];
	window: {
		comparable: boolean;
		disjoint: boolean;
		include: readonly boolean[];
		commonSeconds: number | null;
		reasons: readonly string[];
	};
};

/** Decide once, then derive both the persisted mask and the summary from those exact decisions. */
export function scoreLiveFrames(input: LiveScoreInput): {
	scoring: LiveScoring;
	pooled?: PooledMetrics;
} {
	const { frames, stride, masked, aligned, window } = input;
	const total = masked.length;
	if (
		!total ||
		aligned.length !== total ||
		window.include.length !== total ||
		!Number.isSafeInteger(stride) ||
		stride < 1
	)
		throw new Error("Invalid Live scoring grid");
	const commonSeconds =
		window.commonSeconds !== null &&
		Number.isFinite(window.commonSeconds) &&
		window.commonSeconds > 0
			? window.commonSeconds
			: null;
	const issues = new Set(input.cautions);
	for (const reason of window.reasons) issues.add(reason);
	if (!window.comparable || !commonSeconds) issues.add("unverified-window");
	if (window.disjoint) issues.add("no-common-window");
	const unknown =
		!!input.inferredFrameNumbers ||
		frames.some((f) => f.frameNum % stride !== 0);
	if (unknown) issues.add("unknown-position");
	const counts = emptyCounts();
	const kept: VmafFrame[] = [];
	const runs: LiveScoring["runs"] = [];
	// Unverified clocks must not suggest a shared interval. Keep each row's
	// aligned samples for reference only. A proven empty intersection has none.
	const classify = (n: number): LiveScoreReason => {
		if (unknown) return "unknown-position";
		if (window.disjoint || (window.comparable && !window.include[n]))
			return "outside-window";
		if (masked[n]) return "reference-hole";
		if (!aligned[n]) return "unaligned";
		return "included";
	};
	for (const f of frames) {
		const n = f.frameNum;
		const previous = runs.at(-1);
		if (
			!Number.isSafeInteger(n) ||
			n < 0 ||
			n >= total ||
			(previous && n <= previous.last) ||
			!Number.isFinite(f.vmaf)
		)
			throw new Error(
				"Invalid or non-increasing Live VMAF sample position or score",
			);
		const reason = classify(n);
		if (reason === "included") kept.push(f);
		counts[reason]++;
		if (previous && n - previous.last === stride && previous.reason === reason)
			previous.last = n;
		else runs.push({ first: n, last: n, reason });
	}
	const sampledOut = unknown ? 0 : total - Math.ceil(total / stride);
	const missing = total - sampledOut - frames.length;
	if (missing) issues.add("missing-samples");
	if (kept.length < frames.length) issues.add("partial-coverage");
	if (!aligned.every(Boolean)) issues.add("incomplete-alignment");
	if (masked.some(Boolean)) issues.add("reference-holes");
	if (!kept.length) issues.add("no-accepted-samples");
	const scoring: LiveScoring = {
		version: 1,
		status: !kept.length
			? "unavailable"
			: issues.size
				? "reference"
				: "comparable",
		total,
		stride,
		scored: frames.length,
		included: kept.length,
		sampledOut,
		missing,
		counts,
		runs,
		issues: [...issues],
		commonSeconds,
	};
	return kept.length ? { scoring, pooled: computePooled(kept) } : { scoring };
}
