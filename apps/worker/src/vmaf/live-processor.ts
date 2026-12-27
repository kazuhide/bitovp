import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import {
	type AlignmentResult,
	alignLoopedSegments,
	buildVmafCommand,
	canonicalJson,
	effectiveLivePlanForRun,
	enumerateLiveCaptureTargets,
	estimatePeriodFrames,
	historicalLiveChannelPlanSchema,
	isLocalGpuEnabled,
	type LiveCaptureTarget,
	type LiveScoring,
	type LoopTimeline,
	liveOutputFingerprint,
	maskedOutputFrames,
	parseVmafJson,
	redactSecrets,
	resolveAvcHardware,
	type SegmentAlignmentResult,
	scoreLiveFrames,
	sourceMaskOf,
	timelineFromProfile,
	type VmafCommandOptions,
	vmafJobSchema,
	vmafSizeLimitFailureMessage,
	vmafSizeLimitMessage,
} from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import {
	type AppPrismaClient,
	LIVE_VMAF_RUN_SELECT,
	type LiveVmafSource,
	type Prisma,
	readLiveVmafOutputs,
	readLiveVmafSource,
} from "@bitovp/db";
import { type DigestedTransfer, pipeWithDigest } from "@bitovp/storage";
import { z } from "zod";
import {
	buildNormalizeCommand,
	loopProfileFromProbe,
	normalizedSpoolPath,
	parseProbeJson,
	probeArgs,
	sourceVideoSpan,
} from "../feeder/command";
import { digestNormalizedLoop } from "../feeder/loop-digest";
import type { ProcessRunner } from "../feeder/supervisor";
import type { EmitProductEvent } from "../notify/emitter";
import type { ResolvedCredential } from "../orchestrator/executor";
import { ResetRowDeleted, whileRowExists } from "../reset/row-liveness";
import type { DownloadProvenance } from "./download";
import { verifiedFileIdentity } from "./file-identity";
import { type Geometry, geometryFromProbe } from "./geometry";
import {
	type CaptureDeps,
	type CapturedClip,
	type CaptureSelection,
	captureRenditionSet,
	defaultCaptureBrowserFactory,
	liveAlignmentGrid,
	liveCaptureMask,
} from "./live-capture";
import {
	liveSignatureFilter,
	referenceJoinArgs,
	referenceList,
	referencePieceArgs,
} from "./live-reference";
import { insertLiveResult } from "./live-result";
import type {
	LocalVmafResourceSession,
	LocalVmafResources,
} from "./local-resources";
import { probeContainerLoop } from "./loop-probe";
import { isUnresolvableModel, unresolvableModelMessage } from "./model-error";
import type { ResolveLocalVmafResources } from "./processor";
import {
	type LocalResourcePlan,
	resourceVideoFromProbe,
} from "./resource-plan";
import { rowEvidence } from "./row-evidence";
import {
	extractStats,
	type FrameStats,
	parseSignalstats,
	statsToSignature,
} from "./signatures";

/**
 * Live (pseudo-live) VMAF runner (P4-PR6b) — the real pipeline that wires the
 * PR6a alignment engine to ffmpeg/libvmaf. Mirrors the VOD processor's
 * lifecycle (atomic PENDING→RUNNING claim, FINISHED/ERROR with redacted
 * stderr, per-rendition VmafResult), but instead of a `qc/<key>.mp4` mirror it:
 *
 *   1. CAPTURE  — enumerate the most-recent `windowSeconds` of OUTPUT segments
 *      per video rendition (live-capture, the selection is recorded), download
 *      + concat them into a distorted clip; download the feeder's SOURCE MP4
 *      once and REPRODUCE its push (`-stream_loop … -c copy -f mpegts`, row
 *      #256): the ring, the loop timeline (period measured on the decode,
 *      container probe as the fallback) and the hole mask come from that
 *      decode, because the encoder saw the push, not the file.
 *   2. SIGNATURE — extract a per-frame signature from the distorted clip and
 *      the pushed decode via ffmpeg signalstats (signatures.ts).
 *   3. ALIGN    — per encoder segment over the full period
 *      (`alignLoopedSegments`): each segment gets its own ring offset and
 *      confidence, masked frames never score, the window offset is the ring
 *      median of the confident segments; a weak alignment records a WARNING
 *      (never fails — a bogus alignment is surfaced, not trusted).
 *   4. REFERENCE — cut reference PIECES from the ring, one per run of
 *      equal-offset segments, split at the ring wrap so no piece reads across
 *      a loop transition, and join them (concat demuxer, copy).
 *   5. SCORE    — run libvmaf(distorted, reference), pool only the included,
 *      aligned samples with a known reference, and store a VmafResult with the
 *      per-frame array (gzip) AND the live alignment metadata (timeline,
 *      segments, reference runs, masked/excluded counts, capture selection,
 *      drift) in pooled.live.
 *
 * The job's `params` bind a channel, run, feeder, attempt and source. The live
 * metadata is stored in the existing JSON columns (params + pooled) — NO
 * migration. Secret discipline matches the VOD processor: credentials resolved
 * at use, ffmpeg stderr redacted before it enters any error string.
 */

/** Below this alignment confidence the result carries a low-confidence warning. */
export const LOW_CONFIDENCE_THRESHOLD = 0.5;

/**
 * How many plays of the source the push reproduction copies . The
 * decode must hold two things: the ring, `ringStart + period ≤ 2·period`, and
 * the period estimator's window, `2·(probeFrames + 2·fps)` (its search slack
 * is ±2·fps). Play 1 decodes to `period − hole` frames (the fps conform starts
 * at the first frame); every later play adds a full period, which may be up to
 * 2·fps shorter than the probe says before the estimator gives up — so size
 * for `(plays − 1) · shortest ≥ 2·(probeFrames + 2·fps)`. No read ever passes
 * `ringStart + period` (pieces never cross the ring wrap), so the capture
 * window's length plays no part. Cost: bytes = plays × the mezzanine on the
 * worker disk, decoded ONCE through signalstats; the  shape (10 s
 * source) and a 5-minute mezzanine both come to 4 plays.
 */
/**
 * The period estimator's search radius around the container probe (frames):
 * ±2 s. `pushedPlaysFor` sizes the push reproduction for exactly this window,
 * so the two must never drift apart — both read it from here.
 */
export function periodSearchRadius(fps: number): number {
	return Math.round(2 * fps);
}

export function pushedPlaysFor(probeFrames: number, fps: number): number {
	const slack = periodSearchRadius(fps);
	const shortest = Math.max(probeFrames - slack, Math.ceil(probeFrames / 2), 1);
	return 1 + Math.ceil((2 * (probeFrames + slack)) / shortest);
}

/**
 * Assumed signature fps. The capture window, the ring, the segment offsets and
 * the reference pieces all count in FRAMES, so a single fps fixes the frame
 * grid for both sides. We conform the distorted AND source signatures (and the
 * aligned-reference build) to this rate so the loop period F and the offset are
 * expressed in the same unit. 30 is the live-encoder default; the value is
 * recorded in the result metadata so a non-30 feed is auditable.
 */
export const SIGNATURE_FPS = 30;

/**
 * Fallback segment count when storage omits object mtimes (so the
 * window-by-lastModified selection cannot run): keep this many trailing
 * segments. ~20 × 6s segments ≈ a 2-minute window at the default cadence.
 */
const FALLBACK_SEGMENT_COUNT = 20;

export type LiveVmafProcessorDeps = {
	localResources?: LocalVmafResources;
	resolveLocalResources?: ResolveLocalVmafResources;
	/** Product-event emit ; never throws. */
	emitEvent?: EmitProductEvent;
	prisma: AppPrismaClient;
	resolveCredential(
		credentialId: string,
	): Promise<ResolvedCredential & { updatedAt?: Date }>;
	runner: ProcessRunner;
	ffmpegPath: string;
	ffprobePath: string;
	/** Working directory root; a per-job subdir is created under it. */
	workDir: string;
	/**
	 * The feeder's spool root . When this process also runs
	 * the feeder, `<spoolDir>/<feederSessionId>.loop.mp4` is the exact loop the
	 * encoder ingested and is used as the reference; otherwise the loop is
	 * rebuilt from the source with the profile's pins.
	 */
	spoolDir?: string;
	now(): string;
	/** Injectable storage browser factory (tests fake the segment listing). */
	makeBrowser?: CaptureDeps["makeBrowser"];
	/** libvmaf worker threads (n_threads); omitted ⇒ libvmaf default. */
	threads?: number;
	/**
	 * Frame subsample stride (libvmaf n_subsample); omitted ⇒ full precision.
	 * When > 1, only every Nth frame is scored — faster, sparser per-frame
	 * series, less-reliable min (the pooled mean is barely affected).
	 */
	subsample?: number;
	/** Signature fps override (default SIGNATURE_FPS). */
	signatureFps?: number;
	/**
	 * Resolves a model NAME to a bundled model-JSON path (VMAF_MODEL_DIR) so the
	 * "VMAF v1" models load via `model=path=`; undefined ⇒ built-in `version=`.
	 * Mirrors the VOD processor (processor.ts).
	 */
	resolveModelPath?: (model: string) => string | undefined;
};

export type LiveVmafResult = {
	acknowledged: true;
	vmafJobId: string;
	status: string;
	results: number;
};

/** A pre-receipt job cannot safely reconstruct its publisher from today's rows. */
const liveVmafParams = z
	.object({
		liveChannelId: z.string().uuid(),
		liveChannelRunId: z.string().uuid(),
		windowSeconds: z.number().int().min(10).max(600),
		liveSource: z
			.object({
				version: z.literal(1),
				feederSessionId: z.string().uuid(),
				feederPushAttemptId: z.string().uuid(),
				sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
				loopSha256: z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.nullable(),
				proofSha256: z.string().regex(/^[a-f0-9]{64}$/),
			})
			.strict(),
	})
	.passthrough();

/** Which signature variant won the alignment (luma default, enriched fallback). */
export type SignatureMode = "luma" | "enriched";

/**
 * The wall-clock capture window a live VMAF job seals ONCE at start and reads
 * EVERY rendition over . The
 * distorted tail is `[from, to]`; `to` is the single capture "now" — it does
 * NOT drift per rendition, so a multi-rendition set is compared over the same
 * interval / the same scene. Recorded verbatim on every result (pooled.live)
 * AND its provenance so the set is auditable as one window.
 *
 * This is the SHARED-WINDOW half of the live-VMAF work; the reference-alignment
 * caveat (loop boundary / leading black zeroing frames) tracked by row 256 is a
 * separate concern and is untouched here.
 */
export type CaptureWindow = {
	/** Deterministic id of the whole comparable set (job id + bounds). */
	captureWindowId: string;
	/** Inclusive lower bound of the DVR tail, ISO-8601. */
	from: string;
	/** Upper bound = the single capture "now", ISO-8601. */
	to: string;
};

/**
 * Derives the job's single window from the admitted request, bounded by the
 * confirmed connection. The id is a stable hash of the job +
 * bounds so two renditions over the same window share an id and any drift
 * yields a different one. Pure + deterministic so it is unit-testable and so
 * the seal below has a canonical value to compare against.
 */
export function windowFromNow(
	vmafJobId: string,
	nowIso: string,
	windowSeconds: number,
	connectedAt = -Infinity,
): CaptureWindow {
	const toMs = Date.parse(nowIso);
	const fromMs = Math.max(toMs - windowSeconds * 1000, connectedAt);
	const from = new Date(fromMs).toISOString();
	const to = new Date(toMs).toISOString();
	const captureWindowId = createHash("sha256")
		.update(`${vmafJobId}|${from}|${to}`)
		.digest("hex")
		.slice(0, 16);
	return { captureWindowId, from, to };
}

/** Two windows are the same comparable set iff all three fields agree. */
function sameCaptureWindow(a: CaptureWindow, b: CaptureWindow): boolean {
	return (
		a.captureWindowId === b.captureWindowId &&
		a.from === b.from &&
		a.to === b.to
	);
}

/** One rendition's sealed capture identity, collected during the run. */
export type SealedRendition = {
	renditionKey: string;
	window: CaptureWindow;
};

/**
 * The comparable-set seal :
 * returns the renditionKeys whose recorded window does NOT match the job's
 * single sealed window. An empty array means the set is comparable; a non-empty
 * one means the run must fail CLOSED rather than record a silently-mixed
 * multi-window set as a FINISHED comparable set.
 */
export function captureWindowMismatches(
	sealed: SealedRendition[],
	jobWindow: CaptureWindow,
): string[] {
	return sealed
		.filter((s) => !sameCaptureWindow(s.window, jobWindow))
		.map((s) => s.renditionKey);
}

/** One scored segment, as recorded on the result . */
export type LiveSegmentRecord = {
	index: number;
	frameStart: number;
	frameEnd: number;
	offset: number;
	confidence: number;
	comparableFrames: number;
	/** Frames with a reference at the window offset — the number that explains an exclusion. */
	comparableAtWindowOffset: number;
	/** Absolute frame index omitted only from phase estimation. */
	isolatedFrame?: number;
	included: boolean;
};

/**
 * What the reference was cut from : the feeder's own
 * normalized loop read from the spool, the same loop rebuilt from the source
 * with the profile's pins, or — for a session that pushed before the feeder
 * normalized — the raw source's push reproduced.
 */
export type ReferenceSource =
	| "spool-loop"
	| "renormalized-source"
	| "raw-source";

/** The live-alignment block we fold into the result's pooled JSON. */
export type LiveMetadata = {
	mode: "LIVE";
	/** : 2 = loop-timeline period, per-segment full-period alignment, masked pooling. */
	alignmentVersion: 2;
	referenceSource: ReferenceSource;
	offset: number;
	confidence: number;
	lowConfidence: boolean;
	fps: number;
	/** "luma" unless the enriched fallback aligned better (flat-luma content). */
	signatureMode: SignatureMode;
	/** The loop period F — the pushed CONTAINER timeline's, not the video frame count. */
	sourceFrames: number;
	distortedFrames: number;
	/** Always null since alignmentVersion 2: the anchor is gone, the search is the full period. */
	coarseOffset: null;
	drift: AlignmentResult["drift"];
	loopMap: AlignmentResult["loopMap"];
	/** Where the period and the holes came from. */
	timeline: LoopTimeline;
	segments: LiveSegmentRecord[];
	/**
	 * The reference was built piecewise: one piece per run of consecutive
	 * segments that share an offset (a loop transition a frame long or short
	 * — measured on a real push — moves the offset by one between loops; one
	 * global offset would misalign every loop but one).
	 */
	referenceRuns: { frameStart: number; frameEnd: number; offset: number }[];
	/** Output frames that map onto a loop hole (no reference) — never scored. */
	masked: { frames: number; share: number };
	/** Segments (and their frames) left out for low confidence. */
	excluded: { segments: number[]; frames: number };
	/** Historical fallback only. Current writers never produce an unaligned aggregate. */
	pooledWithoutAlignment: false;
	scoring: LiveScoring;
	/** Frames that reached the pooled metrics. */
	includedFrames: number;
	/** Output frames libvmaf never scored (subsampling stride, or a short decode — warned). */
	unscoredFrames: number;
	/** Autocorrelation cross-check of the period from the output alone; null when undecidable. */
	measuredPeriodFrames: number | null;
	captureSelection: CaptureSelection;
	/**
	 * The job's single sealed capture window
	 * — identical across every rendition of the job, recorded so the report
	 * proves the set was compared over one interval.
	 */
	captureWindow: CaptureWindow;
	/** Set when confidence < threshold or another non-fatal capture caveat. */
	warning?: string;
};

// LiveVmafJobRow / FeederSessionRow deleted: they existed only to be `as`-cast
// onto their queries, and that construction is what removed the compiler from
// the loop in `vmaf/processor.ts`. Prisma's inferred types serve every
// consumer here, so the aliases bought nothing and only suppressed.

/** Distorted input argv fragment — `-i <clip>`, one assembled file whichever container the capture found. */
type DistortedInput = string[];

/** Last non-empty stderr line, redacted — the ffmpeg failure reason. */
function stderrTail(stderr: string): string {
	const line =
		stderr
			.trim()
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0)
			.at(-1) ?? "no output";
	return redactSecrets(line);
}

/** renditionRef stored on the VmafResult row (identity for the report). */
function renditionRef(target: LiveCaptureTarget): Record<string, unknown> {
	return {
		renditionKey: target.renditionKey,
		codec: target.codec,
		height: target.height,
		bitrate: target.bitrate,
	};
}

/**
 * Aligns source→distorted on the LUMA signature first. Cross-check with
 * motion when luma is weak or an isolated picture was omitted from the fit,
 * re-blending the already-extracted raw stats (no extra ffmpeg run). The luma
 * signal is encode-stable and discriminative for typical content (measured at
 * 0.997 confidence in the acceptance harness even on a low-variance clip), so it
 * is the default; enrichment is the genuinely-flat-luma rescue. Whichever scores
 * the higher confidence wins, and the chosen mode is reported in the metadata.
 */
export function alignWithFallback(
	sourceStats: FrameStats[],
	distortedStatsArr: FrameStats[],
	options: {
		segmentFrames: number;
		activeRange?: { start: number; end: number };
		boundaries?: readonly number[];
		mask: readonly boolean[];
		includeThreshold: number;
	},
): {
	alignment: SegmentAlignmentResult;
	signatureMode: SignatureMode;
	signatureConflict?: boolean;
} {
	const sourceLuma = statsToSignature(sourceStats, {});
	const outputLuma = statsToSignature(distortedStatsArr, {});
	const motion = (frame: FrameStats) => frame.ydif ?? Number.NaN;
	const sourceMotion = sourceStats.map(motion);
	const outputMotion = distortedStatsArr.map(motion);
	const lumaOptions = {
		...options,
		recoverIsolatedFrame: true,
		isolatedMotion: { source: sourceMotion, distorted: outputMotion },
	};
	const lumaAlignment = alignLoopedSegments(
		sourceLuma,
		outputLuma,
		lumaOptions,
	);
	const recovered = lumaAlignment.segments.filter(
		(seg) => seg.isolatedFrame !== undefined,
	);
	if (
		!recovered.length &&
		lumaAlignment.confidence >= options.includeThreshold
	) {
		return { alignment: lumaAlignment, signatureMode: "luma" };
	}
	// Luma was weak — try the edge-enriched signature for flat-luma content.
	const enriched = statsToSignature(distortedStatsArr, { enrich: true });
	// YDIF spans two consecutive frames. At a retained boundary the
	// preceding frame belongs to the excluded epoch.
	const first = options.activeRange?.start;
	if (first && first < enriched.length)
		enriched[first] = distortedStatsArr[first]?.yavg ?? 0;
	const enrichedAlignment = alignLoopedSegments(
		statsToSignature(sourceStats, { enrich: true }),
		enriched,
		options,
	);
	// Excluding a real cut can make a different phase with similar luma
	// look perfect. Conflicting phases cannot be used to choose a
	// reference, vote on the window offset or enter the pooled score.
	const conflicts = new Set<number>();
	const hasMotion = sourceMotion.every(Number.isFinite);
	for (const seg of recovered) {
		const direct = enrichedAlignment.segments[seg.index];
		if (direct?.included && direct.offset !== seg.offset) {
			conflicts.add(seg.index);
			continue;
		}
		// An extreme YAVG can drown out a clear YDIF match in the blend.
		// Fit only differences between pictures inside this segment. The
		// first difference spans the previous segment or a clipped epoch.
		if (!hasMotion) continue;
		const start = seg.frameStart + 1;
		const observed = outputMotion.slice(start, seg.frameEnd);
		if (!observed.every(Number.isFinite)) continue;
		const independent = alignLoopedSegments(sourceMotion, observed, {
			byMotion: true,
			segmentFrames: observed.length,
			includeThreshold: Math.max(
				LOW_CONFIDENCE_THRESHOLD,
				options.includeThreshold,
			),
		});
		// The local match starts at zero. Project the recovered phase onto
		// the same first picture before comparing offsets on the source ring.
		if (
			independent.includedSegments &&
			independent.offset !== (seg.offset + start) % sourceMotion.length
		)
			conflicts.add(seg.index);
	}
	if (conflicts.size)
		return {
			alignment: alignLoopedSegments(sourceLuma, outputLuma, {
				...lumaOptions,
				excludedSegments: conflicts,
			}),
			signatureMode: "luma",
			signatureConflict: true,
		};
	return lumaAlignment.confidence < options.includeThreshold &&
		enrichedAlignment.confidence > lumaAlignment.confidence
		? { alignment: enrichedAlignment, signatureMode: "enriched" }
		: { alignment: lumaAlignment, signatureMode: "luma" };
}

/**
 * Streams one object to a local path (shared by reference + source download),
 * returning the SHA-256 and byte count of what passed. The digest rides the
 * transfer (`pipeWithDigest`) rather than re-reading the file, for the reason
 * that primitive documents: a mezzanine is large and the bytes are already
 * moving.
 */
async function streamToFile(
	stream: NodeJS.ReadableStream,
	destPath: string,
): Promise<DigestedTransfer> {
	const sink = createWriteStream(destPath);
	try {
		return await pipeWithDigest(stream, sink);
	} catch (err) {
		(stream as { destroy?(error?: Error): void }).destroy?.();
		sink.destroy();
		await rm(destPath, { force: true }).catch(() => {});
		throw err;
	}
}

/** One piece of the aligned reference: output frames `[frameStart, frameEnd)` at `offset`. */
export type ReferenceRun = {
	frameStart: number;
	frameEnd: number;
	offset: number;
};

/**
 * Groups the aligned segments into runs of equal offset . An
 * excluded segment adopts the offset of the run before it (or the window's)
 * so the reference still has one frame per output frame; its frames are
 * kept out of pooling by the caller anyway.
 */
export function referenceRunsOf(
	segments: readonly {
		frameStart: number;
		frameEnd: number;
		offset: number;
		included: boolean;
	}[],
	windowOffset: number,
): ReferenceRun[] {
	const runs: ReferenceRun[] = [];
	for (const seg of segments) {
		const last = runs[runs.length - 1];
		const offset = seg.included ? seg.offset : (last?.offset ?? windowOffset);
		if (last && last.offset === offset && last.frameEnd === seg.frameStart) {
			last.frameEnd = seg.frameEnd;
		} else {
			runs.push({
				frameStart: seg.frameStart,
				frameEnd: seg.frameEnd,
				offset,
			});
		}
	}
	return runs;
}

/** One cut of the reference: output frames `[frameStart, frameEnd)` read from ring index `ringIndex` onward. */
export type ReferencePiece = {
	frameStart: number;
	frameEnd: number;
	ringIndex: number;
};

/**
 * Splits the runs at every ring wrap so no piece is read ACROSS a loop
 * transition of the decoded push : the transitions of a real push
 * differ by a frame from loop to loop (measured 31 then 32 duplicated frames
 * for a 300.7-frame period), so a piece that continued past the ring's end
 * would take the decode's NEXT transition for the output's. Every piece is
 * cut from the one canonical loop instead; the output's own transition
 * variation lands in the (masked) hole frames and in the per-segment offsets.
 */
export function referencePiecesOf(
	runs: readonly ReferenceRun[],
	periodFrames: number,
): ReferencePiece[] {
	const pieces: ReferencePiece[] = [];
	for (const run of runs) {
		let start = run.frameStart;
		while (start < run.frameEnd) {
			const ringIndex =
				(((start + run.offset) % periodFrames) + periodFrames) % periodFrames;
			const length = Math.min(run.frameEnd - start, periodFrames - ringIndex);
			pieces.push({ frameStart: start, frameEnd: start + length, ringIndex });
			start += length;
		}
	}
	return pieces;
}

/** Per output frame: true where the frame's run maps it onto a loop hole. */
export function maskedByRuns(
	timeline: LoopTimeline,
	runs: readonly ReferenceRun[],
	windowFrames: number,
): boolean[] {
	const out = new Array<boolean>(windowFrames).fill(false);
	for (const run of runs) {
		const piece = maskedOutputFrames(
			timeline,
			run.offset + run.frameStart,
			run.frameEnd - run.frameStart,
		);
		for (let i = run.frameStart; i < run.frameEnd && i < windowFrames; i++) {
			out[i] = piece[i - run.frameStart] as boolean;
		}
	}
	return out;
}

export function createLiveVmafProcessor(deps: LiveVmafProcessorDeps) {
	// Pending-only CAS: stale deliveries must never rewrite terminal evidence.
	async function refuseGpuDisabled(vmafJobId: string): Promise<LiveVmafResult> {
		const { count } = await deps.prisma.vmafJob.updateMany({
			where: { id: vmafJobId, mode: "LIVE", status: "PENDING" },
			data: { status: "ERROR", error: "LOCAL_GPU_DISABLED" },
		});
		if (count) {
			await deps.emitEvent?.({
				kind: "VMAF_ERROR",
				vmafJobId,
				error: "LOCAL_GPU_DISABLED",
				path: `/qc/${vmafJobId}`,
			});
			return { acknowledged: true, vmafJobId, status: "ERROR", results: 0 };
		}
		const current = await deps.prisma.vmafJob.findUnique({
			where: { id: vmafJobId },
			select: { status: true },
		});
		return {
			acknowledged: true,
			vmafJobId,
			status: current?.status ?? "MISSING",
			results: 0,
		};
	}
	return {
		refuseGpuDisabled,
		async process(jobData: unknown): Promise<LiveVmafResult> {
			const { vmafJobId } = vmafJobSchema.parse(jobData);
			if (!localGpuAllows("LIVE_CAPTURE_VMAF", isLocalGpuEnabled()))
				return refuseGpuDisabled(vmafJobId);
			try {
				return await whileRowExists(
					async () =>
						Boolean(
							await deps.prisma.vmafJob.findUnique({
								where: { id: vmafJobId },
								select: { id: true },
							}),
						),
					async (rowSignal) => {
						const resourceSession = deps.localResources?.begin(rowSignal);
						const runWithResources = async (
							scopedSession?: LocalVmafResourceSession,
							signal: AbortSignal = rowSignal,
							assertOwned?: () => Promise<void>,
						) => {
							const originalBrowser =
								deps.makeBrowser ?? defaultCaptureBrowserFactory;
							const makeBrowser: CaptureDeps["makeBrowser"] = (credential) => {
								const original = originalBrowser(credential);
								const browser = Object.assign(
									Object.create(Object.getPrototypeOf(original)),
									original,
								) as ReturnType<typeof originalBrowser>;
								const getObject = browser.getObject?.bind(browser);
								if (getObject)
									browser.getObject = async (args) => {
										signal.throwIfAborted();
										await assertOwned?.();
										const stream = await getObject(args);
										const discard = async () => {
											const closed = finished(stream, { cleanup: true }).catch(
												() => {},
											);
											(stream as { destroy?(): void }).destroy?.();
											await closed;
										};
										try {
											signal.throwIfAborted();
											await assertOwned?.();
										} catch (error) {
											await discard();
											throw error;
										}
										const abort = () =>
											(stream as { destroy?(error?: Error): void }).destroy?.(
												signal.reason instanceof Error
													? signal.reason
													: new ResetRowDeleted(),
											);
										if (signal.aborted) {
											await discard();
											signal.throwIfAborted();
										}
										signal.addEventListener("abort", abort, { once: true });
										stream.once("close", () =>
											signal.removeEventListener("abort", abort),
										);
										stream.once("end", () =>
											signal.removeEventListener("abort", abort),
										);
										return stream;
									};
								return browser;
							};
							return createLiveVmafProcessorRun(
								{
									...deps,
									makeBrowser,
									...(scopedSession
										? { localResources: { begin: () => scopedSession } }
										: {}),
									runner: {
										...deps.runner,
										run: async (bin, argv, options) => {
											const runSignal =
												options?.signal && options.signal !== signal
													? AbortSignal.any([signal, options.signal])
													: signal;
											runSignal.throwIfAborted();
											await assertOwned?.();
											const result = await deps.runner.run(bin, argv, {
												...options,
												...(assertOwned
													? {
															abortKillAfterMs:
																options?.abortKillAfterMs ?? 250,
														}
													: {}),
												signal: runSignal,
											});
											runSignal.throwIfAborted();
											await assertOwned?.();
											return result;
										},
									},
								},
								signal,
								assertOwned,
							).process(jobData);
						};
						return resourceSession?.exclusivePrepared
							? await resourceSession.exclusivePrepared(
									"live-window",
									runWithResources,
								)
							: await runWithResources();
					},
					100,
				);
			} catch (error) {
				if (error instanceof ResetRowDeleted)
					return {
						acknowledged: true,
						vmafJobId,
						status: "MISSING",
						results: 0,
					};
				throw error;
			}
		},
	};
}

function createLiveVmafProcessorRun(
	deps: LiveVmafProcessorDeps,
	signal: AbortSignal,
	preparationAuthority?: () => Promise<void>,
) {
	const defaultFps = deps.signatureFps ?? SIGNATURE_FPS;
	const makeBrowser = deps.makeBrowser ?? defaultCaptureBrowserFactory;

	/** Results remain authoritative; a progress outage must not discard a score. */
	async function writeProgress(
		vmafJobId: string,
		totalUnits: number,
		doneUnits: number,
	) {
		try {
			await deps.prisma.vmafJob.update({
				where: { id: vmafJobId },
				data: { totalUnits, doneUnits },
			});
		} catch {
			console.warn(
				JSON.stringify({
					event: "live_vmaf_progress_write_failed",
					entryPoint: "live_vmaf_processor",
					vmafJobId,
				}),
			);
		}
	}

	async function markTerminal(
		vmafJobId: string,
		status: "FINISHED" | "ERROR",
		resultCount: number,
		error?: string,
	): Promise<LiveVmafResult> {
		if (status === "FINISHED") {
			signal.throwIfAborted();
			await preparationAuthority?.();
		}
		await deps.prisma.vmafJob.update({
			where: { id: vmafJobId },
			data: {
				status,
				doneUnits: resultCount,
				error: error === undefined ? null : redactSecrets(error),
			},
		});
		// : the live-vmaf terminal choke point (same shape as the
		// VOD processor's). Best-effort emitter — cannot fail the run.
		await deps.emitEvent?.(
			status === "FINISHED"
				? { kind: "VMAF_FINISHED", vmafJobId, path: `/qc/${vmafJobId}` }
				: {
						kind: "VMAF_ERROR",
						vmafJobId,
						error: redactSecrets(error ?? "vmaf failed"),
						path: `/qc/${vmafJobId}`,
					},
		);
		return { acknowledged: true, vmafJobId, status, results: resultCount };
	}

	/** Demand the admission-time selector, then prove what actually arrived.
	 * Never retry an unsupported or mismatched selector with an unpinned GET.
	 */
	async function downloadSourceMp4(
		source: LiveVmafSource,
		destPath: string,
	): Promise<DownloadProvenance> {
		const { feeder, identity } = source;
		const { sourceBucket: bucket, sourceKey: key } = feeder;
		const { size, ...expect } = identity;
		let transfer: DigestedTransfer;
		try {
			const credential = await deps.resolveCredential(
				feeder.sourceCredentialId,
			);
			// GCS enforces only generation. S3/Azure cannot enforce generation.
			if (
				(credential.provider === "GCS_SERVICE_ACCOUNT") !==
				!!expect.generation
			)
				throw new Error();
			const browser = makeBrowser(credential);
			try {
				if (!browser.getObject) throw new Error();
				transfer = await streamToFile(
					await browser.getObject({ bucket, key, expect, expectSize: size }),
					destPath,
				);
			} finally {
				browser.dispose?.();
			}
		} catch {
			signal.throwIfAborted();
			// Provider errors can contain a signed URL, headers or secret-bearing paths.
			throw new Error(
				"Cannot read the exact feeder source version for this live VMAF reference. Check storage access and retention.",
			);
		}
		if (
			transfer.bytes !== size ||
			transfer.sha256 !== source.receipt.sourceSha256
		)
			throw new Error(
				"The downloaded source bytes do not match the feeder's recorded size and SHA-256. Capture again with the original source.",
			);
		return {
			bucket,
			key,
			identity,
			pinned: true,
			sha256: transfer.sha256,
			bytes: transfer.bytes,
		};
	}

	/**
	 * The reference geometry the distorted side is conformed to: ffprobe the
	 * downloaded source ONCE per job (the VOD runner's `referenceFor` does the
	 * same thing, cached per unique source). `buildAlignedReference` applies no
	 * `scale`, so the aligned reference libvmaf actually reads carries exactly
	 * these dimensions.
	 */
	async function probeSourceGeometry(sourcePath: string): Promise<Geometry> {
		const probe = await deps.runner.run(deps.ffprobePath, [
			"-v",
			"error",
			"-print_format",
			"json",
			"-show_streams",
			sourcePath,
		]);
		if (probe.code !== 0) {
			throw new Error(
				`ffprobe failed on the live reference source (code ${probe.code}): ${stderrTail(probe.stderr)}`,
			);
		}
		return geometryFromProbe(probe.stdout);
	}

	/**
	 * Extracts the raw per-frame signalstats from a distorted INPUT spec — a
	 * plain `-i <clip>` since  (the concat-demuxer pair it used to be
	 * decoded every fMP4 capture to zero frames). Kept as an argv fragment so the
	 * signalstats and libvmaf passes share one spelling. Raw stats (not the
	 * collapsed scalar) so the luma→enriched fallback can re-blend without
	 * re-running ffmpeg.
	 */
	async function distortedStats(
		input: DistortedInput,
		fps: number,
	): Promise<FrameStats[]> {
		const argv = [
			"-hide_banner",
			"-nostdin",
			"-v",
			"error",
			...input,
			"-vf",
			liveSignatureFilter(fps),
			"-an",
			"-f",
			"null",
			"-",
		];
		const run = await deps.runner.run(deps.ffmpegPath, argv);
		if (run.code !== 0) {
			throw new Error(
				`distorted signalstats extraction failed (code ${run.code}): ${stderrTail(run.stderr)}`,
			);
		}
		return parseSignalstats(run.stdout, { live: true });
	}

	/** The feeder's copy loop, reproduced: `-stream_loop (plays−1) -i source -c copy -f mpegts`. */
	async function pushSourceLoop(
		sourcePath: string,
		plays: number,
		destPath: string,
		options: { ignoreEditList?: boolean } = {},
	): Promise<void> {
		const run = await deps.runner.run(deps.ffmpegPath, [
			"-hide_banner",
			"-nostdin",
			"-v",
			"error",
			// The feeder pushes its normalized loop with the mp4 edit list ignored
			// (feeder/command.ts): the AAC delay frame's negative pts would
			// otherwise stretch every play by one audio frame. Same argv here.
			...(options.ignoreEditList ? ["-ignore_editlist", "1"] : []),
			"-stream_loop",
			String(Math.max(0, plays - 1)),
			"-i",
			sourcePath,
			"-c",
			"copy",
			"-f",
			"mpegts",
			destPath,
		]);
		if (run.code !== 0) {
			throw new Error(
				`reproducing the feeder's push failed (code ${run.code}): ${stderrTail(run.stderr)}`,
			);
		}
	}

	async function buildAlignedReference(
		pushedPath: string,
		startFrame: number,
		windowFrames: number,
		destPath: string,
		fps: number,
	): Promise<void> {
		// : the reference is cut from the PUSHED stream (the feeder's
		// own copy loop) decoded the way the live encoder decodes it — fps
		// conform, nothing else — so every loop transition, however long, is
		// the encoder's. `startFrame` is a decode index: ring start + offset.
		const argv = referencePieceArgs(
			pushedPath,
			startFrame,
			windowFrames,
			destPath,
			fps,
		);
		const run = await deps.runner.run(deps.ffmpegPath, argv);
		if (run.code !== 0) {
			throw new Error(
				`aligned-reference build failed (code ${run.code}): ${stderrTail(run.stderr)}`,
			);
		}
	}

	/** Scores ONE rendition end-to-end; throws on any ffmpeg failure. */
	async function scoreTarget(args: {
		vmafJobId: string;
		scoringVersion: number;
		clip: CapturedClip;
		model: string;
		target: LiveCaptureTarget;
		sourceStats: FrameStats[];
		/**
		 * The ALIGNED REFERENCE's frame geometry, probed off the source once per
		 * job. `buildAlignedReference` copies the source's W×H (its filter chain
		 * carries no `scale`) and re-times to `fps`, so the source's dimensions ARE
		 * the reference's — which is what the distorted side has to be conformed to.
		 */
		referenceGeometry: Geometry;
		/** The source object this reference was built from (null when the spool loop was used). */
		sourceProvenance: DownloadProvenance | null;
		liveSource: LiveVmafSource["receipt"];
		assertSource(): Promise<void>;
		/** Where the reference came from . */
		referenceSource: ReferenceSource;
		/** The signature grid for this job: the feeder profile's fps, else the default. */
		fps: number;
		/** Job-level warnings (the reference build) carried into every rendition's record. */
		inheritedWarnings: readonly string[];
		/** : the pushed loop timeline (period + holes) and its source mask. */
		timeline: LoopTimeline;
		sourceMask: readonly boolean[];
		/** The feeder's copy loop of the source, decoded like the encoder decodes it. */
		pushedPath: string;
		/** Decode index where the ring (loop 2, hole first) begins in `pushedPath`. */
		ringStart: number;
		/**
		 * The job's single sealed capture window.
		 * Every rendition of the job is captured over — and records
		 * THIS window; the endpoint is never re-read from `deps.now` here, which
		 * is what used to let it drift between renditions of one set.
		 */
		captureWindow: CaptureWindow;
		jobDir: string;
		resourceSession?: LocalVmafResourceSession;
	}): Promise<CaptureWindow> {
		const { target, jobDir, fps } = args;
		const { clip, captureWindow: window } = args;

		// One playable clip for either container  — never a
		// concat-demuxer list, which cannot open a bare fMP4 fragment.
		const distortedInput: DistortedInput = ["-i", clip.clipPath];

		const logPath = join(jobDir, `vmaf-${target.renditionKey}.json`);
		const alignedRefPath = join(jobDir, `aligned-${target.renditionKey}.nut`);
		const cleanup = [...clip.localPaths, logPath, alignedRefPath];
		let cleaned = false;
		const clean = async () => {
			if (cleaned) return;
			cleaned = true;
			for (const path of cleanup)
				await rm(path, { force: true }).catch(() => {});
		};
		try {
			// ── signatures: distorted raw stats (concat) + source raw stats ───────
			const distortedRaw = await distortedStats(distortedInput, fps);
			if (distortedRaw.length === 0) {
				throw new Error(
					`captured clip for rendition ${target.renditionKey} decoded to zero frames`,
				);
			}

			// ── align: per encoder segment over the full period  ───────
			const timeline = args.timeline;
			const segmentFrames = Math.max(
				1,
				Math.round(target.segmentLengthSec * fps),
			);
			const grid = liveAlignmentGrid(clip, fps, distortedRaw.length);
			const { alignment, signatureMode, signatureConflict } = alignWithFallback(
				args.sourceStats,
				distortedRaw,
				{
					segmentFrames,
					...grid,
					mask: args.sourceMask,
					includeThreshold: LOW_CONFIDENCE_THRESHOLD,
				},
			);
			const distortedFrames = distortedRaw.length;
			const sourceFrames = timeline.frames;
			// A window is trusted only with a confident, AGREEING majority: a
			// noise-free two-vs-two window reads exactly 0.5 (rev427 round 4), and
			// a slow drift and a bimodal window read alike on `confidence` — only
			// the drift spread tells them apart, so the warning names it.
			const agreeingMajority =
				alignment.includedSegments > 0 &&
				alignment.agreeingSegments * 2 > alignment.includedSegments;
			const lowConfidence =
				alignment.confidence < LOW_CONFIDENCE_THRESHOLD || !agreeingMajority;
			const warnings: string[] = [...args.inheritedWarnings];
			const cautions: string[] = [];
			if (signatureConflict) cautions.push("signature-conflict");
			// The estimate can still expose the observed minimum. Do not put
			// a recovered alignment on the same footing as a direct match.
			if (alignment.segments.some((seg) => seg.isolatedFrame !== undefined))
				cautions.push("isolated-frame-alignment");
			if (args.inheritedWarnings.length) cautions.push("reference-period");
			if (lowConfidence) cautions.push("low-confidence");
			if (alignment.drift.detected) cautions.push("drift");
			if (lowConfidence) {
				const spread = alignment.drift.maxDriftFrames;
				warnings.push(
					spread >= Math.floor(timeline.frames / 4)
						? `The window holds two alignments ${spread} frames apart (${alignment.agreeingSegments} of ${alignment.includedSegments} segments agree with the window offset) — each run was scored against its own offset, but the window as a whole is not trusted.`
						: `Low alignment confidence (${alignment.confidence.toFixed(2)}, ${alignment.agreeingSegments} of ${alignment.includedSegments} segments within a frame of the window offset, drift ${spread} frames) — the VMAF scores may be misaligned by more than ±1 frame.`,
				);
			}
			// The second instrument: the period read off the OUTPUT alone must
			// agree with the timeline (a multiple is the same period).
			const measuredPeriodFrames = estimatePeriodFrames(
				statsToSignature(
					distortedRaw.slice(grid.activeRange.start, grid.activeRange.end),
					{},
				),
				timeline.frames,
				periodSearchRadius(fps),
			);
			if (measuredPeriodFrames !== null) {
				const residue = measuredPeriodFrames % timeline.frames;
				if (Math.min(residue, timeline.frames - residue) > 1) {
					cautions.push("period-mismatch");
					warnings.push(
						`The output repeats every ${measuredPeriodFrames} frames but the pushed reference repeats every ${timeline.frames} — the reference period may be wrong (row #256).`,
					);
				}
			}

			// ── aligned reference: one piece per run of equal-offset segments ─────
			// Output frame i of a run at `offset` shows ring[(i + offset) mod F];
			// the piece for `[frameStart, frameEnd)` therefore starts at ring index
			// `offset + frameStart` and runs for the run's length.
			const referenceRuns = referenceRunsOf(
				alignment.segments,
				alignment.offset,
			);
			const referencePieces = referencePiecesOf(referenceRuns, timeline.frames);
			const pieces: { path: string; frames: number }[] = [];
			// A long window can repeat a short loop many times. Decode and
			// encode each distinct cut once, then reuse it in the input list.
			const cuts = new Map<string, string>();
			for (const [k, piece] of referencePieces.entries()) {
				const frames = piece.frameEnd - piece.frameStart;
				const key = `${piece.ringIndex}/${frames}`;
				let path = cuts.get(key);
				if (!path) {
					path =
						referencePieces.length === 1
							? alignedRefPath
							: join(jobDir, `aligned-${target.renditionKey}-${k}.nut`);
					if (path !== alignedRefPath) cleanup.push(path);
					await buildAlignedReference(
						args.pushedPath,
						args.ringStart + piece.ringIndex,
						frames,
						path,
						fps,
					);
					cuts.set(key, path);
				}
				pieces.push({ path, frames });
			}
			if (pieces.length > 1) {
				const listPath = join(jobDir, `aligned-${target.renditionKey}.txt`);
				cleanup.push(listPath);
				await writeFile(listPath, referenceList(pieces, fps));
				const joinRun = await deps.runner.run(
					deps.ffmpegPath,
					referenceJoinArgs(listPath, alignedRefPath),
				);
				if (joinRun.code !== 0) {
					throw new Error(
						`aligned-reference join failed (code ${joinRun.code}): ${stderrTail(joinRun.stderr)}`,
					);
				}
			}

			if (pieces.length > 1) {
				for (const path of cuts.values()) await rm(path, { force: true });
			}
			const referenceProbe = args.resourceSession
				? await probeResource(alignedRefPath)
				: undefined;
			const distortedProbe = args.resourceSession
				? await probeResource(clip.clipPath)
				: undefined;
			const pair =
				referenceProbe !== undefined && distortedProbe !== undefined
					? {
							reference: resourceVideoFromProbe(referenceProbe),
							distorted: resourceVideoFromProbe(distortedProbe),
							model: args.model,
							outputFps: fps,
						}
					: undefined;
			const modelPath = deps.resolveModelPath?.(args.model);
			const optionsFor = (
				allocation?: LocalResourcePlan,
			): VmafCommandOptions => ({
				referencePath: alignedRefPath,
				distortedPath: clip.clipPath,
				model: args.model,
				...(modelPath ? { modelPath } : {}),
				logPath,
				/**
				 * CONFORM THE DISTORTED SIDE, exactly as the VOD path does

				 *
				 * libvmaf needs identical W×H and frame rate on its two pads, and
				 * `buildVmafCommand` only emits the scale/fps nodes when these options
				 * are present. Without them the live runner compared a 720/540/360p
				 * capture against a 1080p aligned reference and ffmpeg refused: on the
				 * paid run only the ONE rendition whose geometry happened to match the
				 * source produced a score (jobs `abb76adf` / `05476522`, 1080p only),
				 * and multi-rendition live VMAF — the point of the feature — never
				 * worked at all.
				 *
				 * `fpsConform` is the SIGNATURE fps, not the source's probed rate:
				 * `buildAlignedReference` writes the reference through `fps=${fps}`, so
				 * that is the reference's actual cadence, and it is also the grid the
				 * alignment offset is counted in.
				 */
				scaleToReference: {
					width: args.referenceGeometry.width,
					height: args.referenceGeometry.height,
				},
				fpsConform: fps,
				...(allocation
					? {
							threads: allocation.threads,
							decoderThreads: allocation.decoderThreads,
							filterComplexThreads: allocation.filterComplexThreads,
						}
					: deps.threads !== undefined
						? { threads: deps.threads }
						: {}),
				...(deps.subsample !== undefined ? { subsample: deps.subsample } : {}),
			});
			const score = async (
				allocation?: LocalResourcePlan,
				runSignal: AbortSignal = signal,
				assertOwned?: () => Promise<void>,
			) => {
				try {
					const baseArgv = buildVmafCommand({
						...optionsFor(allocation),
						distortedPath: DISTORTED_PLACEHOLDER,
					});
					const argv = spliceDistortedInput(baseArgv, distortedInput);
					const run = await deps.runner.run(deps.ffmpegPath, argv, {
						signal: runSignal,
						abortKillAfterMs: 250,
					});
					runSignal.throwIfAborted();
					await assertOwned?.();
					if (run.code !== 0) {
						// Same actionable guidance as the VOD path for an unresolvable
						// model (e.g. a VMAF v1 model on a worker without VMAF_MODEL_DIR).
						if (isUnresolvableModel(run.stderr)) {
							throw new Error(unresolvableModelMessage(args.model, modelPath));
						}
						const sizeLimit = vmafSizeLimitFailureMessage(run.stderr, {
							model: args.model,
							width: args.referenceGeometry.width,
							height: args.referenceGeometry.height,
						});
						if (sizeLimit) throw new Error(sizeLimit);
						throw new Error(
							`libvmaf failed for live rendition ${target.renditionKey} (code ${run.code}): ${stderrTail(run.stderr)}`,
						);
					}
					const parsed = parseVmafJson(
						JSON.parse(await readFile(logPath, "utf8")),
						{ livePositions: true },
					);
					if (parsed.frames.length === 0) {
						throw new Error(
							`libvmaf produced no frame scores for live rendition ${target.renditionKey}`,
						);
					}
					// ── pool only the frames that have a reference and an aligned segment ─
					const masked = maskedByRuns(timeline, referenceRuns, distortedFrames);
					const maskedCount = masked.filter(Boolean).length;
					const excludedSegments = alignment.segments
						.filter((seg) => !seg.included)
						.map((seg) => seg.index);
					const aligned = new Array<boolean>(distortedFrames).fill(false);
					for (const seg of alignment.segments) {
						if (seg.included) aligned.fill(true, seg.frameStart, seg.frameEnd);
					}
					// The signature pass and libvmaf use the same fps conform. Index
					// by frameNum, never by the ordinal of a subsampled score.
					const stride = Math.max(1, deps.subsample ?? 1);
					const scope = liveCaptureMask(clip.selection, fps, distortedFrames);
					// PostgreSQL verifies this checksum for the paged index without
					// loading the full frame blobs into the Web process.
					const framesGzip = gzipSync(
						Buffer.from(JSON.stringify(parsed.frames)),
					);
					const { scoring, pooled: summary } = scoreLiveFrames({
						framesGzipSha256: createHash("sha256")
							.update(framesGzip)
							.digest("hex"),
						frames: parsed.frames,
						inferredFrameNumbers: parsed.inferredFrameNumbers,
						stride,
						masked,
						aligned,
						cautions,
						window: {
							...scope,
							commonSeconds: scope.comparable
								? clip.selection.timing.commonDurationSec
								: null,
						},
					});
					if (!scoring.included) {
						warnings.push(
							"No verified samples remain. Frame scores are retained for diagnosis only.",
						);
					} else if (scoring.status === "reference") {
						warnings.push(
							"Only the verified samples within this capture contribute to the estimate. Comparisons are unavailable.",
						);
					}
					if (scoring.missing)
						warnings.push(
							`${scoring.missing} expected output samples were not scored.`,
						);
					const live: LiveMetadata = {
						mode: "LIVE",
						alignmentVersion: 2,
						referenceSource: args.referenceSource,
						offset: alignment.offset,
						confidence: alignment.confidence,
						lowConfidence,
						fps,
						signatureMode,
						sourceFrames,
						distortedFrames,
						coarseOffset: null,
						drift: alignment.drift,
						loopMap: alignment.loopMap,
						timeline,
						referenceRuns,
						segments: alignment.segments.map((seg) => ({
							index: seg.index,
							frameStart: seg.frameStart,
							frameEnd: seg.frameEnd,
							offset: seg.offset,
							confidence: seg.confidence,
							comparableFrames: seg.comparableFrames,
							comparableAtWindowOffset: seg.comparableAtWindowOffset,
							...(seg.isolatedFrame !== undefined && {
								isolatedFrame: seg.isolatedFrame,
							}),
							included: seg.included,
						})),
						masked: {
							frames: maskedCount,
							share: distortedFrames === 0 ? 0 : maskedCount / distortedFrames,
						},
						excluded: {
							segments: excludedSegments,
							frames: distortedFrames - alignment.includedFrames,
						},
						pooledWithoutAlignment: false,
						scoring,
						includedFrames: scoring.included,
						unscoredFrames: scoring.total - scoring.scored,
						measuredPeriodFrames,
						captureSelection: clip.selection,
						// The job's single sealed window, identical on every rendition (row
						// #273) — the report proves the set was compared over one interval.
						captureWindow: window,
						...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
					};
					const pooled = { ...summary, live };
					// An aligned spool is the actual scoring input, distinct from the original
					// feeder object. Never imply version pinning from a local hash alone.
					const alignedReference = await verifiedFileIdentity(
						alignedRefPath,
					).catch(() => null);

					runSignal.throwIfAborted();
					await args.assertSource();
					await assertOwned?.();
					await insertLiveResult(deps.prisma, {
						vmafJobId: args.vmafJobId,
						renditionRef: renditionRef(target) as Prisma.InputJsonValue,
						pooled: pooled as unknown as Prisma.InputJsonValue,
						framesGzip,
						// Bind even a spool-only loop to its feeder. Keep object selectors internal.
						provenance: {
							/**
							 * WHICH window this row was captured over.
							 * The intended window is shared. Actual selected coverage can differ.
							 */
							rowEvidence: rowEvidence({
								geometry: { ...args.referenceGeometry, fps },
								model: args.model,
								scoringVersion: args.scoringVersion,
								stride,
								frames: parsed.inferredFrameNumbers ? [] : parsed.frames,
								referenceProbe,
								distortedProbe,
								liveFrameCount: distortedFrames,
							}),
							captureWindow: window,
							reference: args.sourceProvenance,
							liveSource: args.liveSource,
							alignedReference,
							referenceSource: args.referenceSource,
							distorted: {
								bucket: clip.bucket,
								keys: clip.keys,
								objects: clip.objects,
								segmentCount: clip.segmentCount,
								container: clip.container,
								pinned: clip.selection.timing.versionVerified,
								sha256: clip.sha256,
								bytes: clip.bytes,
								captureSelection: clip.selection,
							},
						} as unknown as Prisma.InputJsonValue,
					});
					// Echo the window this rendition actually recorded so the caller can
					// SEAL the set — the fail-closed check compares every rendition's
					// recorded window against the job's single window .
					return window;
				} finally {
					await clean();
				}
			};
			const resolver =
				args.resourceSession?.preparationScope === "exclusive-cpu"
					? undefined
					: deps.resolveLocalResources;
			return args.resourceSession && pair
				? await args.resourceSession.run(
						target.renditionKey,
						pair,
						1,
						score,
						resolver
							? () =>
									resolver({
										pair,
										pairCount: 1,
										options: optionsFor(),
										signal,
									})
							: undefined,
					)
				: await score();
		} finally {
			await clean();
		}
	}

	async function probeResource(path: string) {
		const probe = await deps.runner.run(deps.ffprobePath, [
			"-v",
			"error",
			"-show_streams",
			"-show_format",
			"-of",
			"json",
			path,
		]);
		if (probe.code !== 0)
			throw new Error("Cannot probe quality measurement input");
		return probe.stdout;
	}

	async function run(vmafJobId: string): Promise<LiveVmafResult> {
		// No `as LiveVmafJobRow | null`. That construction — a hand-written row
		// type `as`-cast onto a Prisma query — is what removed the compiler
		// from the loop in `vmaf/processor.ts`, where it left an entire
		// `select` unguarded. There is no `select` here today, so it hid
		// nothing; measured, though, adding one UNDER the cast gives tsc 0
		// while the same select without it gives 3 errors, so the cast was
		// pre-emptively disabling the check for whoever narrows this query
		// next (review-final).
		const row = await deps.prisma.vmafJob.findUnique({
			where: { id: vmafJobId },
		});
		if (!row) {
			console.warn(`[vmaf-live] job ${vmafJobId} not found — skipping`);
			return { acknowledged: true, vmafJobId, status: "MISSING", results: 0 };
		}
		const { count } = await deps.prisma.vmafJob.updateMany({
			where: { id: vmafJobId, status: "PENDING" },
			data: { status: "RUNNING", error: null },
		});
		if (count === 0) {
			return { acknowledged: true, vmafJobId, status: row.status, results: 0 };
		}

		let resultCount = 0;
		const jobDir = join(deps.workDir, vmafJobId);
		try {
			const parsedParams = liveVmafParams.safeParse(row.params);
			if (
				!parsedParams.success ||
				!row.organizationId ||
				!(row.createdAt instanceof Date)
			) {
				throw new Error(
					"The live VMAF reference receipt is missing or invalid. Capture again from the running pseudo-live feeder.",
				);
			}
			const params = parsedParams.data;
			const { windowSeconds, liveChannelId, liveChannelRunId, liveSource } =
				params;
			const organizationId = row.organizationId;

			/**
			 * Record the subsample stride here too. The live path APPLIES `n_subsample`
			 * (below, in the libvmaf options) exactly as the VOD path does, so a live
			 * report can be subsampled — and without this it would render as full
			 * precision, which is the opposite of what the QC screens now promise. The
			 * VOD half of this shipped first and this gap is the same defect in the
			 * other path.
			 *
			 * MERGED, never rebuilt: this row's `params` carries `liveChannelId`, and
			 * `/api/live-channels/[id]` QUERIES on it as a JSON path
			 * (`params: { path: ["liveChannelId"], equals: id }`), so clobbering the
			 * object would silently empty the channel page's VMAF list rather than
			 * merely losing a badge. Best-effort — report metadata must never fail a
			 * scoring run.
			 */
			if (deps.subsample !== undefined && deps.subsample > 1) {
				await deps.prisma.vmafJob
					.update({
						where: { id: vmafJobId },
						data: {
							params: {
								...(params as unknown as Prisma.InputJsonObject),
								subsample: deps.subsample,
							},
						},
					})
					.catch((err: unknown) => {
						console.error(
							"[worker:vmaf] could not record live subsample stride:",
							err,
						);
					});
			}

			// A later airing may be current by now. Read only the named run and
			// check it still belongs to this tenant and channel, including on retry.
			const loadSource = async () => {
				const channel = await deps.prisma.liveChannel.findUnique({
					where: { id: liveChannelId, organizationId },
					select: { id: true, organizationId: true, plan: true },
				});
				if (
					!channel ||
					channel.id !== liveChannelId ||
					channel.organizationId !== organizationId
				)
					throw new Error("The live channel no longer exists.");
				const run = await deps.prisma.liveChannelRun.findUnique({
					where: { id: liveChannelRunId, liveChannelId, organizationId },
					select: LIVE_VMAF_RUN_SELECT,
				});
				if (
					!run ||
					run.id !== liveChannelRunId ||
					run.liveChannelId !== liveChannelId ||
					run.organizationId !== organizationId
				)
					throw new Error(
						"The run this capture was created for no longer exists.",
					);
				const parsedPlan = historicalLiveChannelPlanSchema.safeParse(
					channel.plan,
				);
				if (!parsedPlan.success)
					throw new Error("The recorded live channel plan is invalid.");
				const plan = effectiveLivePlanForRun(parsedPlan.data, run);
				if (!plan)
					throw new Error(
						"the run's recorded output prefix does not match this build's rebase derivation — cannot locate the run's segments",
					);

				const outputs = await readLiveVmafOutputs(deps.prisma, run, plan);
				if (!outputs)
					throw new Error(
						"The live capture storage destination cannot be verified for this airing.",
					);
				const source = await readLiveVmafSource(
					deps.prisma,
					{ run, plan: channel.plan, outputs },
					row.createdAt,
				);
				if (
					!source ||
					canonicalJson(source.receipt) !== canonicalJson(liveSource)
				)
					throw new Error(
						"The live VMAF reference cannot be verified. There is no attached feeder matching the recorded airing, push attempt and source. Capture again with a single confirmed feeder.",
					);
				return { plan, source, outputs, runStartedAt: run.createdAt.getTime() };
			};
			const assertSource = async () => {
				await loadSource();
			};
			const { plan, source, runStartedAt } = await loadSource();
			const { feeder, profile } = source;
			const targets = enumerateLiveCaptureTargets(plan);
			await writeProgress(vmafJobId, targets.length, 0);
			if (targets.length === 0) {
				return await markTerminal(vmafJobId, "FINISHED", 0);
			}

			const resourceSession = deps.localResources?.begin(signal);
			// Queue delays must never advance the admitted interval.
			const capture = async () => {
				try {
					await mkdir(jobDir, { recursive: true });

					// ── the reference: what the encoder actually ingested ─────────────────
					//  follow-up: a feeder that normalized its source pushes
					// `<sessionId>.loop.mp4` (feeder/command.ts) and records its profile;
					// the reference is THAT loop — the spool copy when this process also
					// runs the feeder, else the same loop rebuilt from the same source
					// with the profile's pins. A session that pushed before the feeder
					// normalized (no profile) keeps the raw-source reproduction below.
					// Recheck after waiting for resources, before reading a credential
					// or copying a spool from a potentially superseded owner.
					await assertSource();
					const fps = profile?.fps ?? defaultFps;
					const inheritedWarnings: string[] = [];
					const sourcePath = join(jobDir, "source.mp4");
					let sourceProvenance: DownloadProvenance | null = null;
					let referenceSource: ReferenceSource;
					let referencePath: string;
					if (profile) {
						const loopPath = join(jobDir, "loop.mp4");
						const spooled = deps.spoolDir
							? normalizedSpoolPath(deps.spoolDir, feeder.id)
							: null;
						let spoolCopied = false;
						if (spooled && existsSync(spooled)) {
							try {
								await copyFile(spooled, loopPath);
								spoolCopied = true;
							} catch (err) {
								// The feeder's own `finally` removes the loop when the session
								// ends; losing that race is not an error, the rebuild below is.
								if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
									throw new Error(
										"Cannot safely copy the recorded feeder loop.",
									);
								}
							}
						}
						if (spoolCopied) {
							referenceSource = "spool-loop";
						} else {
							const avcHardware = resolveAvcHardware();
							if (
								profile.normalizer.version !== 2 ||
								profile.normalizer.encoder !== avcHardware.encoder
							)
								throw new Error(
									"Cannot rebuild the feeder loop with a different normalizer",
								);
							sourceProvenance = await downloadSourceMp4(source, sourcePath);
							await assertSource();
							const sourceProbe = await deps.runner.run(
								deps.ffprobePath,
								probeArgs(sourcePath),
							);
							if (sourceProbe.code !== 0) {
								throw new Error(
									`ffprobe of the source failed (code ${sourceProbe.code}): ${stderrTail(sourceProbe.stderr)}`,
								);
							}
							const span = sourceVideoSpan(parseProbeJson(sourceProbe.stdout));
							const rebuild = await deps.runner.run(
								deps.ffmpegPath,
								buildNormalizeCommand({
									avcHardware,
									sourcePath,
									destPath: loopPath,
									fps: profile.fps,
									protocol:
										feeder.protocol === "SRT_CALLER" ? "SRT_CALLER" : "RTMP",
									...(profile.normalise
										? { normalise: profile.normalise }
										: {}),
									videoStartSec: span.videoStartSec,
									videoDurationSec: span.videoDurationSec,
								}),
							);
							if (rebuild.code !== 0) {
								throw new Error(
									`rebuilding the feeder's normalized loop failed (code ${rebuild.code}): ${stderrTail(rebuild.stderr)}`,
								);
							}
							referenceSource = "renormalized-source";
						}
						// The loop's own probe must reproduce the profile the feeder pushed.
						const loopProbe = await deps.runner.run(
							deps.ffprobePath,
							probeArgs(loopPath),
						);
						if (loopProbe.code !== 0) {
							throw new Error(
								`ffprobe of the reference loop failed (code ${loopProbe.code}): ${stderrTail(loopProbe.stderr)}`,
							);
						}
						const rebuilt = loopProfileFromProbe(
							parseProbeJson(loopProbe.stdout),
							profile.fps,
							profile.sourceSha256,
							profile.recordedAt,
							profile.normalizer,
						);
						if (rebuilt.frames !== profile.frames) {
							throw new Error(
								`the reference loop has ${rebuilt.frames} frames but the feeder pushed ${profile.frames} (${referenceSource}) — the reference cannot be trusted (row #256)`,
							);
						}
						// The audio end co-determines the copy-loop period (feeder/command.ts):
						// a rebuild whose AAC framing ends later would stretch every play.
						if (
							Math.abs(rebuilt.audioEndSec - profile.audioEndSec) >=
							1 / profile.fps
						) {
							throw new Error(
								`the reference loop's audio ends at ${rebuilt.audioEndSec.toFixed(4)} s but the feeder's ended at ${profile.audioEndSec.toFixed(4)} s (${referenceSource}) — the copy-loop period would differ (row #256)`,
							);
						}
						if (
							profile.normalizer.version !== 2 ||
							(await digestNormalizedLoop(deps, loopPath)) !==
								profile.normalizer.loopSha256
						)
							throw new Error(
								"The reference loop bytes differ from the loop the feeder pushed",
							);
						referencePath = loopPath;
					} else {
						sourceProvenance = await downloadSourceMp4(source, sourcePath);
						referenceSource = "raw-source";
						referencePath = sourcePath;
					}
					// The geometry every rendition's distorted clip is scaled to — probed
					// once, here, for the same reason the stats below are extracted once.
					await assertSource();
					const referenceGeometry = await probeSourceGeometry(referencePath);
					// libvmaf does not score every picture size with a VMAF v1 model
					// (see the VOD runner). Every rendition is compared at this size, so
					// say the limit before any capture. The aligned reference is a new
					// encode whose chroma layout is not known here: this refuses what no
					// layout can score, and a failed run names the rest.
					const sizeLimit = vmafSizeLimitMessage({
						model: row.model,
						width: referenceGeometry.width,
						height: referenceGeometry.height,
					});
					if (sizeLimit) throw new Error(sizeLimit);
					// : the reference is the feeder's OWN push. `-stream_loop …
					// -c copy` repeats the container with whatever transition the
					// container's timestamps produce (measured: 300.7 frames per loop for
					// a raw source whose video starts 1 s in — not the video's 270, not
					// even the container's 300; exactly F for a normalized loop), and the
					// live encoder sees exactly that. So the push is reproduced here and
					// decoded the way the encoder decodes it; the ring, the mask and the
					// reference are all cut from that decode. Exact for copy mode over
					// SRT (`-c copy -f mpegts`); RTMP's flv mux and the transcode modes
					// keep the same `-stream_loop` period, and a ±1-frame transition
					// difference is absorbed by the mask and the per-segment offsets.
					let probeFrames: number;
					let videoFrames: number;
					if (profile) {
						probeFrames = profile.frames;
						videoFrames = profile.frames;
					} else {
						const probe = await probeContainerLoop({
							runner: deps.runner,
							ffprobePath: deps.ffprobePath,
							path: referencePath,
						});
						probeFrames = Math.max(1, Math.round(probe.durationSec * fps));
						videoFrames = Math.max(0, Math.round(probe.videoDurationSec * fps));
					}
					// Enough plays for the ring and the period estimator's window — the
					// invariant and the cost are on `pushedPlaysFor`.
					const pushedPlays = pushedPlaysFor(probeFrames, fps);
					const pushedPath = join(jobDir, "pushed.ts");
					await pushSourceLoop(referencePath, pushedPlays, pushedPath, {
						ignoreEditList: profile !== null,
					});
					const decodedStats = await extractStats({
						runner: deps.runner,
						ffmpegPath: deps.ffmpegPath,
						path: pushedPath,
						options: { fps, live: true },
					});
					// The period the ENCODER sees, read off the decode itself; the probe's
					// container span (or the feeder profile) is the anchor of the search.
					const measured = estimatePeriodFrames(
						statsToSignature(decodedStats, {}),
						probeFrames,
						periodSearchRadius(fps),
					);
					let periodFrames: number;
					let timeline: LoopTimeline;
					if (profile) {
						// The profile is what the encoder ingested; the decode is the
						// cross-check. A disagreement means the reproduction differs from
						// the push and is said, never silently overruled.
						periodFrames = profile.frames;
						timeline = timelineFromProfile(profile);
						if (measured !== null && measured !== profile.frames) {
							inheritedWarnings.push(
								`The reproduced push measured a ${measured}-frame period but the feeder's loop profile says ${profile.frames}; the profile was used.`,
							);
						}
					} else {
						periodFrames = measured ?? probeFrames;
						const holeFrames = Math.max(0, periodFrames - videoFrames);
						timeline = {
							source: "container-probe",
							fps,
							frames: periodFrames,
							loopSeconds: periodFrames / fps,
							holes:
								holeFrames > 0 ? [{ fromFrame: 0, toFrame: holeFrames }] : [],
						};
					}
					// Loop 1 has no head (nothing precedes the first frame); the ring is
					// loop 2 — starting at the first frame after loop 1's video, i.e. at
					// the hole the encoder fills by repeating the last frame (no hole for
					// a normalized loop: loop 2 starts exactly one period in).
					const ringStart = Math.min(videoFrames, periodFrames);
					if (decodedStats.length < ringStart + periodFrames) {
						throw new Error(
							`the pushed reference decoded ${decodedStats.length} frames but the ring needs ${ringStart + periodFrames} (period ${periodFrames}) — the period cannot be trusted (row #256)`,
						);
					}
					const sourceStats = decodedStats.slice(
						ringStart,
						ringStart + periodFrames,
					);
					const sourceMask = sourceMaskOf(timeline);
					// Reference construction may take minutes. Re-read validated
					// credential versions now to allow a same-destination key rotation.
					const { outputs } = await loadSource();

					const captureDeps: CaptureDeps = {
						signal,
						probe: {
							runner: deps.runner,
							ffprobePath: deps.ffprobePath,
							signatureFps: fps,
						},
						// Use only the credential snapshot that matches the admitted
						// destination. A same-ID edit after the database read must not move
						// even one rendition to a different endpoint.
						resolveCredential: async (id) => {
							try {
								const locations = outputs.filter((o) => o.credentialId === id);
								if (!locations.length) throw new Error();
								const credential = await deps.resolveCredential(id);
								if (
									locations.some(
										(o) =>
											credential.provider !== o.provider ||
											credential.updatedAt?.getTime() !==
												o.updatedAt.getTime() ||
											liveOutputFingerprint(
												{ provider: o.provider, config: credential.config },
												id,
												o.bucket,
											) !== o.fingerprint,
									)
								)
									throw new Error();
								return credential;
							} catch {
								signal.throwIfAborted();
								throw new Error(
									"The live capture storage destination could not be verified.",
								);
							}
						},
						...(deps.makeBrowser ? { makeBrowser: deps.makeBrowser } : {}),
					};

					// readLiveVmafSource proves that this attempt was connected
					// before admission and did not stop before it. Never let queue
					// delays, retries or a later airing advance that upper bound.
					const connectedAt = source.providerAcceptedAt.getTime();
					const endpoint = Math.min(
						row.createdAt.getTime(),
						Date.parse(deps.now()),
					);
					const jobWindow = windowFromNow(
						vmafJobId,
						new Date(endpoint).toISOString(),
						windowSeconds,
						connectedAt,
					);
					const captured = await captureRenditionSet({
						deps: captureDeps,
						plan,
						targets,
						jobDir,
						windowSeconds,
						requestedAt: row.createdAt.toISOString(),
						attempt: { runStartedAt, connectedAt },
						now: Date.parse(jobWindow.to),
						fallbackCount: FALLBACK_SEGMENT_COUNT,
					});

					// One rendition's failure leaves the OTHERS scored (
					// review-331 I1): a single throw — a truncated listing, a capture the
					// storage refused — used to abort every rendition after it and mark
					// the whole job ERROR with the earlier rows orphaned under it. Each
					// target is isolated; the job still ends ERROR, naming exactly which
					// renditions went unscored and why, and the scored rows are kept.
					const unscored: string[] = [];
					const sealed: SealedRendition[] = [];
					for (const target of targets) {
						try {
							const clip = captured.get(target.renditionKey);
							if (!clip || clip instanceof Error)
								throw clip ?? Error("Missing live capture");
							const window = await scoreTarget({
								vmafJobId,
								clip,
								scoringVersion: row.scoringVersion,
								model: row.model,
								target,
								sourceStats,
								referenceGeometry,
								sourceProvenance,
								liveSource: source.receipt,
								assertSource,
								referenceSource,
								fps,
								inheritedWarnings,
								timeline,
								sourceMask,
								pushedPath,
								ringStart,
								captureWindow: jobWindow,
								jobDir,
								resourceSession,
							});
							sealed.push({ renditionKey: target.renditionKey, window });
							resultCount += 1;
							// Sequential targets: absolute counts heal a missed earlier write.
							await writeProgress(vmafJobId, targets.length, resultCount);
						} catch (err) {
							const reason = err instanceof Error ? err.message : String(err);
							unscored.push(`${target.renditionKey}: ${reason}`);
						}
					}

					if (resourceSession) {
						const report = resourceSession.report();
						await deps.prisma.vmafJob
							.update({
								where: { id: vmafJobId },
								data: {
									cores: Math.max(1, Math.floor(report.cpuCapacity)),
									concurrency: 1,
									...(report.units.length
										? {
												threads: Math.max(
													...report.units.map((unit) => unit.threads),
												),
											}
										: {}),
									params: {
										...(params as unknown as Prisma.InputJsonObject),
										...(deps.subsample !== undefined && deps.subsample > 1
											? { subsample: deps.subsample }
											: {}),
										localResources: report as unknown as Prisma.InputJsonValue,
									},
								},
							})
							.catch(() => {});
					}
					await rm(sourcePath, { force: true }).catch(() => {});
					if (unscored.length > 0) {
						throw new Error(
							`${unscored.length} of ${targets.length} rendition(s) not scored (${resultCount} scored and kept): ${unscored.join(" | ")}`,
						);
					}
					// FAIL CLOSED on a mixed set:
					// every scored rendition must carry the job's single window. A
					// rendition captured over a drifted window is an inconsistency the seal
					// rejects — the scored rows are kept, but the set is NOT recorded as a
					// comparable FINISHED set. In correct code this never fires (every target
					// records `jobWindow`); it is the explicit guard the invariant rests on.
					const drifted = captureWindowMismatches(sealed, jobWindow);
					if (drifted.length > 0) {
						throw new Error(
							`live VMAF capture-window seal failed: rendition(s) ${drifted.join(", ")} were not captured over the job's single window ${jobWindow.captureWindowId} [${jobWindow.from}, ${jobWindow.to}] — a multi-rendition set over drifting windows is not comparable and is not sealed FINISHED (row #273)`,
						);
					}
					await assertSource();
					return await markTerminal(vmafJobId, "FINISHED", resultCount);
				} finally {
					await rm(jobDir, { recursive: true, force: true }).catch(() => {});
				}
			};
			return resourceSession
				? await resourceSession.prepared("live-window", capture)
				: await capture();
		} catch (err) {
			if (signal.aborted) throw signal.reason;
			const message = err instanceof Error ? err.message : "live vmaf failed";
			await markTerminal(vmafJobId, "ERROR", resultCount, message);
			throw err;
		} finally {
			await rm(jobDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	return {
		async process(jobData: unknown): Promise<LiveVmafResult> {
			const { vmafJobId } = vmafJobSchema.parse(jobData);
			return run(vmafJobId);
		},
	};
}

export type LiveVmafProcessor = ReturnType<typeof createLiveVmafProcessor>;

/** Placeholder the distorted input replaces in the libvmaf argv. */
const DISTORTED_PLACEHOLDER = "__distorted__";

/**
 * Replaces the placeholder distorted `-i __distorted__` in a buildVmafCommand
 * argv with the real distorted input args (`-i <clip>`, the assembled capture).
 * buildVmafCommand always emits the distorted input FIRST as `-i <path>`; we
 * swap that single `-i __distorted__` token-pair for the provided input args.
 */
export function spliceDistortedInput(
	baseArgv: string[],
	distortedInput: DistortedInput,
): string[] {
	const idx = baseArgv.indexOf(DISTORTED_PLACEHOLDER);
	if (idx < 1 || baseArgv[idx - 1] !== "-i") {
		throw new Error("could not locate the distorted input placeholder in argv");
	}
	return [
		...baseArgv.slice(0, idx - 1),
		...distortedInput,
		...baseArgv.slice(idx + 1),
	];
}
