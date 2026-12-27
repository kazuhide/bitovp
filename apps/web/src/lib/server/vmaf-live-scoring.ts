import "server-only";
import { createHash } from "node:crypto";
import {
	liveFrameDigest,
	liveFrameReason,
	liveScoringOf,
	matchesLiveSummary,
	type PooledMetrics,
	publicLiveScoring,
	type VmafFrame,
} from "@bitovp/core";
import { z } from "zod";
import {
	type LiveReportMetadata,
	unsealedLiveScoring,
} from "@/app/qc/vmaf-shared";

export type LiveScoreSummary =
	| ReturnType<typeof publicLiveScoring>
	| {
			version: null;
			status: "unknown" | "unavailable";
			issues: string[];
	  };

// Never spread stored Live receipts into a public response. Raw runs, object
// identities and any future worker-only fields remain on the server.
const offsetRange = z.object({
	frameStart: z.number(),
	frameEnd: z.number(),
	offset: z.number(),
});
const captureInstant = z.iso.datetime({ offset: true });
const issueCode = (code: string) =>
	/^[a-z][a-z0-9-]{0,79}$/.test(code) ? code : "unverified-evidence";
const captureTiming = z.object({
	requestedAt: captureInstant.optional(),
	startedAt: captureInstant,
	completedAt: captureInstant,
	versionVerified: z.boolean(),
	decodedFrames: z.int().positive().optional().catch(undefined),
	ptsStartSec: z.number().optional(),
	ptsEndSec: z.number().optional(),
	presentationShiftSec: z.number().optional(),
	commonStartSec: z.number().optional(),
	commonEndSec: z.number().optional(),
	commonDurationSec: z.number().nonnegative(),
	retainedShare: z.number().min(0).max(1),
	comparable: z.boolean(),
	disjoint: z.boolean(),
	reasons: z.array(z.string().transform(issueCode)),
});
export type PublicCaptureTiming = z.infer<typeof captureTiming>;

const alignment = z.object({
	mode: z.literal("LIVE").optional(),
	offset: z.number(),
	confidence: z.number(),
	lowConfidence: z.boolean(),
	fps: z.number(),
	signatureMode: z.enum(["luma", "enriched"]).optional(),
	sourceFrames: z.number(),
	distortedFrames: z.number(),
	coarseOffset: z.number().nullable(),
	drift: z.object({
		detected: z.boolean(),
		maxDriftFrames: z.number(),
		perSegmentOffsets: z.array(z.number()),
	}),
	loopMap: z.array(
		z.object({
			outputFrameStart: z.number(),
			sourceFrameStart: z.number(),
			loopIndex: z.number(),
		}),
	),
	warning: z.string().optional(),
	alignmentVersion: z.number().optional(),
	timeline: z
		.object({
			source: z.enum(["feeder-profile", "container-probe"]),
			fps: z.number(),
			frames: z.number(),
			loopSeconds: z.number(),
			holes: z.array(z.object({ fromFrame: z.number(), toFrame: z.number() })),
		})
		.optional(),
	segments: z
		.array(
			offsetRange.extend({
				index: z.number(),
				confidence: z.number(),
				comparableFrames: z.number(),
				comparableAtWindowOffset: z.number().optional(),
				isolatedFrame: z.int().nonnegative().optional().catch(undefined),
				included: z.boolean(),
			}),
		)
		.optional(),
	masked: z.object({ frames: z.number(), share: z.number() }).optional(),
	referenceSource: z
		.enum(["spool-loop", "renormalized-source", "raw-source"])
		.optional(),
	excluded: z
		.object({ segments: z.array(z.number()), frames: z.number() })
		.optional(),
	pooledWithoutAlignment: z.boolean().optional(),
	referenceRuns: z.array(offsetRange).optional(),
	measuredPeriodFrames: z.number().nullable().optional(),
	captureSelection: z
		.object({
			timing: captureTiming.optional().catch(undefined),
			mode: z.enum(["window", "tail-no-mtimes", "tail-empty-window"]),
			from: z.string().optional(),
			to: z.string().optional(),
			contiguous: z.boolean(),
			segmentCount: z.number(),
			droppedForGap: z.number(),
			droppedAfterNow: z.number().optional(),
		})
		.optional(),
	captureWindow: z
		.object({ captureWindowId: z.string(), from: z.string(), to: z.string() })
		.optional(),
});

export function publicLiveAlignment(
	raw: unknown,
): LiveReportMetadata | undefined {
	return alignment.safeParse(raw).data;
}

// Project only the public metrics. In particular the receipt and raw run
// list never ride along with the numbers or the unverified historical mean.
const values = z.object({ mean: z.number(), min: z.number(), max: z.number() });
const metrics = values.extend({
	harmonicMean: z.number(),
	low1Percent: z.number(),
	percentiles: z.object({
		p1: z.number(),
		p5: z.number(),
		p10: z.number(),
		p25: z.number(),
		p50: z.number(),
	}),
	worstFrame: z.object({
		frameNum: z.int().nonnegative(),
		vmaf: z.number(),
		psnr: z.number().optional(),
	}),
	psnr: values.optional(),
});

/** The index gets a database digest. Detail and export check the compressed
 * bytes and also stream every sample before publishing any scores. */
export function liveScoreReader(
	raw: unknown,
	blob: Uint8Array | string | null | undefined,
	jobStatus: string | undefined,
) {
	const sealed = jobStatus === "FINISHED";
	const meta = (
		raw as {
			live?: {
				pooledWithoutAlignment?: boolean;
				scoring?: unknown;
			};
		} | null
	)?.live;
	const historical = meta?.pooledWithoutAlignment === true;
	const stored: PooledMetrics | undefined = metrics.safeParse(raw).data;
	let evidence = liveScoringOf(raw);
	let frameIssue = blob === null ? "missing-frame-data" : undefined;
	let issue = historical
		? "pooled-without-alignment"
		: meta?.scoring == null
			? "unknown-mask"
			: "invalid-mask";
	function invalidate() {
		evidence = null;
		issue = "inconsistent-scoring-evidence";
	}
	if (evidence && !matchesLiveSummary(evidence, stored)) invalidate();
	if (evidence) {
		const checksum =
			typeof blob === "string" || blob == null
				? blob
				: createHash("sha256").update(blob).digest("hex");
		// A full streaming reader can also verify a series by its ordered
		// sample digest. An index without the bytes always needs the blob pin.
		if (
			!checksum ||
			((typeof blob === "string" || evidence.framesGzipSha256 !== undefined) &&
				evidence.framesGzipSha256 !== checksum)
		)
			invalidate();
	}
	if (
		evidence?.included &&
		(historical ||
			!stored ||
			liveFrameReason(evidence, stored.worstFrame.frameNum) !== "included" ||
			stored.worstFrame.vmaf !== stored.min)
	)
		invalidate();
	const digest = liveFrameDigest();
	let total = 0,
		included = 0,
		last = -1,
		sum = 0;
	let worst: VmafFrame | undefined;
	let max = Number.NEGATIVE_INFINITY;
	function observe(frame: VmafFrame) {
		if (
			!Number.isFinite(frame?.vmaf) ||
			(frame.psnr !== undefined && !Number.isFinite(frame.psnr)) ||
			!Number.isSafeInteger(frame.frameNum) ||
			frame.frameNum < 0
		)
			throw new Error("Invalid persisted Live VMAF sample");
		total++;
		if (!evidence) return;
		digest.observe(frame);
		const reason = liveFrameReason(evidence, frame.frameNum);
		if (frame.frameNum <= last || reason === "unknown") {
			invalidate();
			return;
		}
		last = frame.frameNum;
		if (reason !== "included") return;
		included++;
		sum += frame.vmaf;
		if (!worst || frame.vmaf < worst.vmaf) worst = frame;
		max = Math.max(max, frame.vmaf);
	}
	function finish() {
		if (
			evidence &&
			(digest.finish() !== evidence.framesSha256 ||
				total !== evidence.scored ||
				included !== evidence.included ||
				(included > 0 &&
					(!stored ||
						stored.mean !== sum / included ||
						stored.min !== worst?.vmaf ||
						stored.max !== max ||
						stored.worstFrame.frameNum !== worst.frameNum)))
		)
			invalidate();
	}
	function rowSummary(): LiveScoreSummary {
		if (frameIssue)
			return { version: null, status: "unknown", issues: [frameIssue] };
		if (!evidence)
			return {
				version: null,
				status: historical ? "unavailable" : "unknown",
				issues: [issue],
			};
		const summary = publicLiveScoring(evidence);
		return {
			...summary,
			issues: summary.issues.map(issueCode),
		};
	}
	function summary() {
		const row = rowSummary();
		return sealed ? row : unsealedLiveScoring(row);
	}
	function decision(frameNum: number) {
		const raw = liveFrameReason(evidence, frameNum);
		const reason = !sealed && raw === "included" ? "unknown" : raw;
		return {
			reason,
			included: reason === "unknown" ? null : reason === "included",
		};
	}
	function diagnostic(frame: VmafFrame) {
		return {
			frameNum:
				frame.reportedFrameNum === undefined
					? frame.frameNum
					: Number.isSafeInteger(frame.reportedFrameNum) &&
							(frame.reportedFrameNum ?? -1) >= 0
						? frame.reportedFrameNum
						: null,
			vmaf: frame.vmaf,
			...(typeof frame.psnr === "number" && { psnr: frame.psnr }),
			...decision(frame.frameNum),
		};
	}
	return {
		observe,
		finish,
		summary,
		decision,
		diagnostic,
		unreadable() {
			invalidate();
			frameIssue = "invalid-frame-data";
		},
		get diagnosticFrameCount() {
			return frameIssue ? null : total;
		},
		get alignment() {
			// The old alignment block duplicates the scoring counts. Never let
			// stale or unsealed values bypass the public decision.
			const alignment = publicLiveAlignment(meta);
			if (!alignment || !sealed || !evidence) return alignment;
			return {
				...alignment,
				includedFrames: evidence.included,
				unscoredFrames: evidence.total - evidence.scored,
			};
		},
		get pooled() {
			return sealed && evidence?.included && stored ? stored : null;
		},
		get diagnosticPooled() {
			return !sealed || !evidence?.included ? stored : undefined;
		},
	};
}

export type LiveScoreReader = ReturnType<typeof liveScoreReader>;
