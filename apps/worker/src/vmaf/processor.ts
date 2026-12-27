import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
	type BandingTarget,
	computePooled,
	computePsnrPooled,
	type EncodingPlan,
	enumerateBandingTargets,
	enumerateExistingHlsQcTargets,
	enumerateExistingMp4Targets,
	enumerateExistingQcMirrorTargets,
	enumerateFrameIndexQcTargets,
	enumerateQcTargets,
	evaluateQcGate,
	frameIndexDisplayGeometry,
	gateExpectedRenditionKeys,
	HDR_VMAF_SCORING_VERSION,
	type HdrMeasurement,
	type HdrReferenceColor,
	type HlsQcEvidence,
	type HlsQcTarget,
	hasOnlyXdcamVideo,
	hdrInputFromProbe,
	historicalEncodingPlanSchema,
	isHdrVmafModel,
	isLocalGpuEnabled,
	isPerTitleRendition,
	matchesExpectedAzureAccount,
	type OrchestratorJob,
	PER_TITLE_ATTRIBUTION_VERSION,
	PER_TITLE_SCHEMA_VERSION,
	type PerTitleProviderResult,
	type PerTitleResultsSnapshot,
	parseVmafJson,
	perTitleResultsView,
	perTitleRungsFromSnapshot,
	perTitleVariantFromPath,
	type QcGate,
	type QcTarget,
	qcMirrorOutputCollisions,
	type RenditionPooled,
	redactSecrets,
	sameQcTargetPopulation,
	sampleAspectRatioFromProbe,
	sharedAzureContainers,
	VMAF_FRAME_INDEX_SCORING_VERSION,
	type VmafCloudProfile,
	type VmafCommandOptions,
	type VmafExecution,
	type VmafReferenceGeometry,
	type VmafReferencePreparationEvidence,
	vmafChromaLayout,
	vmafCloudProfileSchema,
	vmafConvertedChromaLayout,
	vmafExecutionSchema,
	vmafJobSchema,
	vmafReferencePreparationEvidenceSchema,
	vmafSizeLimitFailureMessage,
	vmafSizeLimitMessage,
	vmafSourceFor,
} from "@bitovp/core";
import {
	BANDING_JOB_SCORING_VERSION,
	bandingPooledSchema,
} from "@bitovp/core/banding";
import { localGpuAllowsMeasurement } from "@bitovp/core/local-gpu";
import {
	type AppPrismaClient,
	autoTriggerKey,
	labManualTriggerPrefix,
	type Prisma,
} from "@bitovp/db";
import type { ProcessRunner } from "../feeder/supervisor";
import type { EmitProductEvent } from "../notify/emitter";
import {
	type ContinuationOwner,
	continuationOwner,
	deliveryIdentity,
	deliveryPayload,
	deliveryRelations,
	qcContinuationJobId,
	watchGeneration,
} from "../orchestrator/delivery-identity";
import type { ResolvedCredential } from "../orchestrator/executor";
import { ResetRowDeleted, whileRowExists } from "../reset/row-liveness";
import { type BandingRun, measureBanding } from "./banding-measure";
import { bandingNativeAvailable } from "./banding-native";
import {
	bandingResourcePair,
	type ResolveBandingResources,
} from "./banding-resources";
import { bandingInputFromProbe } from "./banding-score";
import type { CloudScoreRequest } from "./cloud/controller";
import { signGcsVmafInput } from "./cloud/remote-input";
import { VmafDeadlineExceeded, withVmafDeadline } from "./deadline";
import {
	type DownloadProvenance,
	defaultVmafDownload,
	type VmafDownload,
} from "./download";
import {
	localScoringGeneration,
	ownedScoringSnapshot,
} from "./execution-generation";
import {
	type Geometry,
	geometryFromProbe,
	pixelFormatFromProbe,
} from "./geometry";
import type { DecodePolicy } from "./hardware-decode";
import { hdrReferenceInputOptions } from "./hdr-reference-input";
import { runHdrVmafScore } from "./hdr-score";
import { acquireHlsQcOutput } from "./hls-source";
import { bindIntakeQcReference } from "./intake-reference";
import type {
	LocalVmafResourceSession,
	LocalVmafResources,
} from "./local-resources";
import { type LocalVmafExecution, runLocalVmafScore } from "./local-score";
import {
	type LocalSelection,
	type NativeLocalSelection,
	resolveBandingSelection,
	resolveLocalSelection,
	type SelectLocalNative,
} from "./local-selection";
import { claimMeasurement } from "./measurement";
import { isUnresolvableModel, unresolvableModelMessage } from "./model-error";
import { NativePairRefusal, nativePair } from "./native-score";
import {
	type NativeScoreReuseContext,
	sealVerifiedNativeScore,
	type VerifiedNativeScore,
} from "./native-score-reuse";
import { providerOutputIdsFromStepLog } from "./provider-outputs";
import { prepareDisplayScaleReference } from "./reference-preparation";
import {
	defaultKeyLister,
	type KeyLister,
	resolveDistortedKeys,
} from "./resolve-distorted";
import {
	type LocalResourcePlan,
	type ResourcePair,
	type ResourceVideo,
	resourceVideoFromProbe,
} from "./resource-plan";
import { vodRowEvidence } from "./row-evidence";
import { bindWatchReference, type WatchReference } from "./watch-reference";

/**
 * VOD VMAF runner (P4-PR3): scores a FINISHED qc-enabled encoding with our
 * own ffmpeg+libvmaf pipeline (Bitmovin has no VMAF API). Job data is
 * `{ vmafJobId }`; the row carries the encodingJob whose plan named the
 * renditions and the `qc/<key>.mp4` mirrors the compiler emitted.
 *
 * Per video rendition the compiler mirrored: download the REFERENCE (the
 * encoding's source mezzanine, once — every rendition shares it) and the
 * DISTORTED (`qc/<key>.mp4`), conform the distorted to the reference
 * geometry (libvmaf requires identical W×H + fps), run libvmaf, then pool
 * the per-frame scores into a VmafResult. The full per-frame array is
 * gzipped into `framesGzip` (a 3h clip is ~324k frames — JSON would bloat
 * the row and Postgres TOAST; gzip is the single efficient path and the
 * report gunzips). `frames` stays null.
 *
 * Status: PENDING → RUNNING (atomic claim) → FINISHED, or ERROR with a
 * redacted message on any failure. Partial VmafResults that already
 * succeeded are kept (they are real measurements); the JOB status reflects
 * the failure so the UI never reads a half-done run as complete.
 *
 * Secret discipline mirrors the feeder: credentials are resolved at use and
 * never logged; ffmpeg stderr is redacted before it enters an error string.
 */

/**
 * Producer surface of the orchestrator queue  — the
 * continuation hop that wakes an AWAITING_QC job once the verdict is written.
 * Structural so tests need no bullmq; `getJob` exists for the claim-failed
 * self-heal (a stalled-redelivery re-checks whether the continuation ever
 * landed and re-adds it if not).
 */
export type OrchestratorQueueLike = {
	add(
		name: string,
		data: OrchestratorJob,
		opts: { jobId: string; removeOnComplete: number; removeOnFail: number },
	): Promise<unknown>;
	getJob(jobId: string): Promise<unknown | null | undefined>;
};

/**
 * Continuation jobId — a DASH, not a colon (BullMQ rejects `:` in custom
 * ids). Scoped PER MEASUREMENT (review-201 I2): a fixed id could fire once,
 * ever — BullMQ silently no-ops an add whose id exists in ANY state, and
 * removeOnComplete retains 1000 completions, so a deleted-and-remeasured
 * VmafJob's fresh verdict could never wake the parked job again (the exact
 * swallow the retry route's timestamped-id comment warns about). Keyed by
 * vmafJobId rather than a timestamp so the SAME measurement still dedupes
 * its redeliveries and the claim-failed self-heal can probe for it.
 */
export { qcContinuationJobId };

export type ResolveLocalVmafResources = (request: {
	pair: ResourcePair;
	pairCount: number;
	options: VmafCommandOptions;
	signal: AbortSignal;
	referenceProbe?: string;
	distortedProbe?: string;
	selectedNativeDevice?: number;
	selectedNativeIdentity?: NativeLocalSelection["identity"];
}) => Promise<LocalResourcePlan>;

export type VmafProcessorDeps = {
	decodePolicy?: DecodePolicy;
	scoringBackend?: "cpu" | "cuda" | "vulkan";
	nativePath?: string;
	localResources?: LocalVmafResources;
	resolveLocalResources?: ResolveLocalVmafResources;
	resolveBandingResources?: ResolveBandingResources;
	selectLocalNative?: SelectLocalNative;
	nativeSelectionFailure?: Error;
	reuseVerifiedNativeResults?: boolean;
	cloudScore?: (request: CloudScoreRequest) => Promise<void>;
	resolveCloudProfile?: (profileId: string) => Promise<VmafCloudProfile>;
	/** Product-event emit ; never throws. */
	emitEvent?: EmitProductEvent;
	/** Orchestrator producer. Absent ⇒ gate plans still score
	 * and store verdicts, but no continuation is enqueued — wire it in every
	    real deployment; tests without gates omit it. */
	orchestratorQueue?: OrchestratorQueueLike;
	prisma: AppPrismaClient;
	resolveCredential(credentialId: string): Promise<ResolvedCredential>;
	runner: ProcessRunner;
	/** Local probes/scoring can use a supervisor; cloud work keeps the raw runner. */
	localRunner?: ProcessRunner;
	ffmpegPath: string;
	ffprobePath: string;
	/** Isolated HDR runtime; never falls back to the SDR binary. */
	hdrFfmpegPath?: string;
	hdrFfprobePath?: string;
	/** Working directory root; a per-job subdir is created under it. */
	workDir: string;
	now(): string;
	/** Injectable download (tests run without fs/network). */
	download?: VmafDownload;
	/** Injectable object lister — resolves per-title placeholder mirror keys. */
	listKeys?: KeyLister;
	/** libvmaf worker threads (n_threads); omitted ⇒ libvmaf default. */
	threads?: number;
	/**
	 * Frame subsample stride (libvmaf n_subsample); omitted ⇒ full precision.
	 * When > 1, only every Nth frame is scored — faster, sparser per-frame
	 * series, less-reliable min (the pooled mean is barely affected).
	 */
	subsample?: number;
	/** How many qc mirrors (per-title rungs) to score concurrently (default 1). */
	concurrency?: number;
	/** Worker CPU core count at run time — recorded for report observability. */
	cores?: number;
	/**
	 * Resolves a model NAME to a local model-JSON path when the image bundles it
	 * (VMAF_MODEL_DIR), so the runner can load it with `model=path=` instead of
	 * `model=version=`. Required for the "VMAF v1" models (vmaf_v1.0.16_*), which
	 * no libvmaf build exposes as a built-in. Returns undefined ⇒ fall back to
	 * the built-in version (the v0.6.1 family, available on the host too).
	 */
	resolveModelPath?: (model: string) => string | undefined;
};

class VmafStopped extends Error {}

function assertExecutionActive(signal: AbortSignal, execution: VmafExecution) {
	signal.throwIfAborted();
	if (
		execution.backend === "LOCAL" &&
		execution.deadlineAt &&
		Date.parse(execution.deadlineAt) <= Date.now()
	)
		throw new VmafDeadlineExceeded();
}

export type VmafResult = {
	acknowledged: true;
	vmafJobId: string;
	status: string;
	results: number;
};

/**
 * DELETED, deliberately: a hand-written row type intersected onto Prisma's
 * inferred type and then `as`-cast onto a `select`ed query.
 *
 * The cast re-asserted `plan` / `createdAt` / `name` / `labels` whatever the
 * SELECT actually requested, so it did not leave one field unguarded — it left
 * the WHOLE select unguarded. Measured (review-final, reproduced here): drop
 * `name: true` from the select and `tsc` reports zero errors and all 38 tests
 * pass, while in production `row.encodingJob.name` becomes `undefined`,
 * `JOB_QC_FAILED` fails `productEventSchema`'s `name: z.string`, and
 * `notify/emitter.ts` logs "DROPPED schema-invalid" and RETURNS — so the QC
 * gate would block delivery and nobody would ever be told. On 's KEY
 * feature that is the worst available failure mode.
 *
 * Removing the cast typechecks clean — Prisma's inferred type already
 * satisfies every consumer — so the cast bought no safety and only
 * suppressed. This is the one construction, of 37 `select` sites in the
 * worker, that took the compiler out of the loop.
 */

/**
 * Gate context threaded to markTerminal (#86/#198). Present only for the
 * encoding's exact AUTO measurement with a valid gate plan. Other measurements
 * retain scoring and terminal reporting without changing delivery decisions.
 */
type GateOwner = ContinuationOwner & {
	encodingJobId: string;
	parked: boolean;
};
type GateContext = GateOwner & {
	gate: QcGate;
	/** The plan's promised measurement population (review-201 C2) — every
	    video rendition key, resolvability-unfiltered. */
	expected: string[];
	/**
	 * Per-title rungs the provider built that this run could not score
	 *  — filled in once the work list is known, held to the bar
	 * as failing actuals. Absent means "nothing unmeasured", never "unknown".
	 */
	unmeasured?: { rendition: string; variant?: string }[];
	jobName: string;
	jobLabels: string[];
};

/**
 * The captured per-title ladder for this encoding  — resolved by
 * the SAME rule the detail view uses (`perTitleResultsView`, core): best
 * evidence wins between the operator's manual capture and the capture step's
 * own response, scored by completeness and rung count. Review-329 caught the
 * first cut re-implementing this as "manual wins if it parses": a short manual
 * capture then shadowed a fuller step capture forever, and a rung absent from
 * the shorter snapshot was not `{missing}` — it was invisible, which is this
 * row's own failure mode through a different door.
 */
function capturedPerTitleSnapshot(job: {
	snapshots: unknown;
	stepLog: unknown;
}): PerTitleResultsSnapshot | undefined {
	const view = perTitleResultsView({
		stepLog: job.stepLog,
		snapshots: job.snapshots,
	});
	return "snapshot" in view ? view.snapshot : undefined;
}

/** One rung the run was asked to measure and could not, with the reason. */
type UnmeasuredRung = { rendition: string; variant: string; reason: string };

/**
 * The unmeasured rungs, spelled out for the job's `error` field.
 *
 * Named per rung (`rendition[variant]: why`), never counted, because the count
 * alone is what made the paid audit's `unmeasured 7` unactionable: "the captured
 * ladder attributes no rung to this rendition" (attribution abstained — see
 * `attributeResult`, which needs exactly ONE per-title template of the codec)
 * and "none is a QC mirror under a qc/ directory" (the ladder was captured but
 * the mirrors are not in it) call for completely different next moves, and only
 * the reason string separates them.
 */
function describeUnmeasured(list: readonly UnmeasuredRung[]): string {
	if (list.length === 0) {
		return "No rung recorded a reason — the target list itself was empty.";
	}
	return `Unmeasured: ${list
		.map((u) => `${u.rendition}[${u.variant}]: ${u.reason}`)
		.join(" | ")}`;
}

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
function renditionRef(
	target: BandingTarget,
	variant: string | undefined,
	probed?: { height?: number; bitrate?: number },
): Record<string, unknown> {
	return {
		renditionKey: target.renditionKey,
		codec: target.codec,
		// Per-title height/bitrate are null in the plan (the algorithm picks them
		// per rung), so fill them from the distorted mirror's ACTUAL ffprobe
		// values — that's what lets the quality ladder place per-title rungs.
		// Standard renditions keep their plan values (probed is only read here).
		height: target.height ?? probed?.height ?? null,
		bitrate: target.bitrate ?? probed?.bitrate ?? null,
		...(target.streamName ? { streamName: target.streamName } : {}),
		// Per-title: the resolved {height}_{bitrate}_{uuid} segment of the mirror
		// key — distinguishes the multiple rungs a per-title rendition produces.
		...(variant ? { perTitleVariant: variant } : {}),
	};
}

/**
 * ffprobe the distorted mirror for its real encoded height + bitrate (per-title
 * rungs carry no plan metadata). Best-effort: a probe failure returns {} so the
 * ladder simply omits the point — it must never fail the VMAF run.
 */
async function probeDistortedMetrics(
	deps: Pick<VmafProcessorDeps, "ffprobePath">,
	path: string,
	signal: AbortSignal,
	runner: ProcessRunner,
	probeOutput?: string,
): Promise<{ height?: number; bitrate?: number }> {
	const toInt = (v: string | undefined): number | undefined => {
		if (v === undefined) {
			return undefined;
		}
		const n = Number.parseInt(v, 10);
		return Number.isFinite(n) && n > 0 ? n : undefined;
	};
	try {
		const probe =
			probeOutput !== undefined
				? { code: 0, stdout: probeOutput }
				: await runner.run(
						deps.ffprobePath,
						[
							"-v",
							"error",
							"-print_format",
							"json",
							"-show_streams",
							"-show_format",
							path,
						],
						{ signal },
					);
		if (probe.code !== 0) {
			return {};
		}
		const j = JSON.parse(probe.stdout) as {
			streams?: { codec_type?: string; height?: number; bit_rate?: string }[];
			format?: { bit_rate?: string; size?: string; duration?: string };
		};
		const video = (j.streams ?? []).find((s) => s.codec_type === "video");
		// Mirror is a video-only progressive MP4, so format bit_rate ≈ video
		// bitrate; fall back to the stream's, then to size×8 / duration.
		const dur = Number.parseFloat(j.format?.duration ?? "");
		const size = toInt(j.format?.size);
		const computed =
			size !== undefined && Number.isFinite(dur) && dur > 0
				? Math.round((size * 8) / dur)
				: undefined;
		return {
			height: video?.height,
			bitrate: toInt(j.format?.bit_rate) ?? toInt(video?.bit_rate) ?? computed,
		};
	} catch {
		return {};
	}
}

// QC reopens the vault after encoding. Bind the credentials we will actually
// use for both listing and downloading to the account used for submission.
async function resolveQcStorage(
	deps: VmafProcessorDeps,
	io: EncodingPlan["inputs"][number] | EncodingPlan["outputs"][number],
	source: { credentialId: string; bucket: string },
) {
	const credential = await deps.resolveCredential(source.credentialId);
	if (
		io.kind === "AZURE" &&
		!matchesExpectedAzureAccount(io.expectedAccountName, credential)
	) {
		throw new Error("Azure storage account changed after submission");
	}
	return { credential, bucket: source.bucket };
}

/**
 * Resolves an input/output key to a download-ready (credential, bucket).
 *
 * The rule itself lives in CORE (`vmafSourceFor`), not here. It used to be an
 * inline `kind === "S3" || kind === "AZURE"` allowlist, and the plan schema
 * grew past it without anything going red: `GENERIC_S3`
 * plus `GCS` and `GCS_SERVICE_ACCOUNT`, found by deriving the
 * population from the schema union instead of from the reported instance. All
 * three are browsable by `packages/storage` and were refused here anyway —
 * AFTER Bitmovin had run and billed the encode.
 *
 * Sharing the rule with the plan validator is the fix that matters. The rail
 * refuses an unscoreable QC plan before any operation runs; this stays as the
 * backstop for a plan that predates the rail. Two copies of the rule is how
 * the gap opened, so there is now one.
 */
async function resolveInputSource(
	deps: VmafProcessorDeps,
	plan: EncodingPlan,
	inputKey: string,
) {
	const input = plan.inputs.find((i) => i.key === inputKey);
	if (!input) {
		throw new Error(`plan input "${inputKey}" not found`);
	}
	const source = vmafSourceFor(input);
	if (!source.streamable) {
		throw new Error(
			`VMAF reference download cannot use input "${inputKey}": ${source.reason}`,
		);
	}
	return {
		...(await resolveQcStorage(deps, input, source)),
		credentialId: source.credentialId,
	};
}

async function resolveOutputSource(
	deps: VmafProcessorDeps,
	plan: EncodingPlan,
	outputKey: string,
): Promise<{ credential: ResolvedCredential; bucket: string }> {
	const output = plan.outputs.find((o) => o.key === outputKey);
	if (!output) {
		throw new Error(`plan output "${outputKey}" not found`);
	}
	// Queued jobs and retries can predate account pins. A container shared
	// across credentials does not identify the original account on its own.
	if (
		output.kind === "AZURE" &&
		!output.expectedAccountName &&
		sharedAzureContainers(plan).has(output.container)
	)
		throw new Error(
			"Cannot verify the original account for a shared Azure container",
		);
	const source = vmafSourceFor(output);
	if (!source.streamable) {
		throw new Error(
			`VMAF distorted download cannot use output "${outputKey}": ${source.reason}`,
		);
	}
	return resolveQcStorage(deps, output, source);
}

export function createVmafProcessor(deps: VmafProcessorDeps) {
	const download = deps.download ?? defaultVmafDownload;
	const listKeys = deps.listKeys ?? defaultKeyLister;
	const concurrency = Math.max(1, deps.concurrency ?? 1);

	/**
	 * Wake the parked encoding job . SWALLOWS failures by
	 * design: the verdict transaction has already committed, and flipping this
	 * green run to ERROR over a Redis hiccup would misreport a real
	 * measurement. A stalled redelivery repairs the wake below; periodic
	 * reconciliation also retries terminal automatic reports whose encoding
	 * remains parked, including deliveries that already acknowledged success.
	 */
	async function enqueueContinuation(
		{ encodingJobId, parked, ...owner }: GateOwner,
		vmafJobId: string,
		repairOnly = false,
	): Promise<void> {
		// Once a continuation has claimed RUNNING, an interrupted
		// manifest write needs operator review rather than a new queue job.
		if (!parked) return;
		const jobId = qcContinuationJobId(encodingJobId, vmafJobId, owner);
		if (!deps.orchestratorQueue) {
			console.error(
				`[vmaf] gate verdict for encoding ${encodingJobId} has no orchestrator queue wired — the job stays parked until a manual resume`,
			);
			return;
		}
		try {
			if (
				repairOnly &&
				(await deps.orchestratorQueue.getJob(jobId).catch(() => undefined)) !=
					null
			)
				return;
			await deps.orchestratorQueue.add(
				"orchestrate",
				deliveryPayload(
					encodingJobId,
					owner.watch ? owner.queueGeneration : undefined,
				),
				{
					jobId,
					removeOnComplete: 1000,
					removeOnFail: 1000,
				},
			);
		} catch (err) {
			console.error(
				`[vmaf] continuation enqueue for encoding ${encodingJobId} failed (verdict already stored):`,
				err instanceof Error ? err.message : err,
			);
		}
	}

	async function markTerminal(
		control: { signal: AbortSignal; execution?: VmafExecution },
		vmafJobId: string,
		status: "FINISHED" | "ERROR",
		resultCount: number,
		error?: string,
		// On FINISHED, pin doneUnits to the total so the bar reads 100% even if a
		// best-effort increment was dropped. This is the authoritative status
		// write (not best-effort), so it carries the reconciliation. ERROR keeps
		// the partial count — it reflects what actually scored.
		finalUnits?: number,
		// Only the encoding's AUTO measurement may judge its configured gate.
		gateCtx?: GateContext,
	): Promise<VmafResult> {
		// Both terminal writes below spell `status,` first IN PLACE — the
		// emit-sites pin counts writes by that shape, and hoisting the object
		// into a variable is exactly the blindness its comment names.
		if (gateCtx && status === "FINISHED") {
			// Verdict over what this run actually persisted. Zero rows on a gate
			// plan is a verdict too: every rule fails on unmeasured targets —
			// the gate refuses loudly rather than passing an unmeasured encode.
			const rows = await deps.prisma.vmafResult.findMany({
				where: { vmafJobId },
				select: { renditionRef: true, pooled: true },
			});
			const measurements: RenditionPooled[] = rows.map(
				(result: { renditionRef: unknown; pooled: unknown }) => {
					const ref = result.renditionRef as {
						renditionKey?: string;
						perTitleVariant?: string;
					};
					const pooled = result.pooled as Record<string, unknown>;
					const banding = bandingPooledSchema.safeParse(pooled?.banding);
					return {
						rendition: ref.renditionKey ?? "unknown",
						...(ref.perTitleVariant !== undefined
							? { variant: ref.perTitleVariant }
							: {}),
						...(typeof pooled?.mean === "number"
							? { pooled: result.pooled as RenditionPooled["pooled"] }
							: {}),
						...(banding.success ? { banding: banding.data } : {}),
					};
				},
			);
			const verdict = evaluateQcGate(
				gateCtx.gate,
				measurements,
				gateCtx.expected,
				gateCtx.unmeasured ?? [],
			);
			// Status + verdict + denormalized copy land ATOMICALLY: the
			// orchestrator boundary treats FINISHED-without-verdict as
			// fail-closed, so a torn write must be impossible, and the jobs
			// list's qcVerdict must never disagree with the row it mirrors.
			// This is qcVerdict's ONE writer (schema contract); the job row's
			// status stays the orchestrator's.
			// The result read above may have outlived cancellation or the deadline.
			// Check before opening the transaction; an already committed write wins.
			if (control.execution)
				assertExecutionActive(control.signal, control.execution);
			else control.signal.throwIfAborted();
			await deps.prisma.$transaction([
				deps.prisma.vmafJob.update({
					where: {
						id: vmafJobId,
						status: "RUNNING",
					},
					data: {
						status,
						error: error === undefined ? null : redactSecrets(error),
						// status is FINISHED on this whole path.
						...(finalUnits !== undefined ? { doneUnits: finalUnits } : {}),
						gateVerdict: verdict as unknown as Prisma.InputJsonValue,
					},
				}),
				// updateMany, not update (review-201 I3): AWAITING_QC is not an
				// active status, so the parked encoding row is DELETABLE, and
				// VmafJob.encodingJob is SetNull — update would throw P2025 on
				// the missing row and roll the measurement's own FINISHED +
				// verdict back with it. updateMany no-ops on zero rows and the
				// no-torn-write guarantee holds for the rows that exist.
				deps.prisma.encodingJob.updateMany({
					where: { id: gateCtx.encodingJobId },
					data: { qcVerdict: verdict as unknown as Prisma.InputJsonValue },
				}),
			]);
			if (gateCtx.gate.onFail === "MARK_ONLY") {
				// MARK_ONLY has no continuation (nothing is parked) — the runner
				// is the transition, so it also carries the FAIL notification.
				if (!verdict.pass) {
					const failed = verdict.ruleResults.filter((r) => !r.pass).length;
					await deps.emitEvent?.({
						kind: "JOB_QC_FAILED",
						jobId: gateCtx.encodingJobId,
						name: gateCtx.jobName,
						labels: gateCtx.jobLabels,
						reason: `QC gate failed: ${failed} of ${verdict.ruleResults.length} rule(s) below threshold`,
						path: `/vod/jobs/${gateCtx.encodingJobId}`,
					});
				}
			} else {
				// BLOCK_MANIFESTS: wake the parked job. PASS and FAIL both ride
				// the continuation — the orchestrator (single writer of status)
				// decides FINISHED vs QC_FAILED there, and emits on FAIL.
				await enqueueContinuation(gateCtx, vmafJobId);
			}
		} else {
			if (status === "FINISHED") {
				if (control.execution)
					assertExecutionActive(control.signal, control.execution);
				else control.signal.throwIfAborted();
			}
			await deps.prisma.vmafJob.update({
				where: {
					id: vmafJobId,
					status: "RUNNING",
				},
				data: {
					status,
					error: error === undefined ? null : redactSecrets(error),
					...(status === "FINISHED" && finalUnits !== undefined
						? { doneUnits: finalUnits }
						: {}),
				},
			});
			if (gateCtx && gateCtx.gate.onFail === "BLOCK_MANIFESTS") {
				// Measurement ERROR on a blocking gate: the job is parked and
				// must still be woken — the boundary maps a non-FINISHED
				// measurement to QC_FAILED with a "measurement failed" reason
				// (design §6: measurement failed ≠ quality failed).
				await enqueueContinuation(gateCtx, vmafJobId);
			}
		}
		// : the vmaf terminal choke point (both processors share the
		// shape). Best-effort emitter — cannot fail the run.
		await deps.emitEvent?.(
			status === "FINISHED"
				? {
						kind: "VMAF_FINISHED",
						vmafJobId,
						path: `/qc/${vmafJobId}`,
					}
				: {
						kind: "VMAF_ERROR",
						vmafJobId,
						error: redactSecrets(error ?? "vmaf failed"),
						path: `/qc/${vmafJobId}`,
					},
		);
		return {
			acknowledged: true,
			vmafJobId,
			status,
			results: resultCount,
		};
	}

	/**
	 * Best-effort progress write: a failed update must NEVER fail the run (the
	 * scoring + VmafResult rows are the source of truth). Logs + continues.
	 */
	async function writeProgress(
		vmafJobId: string,
		data: Prisma.VmafJobUpdateInput,
	): Promise<void> {
		try {
			await deps.prisma.vmafJob.update({ where: { id: vmafJobId }, data });
		} catch (err) {
			console.warn(
				`[vmaf] progress update for job ${vmafJobId} failed (ignored):`,
				err instanceof Error ? err.message : err,
			);
		}
	}

	function scoreFiles(
		jobDir: string,
		target: BandingTarget,
		variant: string | undefined,
	) {
		// The display identity may contain slashes. Replacing them with underscores
		// aliases distinct paths and allows concurrent scorers to share scratch files.
		const fileSlot =
			variant === undefined
				? "std"
				: createHash("sha256")
						.update(JSON.stringify([target.renditionKey, variant]))
						.digest("hex");
		const ext = target.distorted.path.endsWith(".webm") ? "webm" : "mp4";
		return {
			slot: variant ?? "std",
			distortedPath: join(
				jobDir,
				`dist-${target.renditionKey}-${fileSlot}.${ext}`,
			),
			logPath: join(jobDir, `vmaf-${target.renditionKey}-${fileSlot}.json`),
		};
	}
	async function cleanScoreFiles(
		jobDir: string,
		target: BandingTarget,
		variant: string | undefined,
	) {
		const { distortedPath, logPath } = scoreFiles(jobDir, target, variant);
		await Promise.all(
			[distortedPath, logPath].map((path) =>
				rm(path, { force: true }).catch(() => {}),
			),
		);
	}

	/** Scores ONE rendition; throws on ffmpeg failure (caller fails the job). */
	async function scoreBandingTarget(
		deps: VmafProcessorDeps,
		vmafJobId: string,
		target: BandingTarget,
		jobDir: string,
		out: { credential: ResolvedCredential; bucket: string },
		distortedKey: string,
		variant: string | undefined,
		providerResult: PerTitleProviderResult | undefined,
		signal: AbortSignal,
		pairCount: number,
		banding: BandingRun,
		resourceSession?: LocalVmafResourceSession,
	): Promise<void> {
		const runner = deps.localRunner ?? deps.runner;
		const { slot, distortedPath, logPath } = scoreFiles(
			jobDir,
			target,
			variant,
		);
		const distorted = await download({
			signal,
			credential: out.credential,
			bucket: out.bucket,
			key: distortedKey,
			destPath: distortedPath,
			label: `banding target ${target.renditionKey}`,
		});
		const probe = await runner.run(
			deps.ffprobePath,
			[
				"-v",
				"error",
				"-show_streams",
				"-show_format",
				"-of",
				"json",
				distortedPath,
			],
			{ signal, abortKillAfterMs: 250 },
		);
		signal.throwIfAborted();
		if (probe.code !== 0) throw new Error("BANDING_INPUT_PROBE_FAILED");
		const video = bandingInputFromProbe(probe.stdout);
		const probed =
			target.height === null || target.bitrate === null
				? await probeDistortedMetrics(
						deps,
						distortedPath,
						signal,
						runner,
						probe.stdout,
					)
				: undefined;
		const score = async (
			allocation?: LocalResourcePlan,
			runSignal = signal,
			assertOwned?: () => Promise<void>,
		) => {
			try {
				const measured = await measureBanding(
					{ ...deps, runner },
					{
						input: distortedPath,
						logPath,
						inputSha256: distorted.sha256,
						probe: probe.stdout,
						run: banding,
						rendition: target.renditionKey,
						signal: runSignal,
						allocation,
						assertOwned,
					},
				);
				const framesGzip = gzipSync(
					Buffer.from(
						JSON.stringify({
							kind: "QC_FRAMES",
							version: 1,
							banding: measured.frames,
						}),
					),
				);
				runSignal.throwIfAborted();
				await assertOwned?.();
				await deps.prisma.vmafResult.create({
					data: {
						vmafJobId,
						renditionRef: renditionRef(
							target,
							variant,
							probed,
						) as Prisma.InputJsonValue,
						pooled: {
							banding: measured.pooled,
							bandingAssessment: measured.assessment,
						} as unknown as Prisma.InputJsonValue,
						framesGzip,
						provenance: {
							distorted,
							bandingExecution: measured.execution,
							...(providerResult !== undefined ? { providerResult } : {}),
						} as unknown as Prisma.InputJsonValue,
					},
				});
			} finally {
				await cleanScoreFiles(jobDir, target, variant);
			}
		};
		if (resourceSession) {
			const resolver = deps.resolveBandingResources;
			const selected =
				banding.selection.backend === "cpu" ? undefined : banding.selection;
			if (selected && !resolver)
				throw new Error("BANDING_GPU_ADMISSION_REQUIRED");
			await resourceSession.run(
				`${target.renditionKey}/${slot}`,
				bandingResourcePair(video),
				pairCount,
				score,
				resolver
					? () =>
							resolver({
								video,
								pairCount,
								signal,
								selected,
							})
					: undefined,
			);
		} else {
			if (banding.selection.backend !== "cpu")
				throw new Error("BANDING_GPU_ADMISSION_REQUIRED");
			await score();
		}
	}

	async function scoreTarget(
		deps: VmafProcessorDeps,
		vmafJobId: string,
		model: string,
		// When true, enable libvmaf's psnr feature in the same pass and persist
		// per-frame + pooled PSNR alongside VMAF (P4-PR5).
		wantPsnr: boolean,
		target: QcTarget,
		referencePath: string,
		geometry: Geometry & {
			frameRate?: string;
			referenceGeometry?: VmafReferenceGeometry;
		},
		referenceProvenance: DownloadProvenance,
		jobDir: string,
		out: { credential: ResolvedCredential; bucket: string },
		distortedKey: string,
		variant: string | undefined,
		providerResult: PerTitleProviderResult | undefined,
		signal: AbortSignal,
		execution: VmafExecution,
		pairCount: number,
		executionProfile?: VmafCloudProfile,
		measurementMethod?: "FRAME_INDEX_BT709_10BIT",
		referenceSource?: {
			credential: ResolvedCredential;
			watch?: WatchReference;
		},
		resourceSession?: LocalVmafResourceSession,
		referenceResource?: ResourceVideo,
		referenceProbe?: string,
		selection?: LocalSelection,
		banding?: BandingRun,
		referencePreparation?: VmafReferencePreparationEvidence,
		// What the scorer said of this pair when it had the two files open, on
		// the pass before this one.
		scorerRefusal?: NativePairRefusal,
		hdrRequest?: { target: HlsQcTarget; referenceColor?: HdrReferenceColor },
		verifiedReuse?: NativeScoreReuseContext,
		scoringVersion?: number,
	): Promise<void> {
		const runner =
			execution.backend === "LOCAL"
				? (deps.localRunner ?? deps.runner)
				: deps.runner;
		if (
			!hdrRequest &&
			referenceProbe &&
			JSON.parse(referenceProbe).streams?.some(
				(stream: { codec_type?: string; color_transfer?: string }) =>
					stream.codec_type === "video" &&
					["smpte2084", "arib-std-b67", "smpte428"].includes(
						stream.color_transfer ?? "",
					),
			)
		)
			throw new Error(
				"HDR_MODEL_REQUIRED: use an HDR model with the explicit existing-output HLS protocol",
			);
		const {
			slot,
			logPath,
			distortedPath: originalDistortedPath,
		} = scoreFiles(jobDir, target, variant);
		let distortedPath = originalDistortedPath;
		let hlsSource: HlsQcEvidence | undefined;
		const acquired = hdrRequest
			? await acquireHlsQcOutput({
					target: hdrRequest.target,
					vmafJobId,
					bucket: out.bucket,
					jobDir,
					credential: out.credential,
					signal,
				})
			: undefined;
		if (acquired) {
			distortedPath = acquired.path;
			hlsSource = acquired.hlsSource;
		}
		const distortedProvenance =
			acquired?.provenance ??
			(await download({
				signal,
				credential: out.credential,
				bucket: out.bucket,
				key: distortedKey,
				destPath: distortedPath,
				label: `distorted qc mirror for rendition ${target.renditionKey}${variant ? ` rung ${variant}` : ""} (output "${target.distorted.outputKey}")`,
			}));
		const resourceProbe =
			hdrRequest ||
			banding ||
			resourceSession ||
			(execution.backend === "LOCAL" &&
				((deps.decodePolicy?.backend !== undefined &&
					deps.decodePolicy.backend !== "cpu") ||
					deps.scoringBackend === "cuda" ||
					deps.scoringBackend === "vulkan"))
				? await runner.run(
						deps.ffprobePath,
						[
							"-v",
							"error",
							"-show_streams",
							"-show_format",
							"-of",
							"json",
							distortedPath,
						],
						{ signal },
					)
				: undefined;
		if (resourceProbe && resourceProbe.code !== 0)
			throw new Error("Cannot probe quality measurement input");
		const hdrBandingMethod =
			hdrRequest && resourceProbe
				? hdrInputFromProbe(resourceProbe.stdout, "distorted").transfer ===
					"arib-std-b67"
					? "HLG_TO_PQ_1000_NITS"
					: "PQ"
				: undefined;
		const bandingVideo =
			banding && resourceProbe
				? bandingInputFromProbe(resourceProbe.stdout, hdrBandingMethod)
				: undefined;
		// Per-title rungs carry no plan height/bitrate — probe the downloaded
		// mirror so the quality ladder can place them. Standard renditions keep
		// their plan values, so skip the extra probe there.
		const probed =
			target.height === null || target.bitrate === null
				? await probeDistortedMetrics(
						deps,
						distortedPath,
						signal,
						runner,
						resourceProbe?.stdout,
					)
				: undefined;
		// Prefer a bundled model FILE when the image ships one (VMAF v1 models are
		// only reachable this way; the v0.6.1 family resolves either way). Falls
		// back to the built-in `model=version=` when no file is bundled.
		const modelPath = deps.resolveModelPath?.(model);
		// GPU scoring gives the score of libvmaf through FFmpeg or none. Ask
		// whether the scorer takes this pair before resources are planned for
		// it; `runNativeVmafScore` asks again for the two files that it scores.
		let refused = scorerRefusal;
		if (
			!refused &&
			execution.backend === "LOCAL" &&
			(deps.scoringBackend === "cuda" || deps.scoringBackend === "vulkan") &&
			referenceProbe !== undefined &&
			resourceProbe
		) {
			try {
				nativePair(referenceProbe, resourceProbe.stdout);
			} catch (error) {
				if (!(error instanceof NativePairRefusal)) throw error;
				refused = error;
			}
		}
		// "Local (GPU if available)" asks for the score of a pair, whichever
		// processor gives it, so a pair that the scorer does not take is scored
		// by the ordinary method in its place: the same command, and the same
		// score, as on a worker without a GPU. The job keeps its selection, and
		// the result names the processor and the kind of the reason. A prepared
		// reference is a request for the scorer itself, and a worker whose
		// environment names the scorer has no choice recorded, so both end
		// with the refusal.
		const scoresInPlace =
			selection?.requested === "AUTO" &&
			selection.backend !== "cpu" &&
			!referencePreparation;
		const cpuInPlace = refused && scoresInPlace ? refused.reason : undefined;
		const scoringBackend = cpuInPlace ? "cpu" : deps.scoringBackend;
		const nativeScoring =
			execution.backend === "LOCAL" &&
			(scoringBackend === "cuda" || scoringBackend === "vulkan");
		let distortedOriginal:
			| { width: number; height: number; bitdepth: number }
			| undefined;
		if (measurementMethod || nativeScoring) {
			const probe =
				resourceProbe ??
				(await runner.run(
					deps.ffprobePath,
					["-v", "error", "-show_streams", "-of", "json", distortedPath],
					{ signal },
				));
			if (probe.code !== 0)
				throw new Error("Cannot probe existing MP4 geometry");
			const video = JSON.parse(probe.stdout).streams?.find(
				(stream: { codec_type?: string }) => stream.codec_type === "video",
			);
			const depth =
				Number(video?.bits_per_raw_sample) ||
				Number(String(video?.pix_fmt).match(/p(10|12)le$/)?.[1]) ||
				8;
			distortedOriginal = {
				width: video?.width,
				height: video?.height,
				bitdepth: depth,
			};
			if (nativeScoring) {
				const original = resourceVideoFromProbe(probe.stdout);
				if (!original.bitDepth || ![8, 10, 12, 16].includes(original.bitDepth))
					throw new Error(
						"Cannot determine original encoded bit depth for GPU VMAF",
					);
				distortedOriginal = {
					width: original.width,
					height: original.height,
					bitdepth: original.bitDepth,
				};
				if (refused) throw refused;
			}
		}
		// libvmaf does not score pictures that are too small for a VMAF v1
		// model, and what FFmpeg reports then is "Invalid argument", no score at
		// all, or a crash; a cloud run reports nothing of it. Say the limit
		// before the run, and before a cloud resource exists for this pair. The
		// GPU scorer holds the same limits in its own code and refuses in words
		// that name none, so the same sentence comes before its run.
		const comparedPictures = {
			model,
			width: geometry.width,
			height: geometry.height,
		};
		// The ordinary method compares in the reference's pixel format when
		// libvmaf takes that format, because `scaleToReference` below always
		// puts a scale filter on the encode. FFmpeg converts a reference in
		// any other format, a full-range one for example, to the format that
		// this filter gives the encode, so the encode decides the layout then.
		// Its probe is worth a run only for pictures that some layout
		// refuses, and 4:2:0 has the highest limits.
		const ordinaryLayout = async () => {
			const referenceFormat = pixelFormatFromProbe(referenceProbe);
			const layout = vmafChromaLayout(referenceFormat);
			if (
				layout ||
				referenceFormat === undefined ||
				!vmafSizeLimitMessage({ ...comparedPictures, chroma: "4:2:0" })
			)
				return layout;
			const probe =
				resourceProbe ??
				(await runner.run(
					deps.ffprobePath,
					["-v", "error", "-show_streams", "-of", "json", distortedPath],
					{ signal },
				));
			// Without the encode's format the layout stays unknown, and
			// libvmaf decides.
			return probe.code === 0
				? vmafConvertedChromaLayout(pixelFormatFromProbe(probe.stdout))
				: undefined;
		};
		const sizeLimit = vmafSizeLimitMessage({
			...comparedPictures,
			...(measurementMethod
				? // The frame-index method converts both pictures to 10-bit 4:2:0
					// and declares the encode's size.
					{ chroma: "4:2:0", declaredEncode: distortedOriginal }
				: nativeScoring
					? // The GPU scorer compares 4:2:0 pictures, whatever the two
						// files hold, and declares no encode.
						{ chroma: "4:2:0" }
					: { chroma: await ordinaryLayout() }),
		});
		if (sizeLimit) throw new Error(sizeLimit);
		const optionsFor = (
			allocation?: LocalResourcePlan,
		): VmafCommandOptions => ({
			...(execution.backend === "LOCAL" &&
			(scoringBackend === "cuda" || scoringBackend === "vulkan")
				? {
						scoring: {
							backend: scoringBackend,
							device:
								allocation?.nativeDevice ?? deps.decodePolicy?.device ?? 0,
						},
					}
				: {}),
			referencePath,
			distortedPath,
			model,
			...(measurementMethod
				? {
						measurementMethod,
						referenceFrameRate: geometry.frameRate,
						distortedOriginal,
						...(geometry.referenceGeometry
							? { referenceGeometry: geometry.referenceGeometry }
							: {}),
					}
				: {}),
			...(distortedOriginal ? { distortedOriginal } : {}),
			...(modelPath ? { modelPath } : {}),
			logPath,
			// Conform the distorted side to the reference (libvmaf needs an
			// exact W×H + fps match). The mirror is already at the rendition
			// resolution; scaling up to the source is the standard VMAF setup.
			scaleToReference: { width: geometry.width, height: geometry.height },
			...(!measurementMethod &&
			!(
				execution.backend === "LOCAL" &&
				scoringBackend &&
				scoringBackend !== "cpu"
			) &&
			geometry.fps !== undefined
				? { fpsConform: geometry.fps }
				: {}),
			...(allocation
				? {
						threads: allocation.threads,
						...(!measurementMethod
							? {
									decoderThreads: allocation.decoderThreads,
									...(scoringBackend &&
									scoringBackend !== "cpu" &&
									execution.backend === "LOCAL"
										? {}
										: {
												filterComplexThreads: allocation.filterComplexThreads,
											}),
								}
							: {}),
					}
				: deps.threads !== undefined
					? { threads: deps.threads }
					: {}),
			// Cloud receipts require every frame, regardless of local performance tuning.
			...(execution.backend === "CLOUD" || hdrRequest
				? { subsample: 1 }
				: deps.subsample !== undefined
					? { subsample: deps.subsample }
					: {}),
			// PSNR rides the same libvmaf invocation (no extra pass / no
			// Bitmovin QC API); off ⇒ the argv is byte-identical to VMAF-only.
			...(wantPsnr ? { psnr: true } : {}),
		});
		const score = async (
			allocation?: LocalResourcePlan,
			runSignal: AbortSignal = signal,
			assertOwned?: () => Promise<void>,
		) => {
			try {
				if (
					selection &&
					selection.backend !== "cpu" &&
					!cpuInPlace &&
					(!allocation?.gpu ||
						allocation.nativeDevice !== selection.device ||
						!assertOwned)
				)
					throw new Error("VMAF_LOCAL_GPU_ADMISSION_REQUIRED");
				const scoringOptions = optionsFor(allocation);
				if (execution.backend === "LOCAL")
					await referenceSource?.watch?.revalidate();
				let run: { code: number | null; stderr: string };
				let localExecution: LocalVmafExecution | undefined;
				let localLog: unknown;
				let verifiedNativeScore: VerifiedNativeScore | undefined;
				let hdrMeasurement: HdrMeasurement | undefined;
				if (hdrRequest) {
					if (
						!modelPath ||
						!referenceProbe ||
						!resourceProbe ||
						execution.backend !== "LOCAL"
					)
						throw new Error("HDR_MEASUREMENT_CONTRACT_INVALID");
					const result = await runHdrVmafScore(
						{ ...deps, runner },
						{
							referencePath,
							distortedPath,
							model,
							modelPath,
							logPath,
							referenceProbe,
							distortedProbe: resourceProbe.stdout,
							referenceColor: hdrRequest.referenceColor,
							threads: allocation?.threads ?? deps.threads ?? 1,
							decoderThreads: allocation?.decoderThreads ?? 1,
							signal: runSignal,
						},
					);
					run = result.run;
					localLog = result.log;
					hdrMeasurement = result.hdrMeasurement;
					localExecution = {
						...result.execution,
						selection: { requested: "CPU" },
					};
				} else if (execution.backend === "CLOUD") {
					if (!deps.cloudScore)
						throw new Error("Cloud VMAF is not configured on this worker");
					const ttl = Math.min(
						604800,
						(executionProfile?.provider === "GCP_BATCH" && executionProfile.spot
							? (executionProfile.spotPolicy?.deadlineSeconds ?? 0)
							: 0) +
							(executionProfile?.timeoutSeconds ?? 86400) +
							(executionProfile?.queueTimeoutSeconds ?? 7200) +
							900,
					);
					const [referenceRemote, distortedRemote] =
						executionProfile?.provider === "GCP_BATCH"
							? await Promise.all([
									// Always stage the verified local bytes for Watch. A
									// signed read of the mutable key could fetch a replacement.
									referenceSource && !referenceSource.watch
										? signGcsVmafInput(
												referenceSource.credential,
												referenceProvenance,
												ttl,
											)
										: undefined,
									signGcsVmafInput(out.credential, distortedProvenance, ttl),
								])
							: [];
					await referenceSource?.watch?.revalidate();
					await deps.cloudScore({
						...(referenceRemote || distortedRemote
							? {
									remoteInputs: {
										reference: referenceRemote,
										distorted: distortedRemote,
									},
								}
							: {}),
						vmafJobId,
						pairCount,
						targetKey: `${target.renditionKey}/${slot}`,
						profileId: execution.profileId,
						profile: executionProfile,
						budgetUsd: execution.budgetUsd,
						options: scoringOptions,
						signal: runSignal,
					});
					run = { code: 0, stderr: "" };
				} else {
					const result = await runLocalVmafScore(
						{ ...deps, runner },
						scoringOptions,
						{
							signal: runSignal,
							nativeInflightFrames: scoringOptions.scoring
								? allocation?.nativeInflightFrames
								: undefined,
							referenceProbe,
							...(referencePreparation
								? {
										expectedReferenceSha256:
											referencePreparation.preparedSha256,
									}
								: {}),
							distortedProbe: resourceProbe?.stdout,
							...(scoringOptions.scoring && verifiedReuse
								? { verifiedReuse }
								: {}),
						},
					);
					run = result.run;
					if (
						selection &&
						(result.execution.scoring.backend !==
							(cpuInPlace ? "cpu" : selection.backend) ||
							result.execution.scoring.model !== selection.model)
					)
						throw new Error("VMAF_LOCAL_SELECTION_RESULT_MISMATCH");
					if (selection && selection.backend !== "cpu" && !cpuInPlace) {
						const actual = result.execution.scoring;
						if (
							actual.implementation !== "bitovp-owned" ||
							actual.sourceSha256 !== selection.identity.sourceSha256 ||
							actual.device.index !== selection.device ||
							actual.device.uuid !== selection.identity.deviceUuid
						)
							throw new Error("VMAF_LOCAL_SELECTION_RESULT_MISMATCH");
					}
					localExecution = {
						...result.execution,
						...(selection
							? {
									selection: {
										requested: selection.requested,
										...(cpuInPlace
											? { reason: cpuInPlace }
											: "reason" in selection
												? { reason: selection.reason }
												: {}),
									},
								}
							: {}),
					};
					localLog = result.log;
					verifiedNativeScore = result.verifiedNativeScore;
				}
				runSignal.throwIfAborted();
				await assertOwned?.();
				if (run.code !== 0) {
					// libvmaf rejects an unresolvable model with a cryptic tail
					// ("Invalid argument") — surface the real cause + the fix instead.
					if (isUnresolvableModel(run.stderr)) {
						throw new Error(unresolvableModelMessage(model, modelPath));
					}
					// A size that the check before the run could not judge, because
					// the chroma layout of the comparison was not known. Only an
					// FFmpeg run ends here: the GPU scorer's layout is always
					// known, and its failure is thrown where it runs.
					const sizeLimit = vmafSizeLimitFailureMessage(
						run.stderr,
						comparedPictures,
					);
					if (sizeLimit) throw new Error(sizeLimit);
					throw new Error(
						`libvmaf failed for rendition ${target.renditionKey} (code ${run.code}): ${stderrTail(run.stderr)}`,
					);
				}
				const parsed = parseVmafJson(
					localLog ?? JSON.parse(await readFile(logPath, "utf8")),
				);
				if (parsed.frames.length === 0) {
					throw new Error(
						`libvmaf produced no frame scores for rendition ${target.renditionKey}`,
					);
				}
				if (
					referencePreparation &&
					parsed.frames.length !== referencePreparation.frameCount
				)
					throw new Error("VMAF_REFERENCE_PREPARATION_FRAME_COUNT_MISMATCH");
				const pooled = computePooled(parsed.frames);
				// PSNR (when requested + actually present): pool the per-frame psnr_y
				// into mean/min/max and attach it to the result's pooled block. Absent
				// frames (feature off, or a log without psnr_y) ⇒ undefined ⇒ no
				// `pooled.psnr` key, so VMAF-only results are byte-identical to before.
				if (wantPsnr) {
					const psnrValues = parsed.frames
						.map((f) => f.psnr)
						.filter((v): v is number => typeof v === "number");
					const psnrPooled = computePsnrPooled(psnrValues);
					if (psnrPooled) {
						pooled.psnr = psnrPooled;
					}
				}
				const measuredBanding =
					banding && resourceProbe
						? await measureBanding(
								{ ...deps, runner },
								{
									input: distortedPath,
									logPath: `${logPath}.cambi.json`,
									inputSha256: distortedProvenance.sha256,
									probe: resourceProbe.stdout,
									run: banding,
									rendition: target.renditionKey,
									signal: runSignal,
									allocation,
									assertOwned,
									...(hdrBandingMethod ? { hdrMethod: hdrBandingMethod } : {}),
								},
							)
						: undefined;
				// Per-frame array gzipped into framesGzip (now [{frameNum,vmaf,psnr?}]);
				// frames column stays null.
				const framesGzip = gzipSync(
					Buffer.from(
						JSON.stringify(
							measuredBanding
								? {
										kind: "QC_FRAMES",
										version: 1,
										vmaf: parsed.frames,
										banding: measuredBanding.frames,
									}
								: parsed.frames,
						),
					),
				);
				const evidence = await vodRowEvidence(
					{
						geometry,
						model,
						scoringVersion,
						referenceProbe,
						distortedProbe: resourceProbe?.stdout,
						stride: scoringOptions.subsample ?? 1,
						frames: parsed.inferredFrameNumbers ? [] : parsed.frames,
					},
					runner,
					deps.ffprobePath,
					referencePath,
					distortedPath,
					runSignal,
				);
				runSignal.throwIfAborted();
				await assertOwned?.();
				await deps.prisma.vmafResult.create({
					data: {
						vmafJobId,
						renditionRef: renditionRef(
							target,
							variant,
							probed,
						) as Prisma.InputJsonValue,
						pooled: {
							...pooled,
							...(measuredBanding
								? {
										banding: measuredBanding.pooled,
										bandingAssessment: measuredBanding.assessment,
									}
								: {}),
						} as unknown as Prisma.InputJsonValue,
						framesGzip,
						//  slice 2: WHICH bytes this row compared — both
						// sides' version identity (demanded at read) and digest.
						provenance: {
							rowEvidence: evidence,
							reference: referenceProvenance,
							...(referencePreparation ? { referencePreparation } : {}),
							distorted: distortedProvenance,
							...(hlsSource ? { hlsSource } : {}),
							...(hdrMeasurement ? { hdrMeasurement } : {}),
							...(providerResult !== undefined ? { providerResult } : {}),
							...(localExecution ? { localExecution } : {}),
							...(verifiedNativeScore && localExecution
								? {
										[localExecution.reusedVerifiedResult
											? "reusedNativeScore"
											: "verifiedNativeScore"]: sealVerifiedNativeScore(
											verifiedNativeScore,
											localExecution,
											framesGzip,
										),
									}
								: {}),
							...(measuredBanding
								? { bandingExecution: measuredBanding.execution }
								: {}),
						} as unknown as Prisma.InputJsonValue,
					},
				});
			} finally {
				await rm(distortedPath, { force: true }).catch(() => {});
				await rm(logPath, { force: true }).catch(() => {});
			}
		};
		try {
			if (resourceSession && referenceResource && resourceProbe) {
				const pair: ResourcePair = {
					reference: referenceResource,
					distorted: resourceVideoFromProbe(resourceProbe.stdout),
					model,
					psnr: wantPsnr,
					...(scoringBackend === "cuda" || scoringBackend === "vulkan"
						? { scoringBackend }
						: {}),
					...(deps.decodePolicy && !hdrRequest && !nativeScoring
						? { decodeBackend: deps.decodePolicy.backend }
						: {}),
					measurementMethod,
					outputFps: geometry.fps,
				};
				const resolver = deps.resolveLocalResources;
				await resourceSession.run(
					`${target.renditionKey}/${slot}`,
					pair,
					pairCount,
					score,
					resolver || banding
						? async () => {
								const base = resolver
									? await resolver({
											pair,
											pairCount,
											options: optionsFor(),
											signal,
											referenceProbe,
											distortedProbe: resourceProbe.stdout,
											...(selection &&
											selection.backend !== "cpu" &&
											!cpuInPlace
												? {
														selectedNativeDevice: selection.device,
														selectedNativeIdentity: selection.identity,
													}
												: {}),
										})
									: resourceSession.plan(pair, pairCount);
								if (!banding || !bandingVideo) return base;
								const video = bandingVideo;
								const selected =
									banding.selection.backend === "cpu"
										? undefined
										: banding.selection;
								if (deps.resolveBandingResources) {
									const combined = await deps.resolveBandingResources({
										video,
										pairCount,
										signal,
										selected,
										basePlan: base,
									});
									// CAMBI's single decoder must not replace the admitted HDR
									// VMAF decoder allocation in this shared reservation.
									return hdrRequest
										? { ...combined, decoderThreads: base.decoderThreads }
										: combined;
								}
								if (selected) throw new Error("BANDING_GPU_ADMISSION_REQUIRED");
								const detector = resourceSession.plan(
									bandingResourcePair(video),
									pairCount,
								);
								return {
									...base,
									...detector,
									// CAMBI's single decoder must not replace the VMAF
									// allocation for either SDR or HDR scoring.
									decoderThreads: Math.max(
										base.decoderThreads ?? 1,
										detector.decoderThreads ?? 1,
									),
									estimatedBytes: base.estimatedBytes + detector.estimatedBytes,
									threads: Math.min(base.threads, detector.threads),
									...(base.gpu ? { nativeInflightFrames: 1 as const } : {}),
								};
							}
						: undefined,
				);
			} else await score();
		} catch (error) {
			// The scorer reads the frames' times, which ffprobe's description of
			// a Matroska, WebM or MPEG-TS file does not show, so it finds some
			// pairs only when it has the two files open, and stops. Such a pair
			// is scored once more from its start, as one that was refused before
			// the run. That pass fetches the encode again: this one removed it.
			if (!(error instanceof NativePairRefusal) || refused || !scoresInPlace)
				throw error;
			await scoreTarget(
				deps,
				vmafJobId,
				model,
				wantPsnr,
				target,
				referencePath,
				geometry,
				referenceProvenance,
				jobDir,
				out,
				distortedKey,
				variant,
				providerResult,
				signal,
				execution,
				pairCount,
				executionProfile,
				measurementMethod,
				referenceSource,
				resourceSession,
				referenceResource,
				referenceProbe,
				selection,
				banding,
				referencePreparation,
				error,
				undefined,
				undefined,
				scoringVersion,
			);
		}
	}

	async function run(
		vmafJobId: string,
		signal: AbortSignal,
	): Promise<VmafResult> {
		const row = await deps.prisma.vmafJob.findUnique({
			where: { id: vmafJobId },
			include: {
				encodingJob: {
					select: {
						...deliveryIdentity,
						bitmovinEncodingId: true,
						plan: true,
						status: true,
						// Per-title over-counting scope: createdAt bounds the time window
						// that excludes a prior run's mirrors under the same output base.
						createdAt: true,
						// The captured per-title ladder : the population the
						// runner scores, read from the capture step or the manual capture.
						stepLog: true,
						snapshots: true,
						// Gate emit identity .
						name: true,
						labels: true,
					},
				},
			},
		});
		if (!row) {
			console.warn(`[vmaf] job ${vmafJobId} not found — skipping`);
			return {
				acknowledged: true,
				vmafJobId,
				status: "MISSING",
				results: 0,
			};
		}

		// A lost claim can still require a gate wake. Read its saved settings
		// here, then require a valid historical plan before scoring.
		const gateCtx = ((): GateContext | undefined => {
			if (
				!row.encodingJob ||
				!row.encodingJobId ||
				row.triggerKey !== autoTriggerKey(row.encodingJobId)
			) {
				return undefined;
			}
			const parsed = historicalEncodingPlanSchema.safeParse(
				row.encodingJob.plan,
			);
			if (!parsed.success || !parsed.data.qc?.gate) {
				return undefined;
			}
			return {
				encodingJobId: row.encodingJobId,
				...continuationOwner(row.encodingJob),
				parked: row.encodingJob.status === "AWAITING_QC",
				// With no manifests to defer the encoding finishes before
				// scoring. Its BLOCK_MANIFESTS rule is MARK_ONLY (C29).
				gate:
					row.encodingJob.status === "FINISHED" &&
					(parsed.data.qc.only || parsed.data.manifests.length === 0)
						? { ...parsed.data.qc.gate, onFail: "MARK_ONLY" }
						: parsed.data.qc.gate,
				expected: gateExpectedRenditionKeys(parsed.data),
				jobName: row.encodingJob.name,
				jobLabels: row.encodingJob.labels,
			};
		})();

		/**
		 * Everything THIS RUN adds to `VmafJob.params`, accumulated in memory.
		 *
		 * Two writers touch the column during one run — the execution profile records
		 * the subsample stride, the reference probe records the source geometry — and
		 * both used to rebuild the object from the `params` read at job start. The
		 * second therefore reconstructed its own field from a stale `{}` and silently
		 * dropped the first, so every subsampled report looked full-precision: written
		 * then dropped, the same shape as the scoring-generation bug, and invisible
		 * because a test asserting the write's ARGUMENTS passes while the row is being
		 * clobbered two hundred lines later.
		 *
		 * Declared HERE, per run, not in the processor closure. As closure state it was
		 * shared by every job the single `createVmafProcessor` instance handled and
		 * merely re-seeded per run, which was safe only because `vmafRunner` takes
		 * BullMQ's default concurrency of 1 — an invariant living in another file, with
		 * three sibling queues already setting theirs explicitly. Interleaved, job B's
		 * seeding wiped A's stride and A's geometry write then persisted without it,
		 * permanently. Per-run scope removes the invariant instead of documenting it
		 * (review finding). Seeded from the row so a retry keeps what an earlier attempt
		 * recorded.
		 */
		let paramsAcc: Prisma.InputJsonObject =
			typeof row.params === "object" && row.params !== null
				? { ...(row.params as Prisma.InputJsonObject) }
				: {};
		const mergeParams = (
			patch: Prisma.InputJsonObject,
		): Prisma.InputJsonObject => {
			paramsAcc = { ...paramsAcc, ...patch };
			return paramsAcc;
		};
		// Atomic claim PENDING → RUNNING — the transition is the lock (a stale
		// duplicate matches zero rows and skips instead of re-running ffmpeg).
		const claim = await claimMeasurement(
			deps.prisma,
			row,
			paramsAcc,
			row.encodingJob ? watchGeneration(row.encodingJob) : undefined,
			row.encodingJob?.status,
		);
		if (claim === "superseded")
			return { acknowledged: true, vmafJobId, status: "ERROR", results: 0 };
		if (claim === "unchanged") {
			// Claim-failed self-heal : a process death between
			// markTerminal's verdict transaction and the continuation enqueue
			// leaves this vmaf job "active" in BullMQ — the stalled redelivery
			// lands HERE (status already terminal). If the blocking gate's
			// continuation never made it onto the queue, add it now; if it did
			// (completed jobs are retained 1000-deep), the getJob probe finds it
			// and this is a no-op.
			if (
				gateCtx &&
				gateCtx.gate.onFail === "BLOCK_MANIFESTS" &&
				(row.status === "FINISHED" || row.status === "ERROR") &&
				deps.orchestratorQueue
			) {
				await enqueueContinuation(gateCtx, row.id, true);
			}
			return {
				acknowledged: true,
				vmafJobId,
				status: row.status,
				results: 0,
			};
		}

		let resultCount = 0;
		let isCloud = false;
		const jobDir = join(deps.workDir, vmafJobId);
		try {
			const execution = vmafExecutionSchema.parse(
				paramsAcc.execution ?? { backend: "LOCAL" },
			);
			if (!localGpuAllowsMeasurement(execution, isLocalGpuEnabled()))
				throw new Error("LOCAL_GPU_DISABLED");
			assertExecutionActive(signal, execution);
			const hdr = isHdrVmafModel(row.model);
			if (hdr !== (row.scoringVersion === HDR_VMAF_SCORING_VERSION))
				throw new Error("HDR_SCORING_VERSION_MISMATCH");
			if (paramsAcc.source === "OUTPUT_HLS" || hdr) {
				if (
					!hdr ||
					execution.backend !== "LOCAL" ||
					execution.localMode !== "CPU" ||
					paramsAcc.source !== "OUTPUT_HLS" ||
					paramsAcc.kind === "BANDING" ||
					paramsAcc.psnr === true ||
					paramsAcc.measurementMethod !== undefined ||
					paramsAcc.referencePreparation !== undefined ||
					gateCtx ||
					!row.triggerKey?.startsWith(
						labManualTriggerPrefix(row.encodingJobId ?? ""),
					) ||
					row.encodingJob?.status !== "FINISHED"
				)
					throw new Error("HDR_MEASUREMENT_POLICY_INVALID");
				if (!deps.hdrFfmpegPath || !deps.hdrFfprobePath)
					throw new Error("HDR_RUNTIME_NOT_CONFIGURED");
				if (!deps.resolveModelPath?.(row.model))
					throw new Error("HDR_MODEL_NOT_CONFIGURED");
				if (!deps.localResources)
					throw new Error("HDR_RESOURCE_ADMISSION_REQUIRED");
				if (
					paramsAcc.hdrReferenceColor !== undefined &&
					paramsAcc.hdrReferenceColor !== "P3_D65_PQ_RGB_FULL"
				)
					throw new Error("HDR_REFERENCE_DECLARATION_INVALID");
			}
			isCloud = execution.backend === "CLOUD";
			const executionProfile =
				execution.backend === "CLOUD"
					? paramsAcc.executionProfile
						? vmafCloudProfileSchema.parse(paramsAcc.executionProfile)
						: await deps.resolveCloudProfile?.(execution.profileId)
					: undefined;
			if (executionProfile && execution.backend === "CLOUD") {
				if (executionProfile.id !== execution.profileId)
					throw new Error("VMAF compute profile mismatch");
				await deps.prisma.vmafJob.updateMany({
					where: { id: vmafJobId, status: "RUNNING" },
					data: { params: mergeParams({ executionProfile }) },
				});
			}
			if (!row.encodingJob) {
				throw new Error(
					"VMAF job has no encoding job (the encoding was deleted)",
				);
			}
			const plan = historicalEncodingPlanSchema.parse(row.encodingJob.plan);
			// Jobs and retries queued before mirror collision checks must also pass them.
			if (qcMirrorOutputCollisions(plan).length > 0)
				throw new Error("Ambiguous QC mirror output in stored plan");
			const bandingOnly = paramsAcc.kind === "BANDING";
			// A measurement owns its requested metrics. Parent-plan defaults must
			// not add CAMBI to a historical/manual VMAF-only job or its retry.
			const wantBanding = bandingOnly || paramsAcc.banding === true;
			if (
				bandingOnly &&
				(row.model !== "CAMBI" ||
					row.scoringVersion !== BANDING_JOB_SCORING_VERSION ||
					paramsAcc.psnr === true ||
					paramsAcc.localSelection !== undefined)
			)
				throw new Error("BANDING_JOB_CONTRACT_INVALID");
			if (wantBanding && execution.backend !== "LOCAL")
				throw new Error("BANDING_CLOUD_UNSUPPORTED");
			const nativeBanding =
				deps.nativePath && deps.localRunner
					? { runner: deps.localRunner, nativePath: deps.nativePath }
					: undefined;
			const bandingSelection = wantBanding
				? await resolveBandingSelection(
						{
							selectNative: deps.selectLocalNative,
							nativeFailure: deps.nativeSelectionFailure,
							...(nativeBanding
								? {
										available: (
											selected: NativeLocalSelection,
											activeSignal: AbortSignal,
										) =>
											bandingNativeAvailable(
												nativeBanding,
												selected,
												activeSignal,
											),
									}
								: {}),
						},
						{ execution, stored: paramsAcc.bandingSelection, signal },
					)
				: undefined;
			if (bandingSelection) {
				if (
					bandingSelection.backend !== "cpu" &&
					(!deps.nativePath ||
						!deps.localRunner ||
						!deps.localResources ||
						!deps.resolveBandingResources)
				)
					throw new Error("BANDING_GPU_RUNTIME_REQUIRED");
				const pinned = await deps.prisma.vmafJob.updateMany({
					where: { id: vmafJobId, status: "RUNNING" },
					data: { params: mergeParams({ bandingSelection }) },
				});
				if (pinned.count !== 1)
					throw new Error("BANDING_LOCAL_SELECTION_NOT_PERSISTED");
			}
			const banding: BandingRun | undefined = bandingSelection
				? { selection: bandingSelection, gate: plan.qc?.gate }
				: undefined;
			const useOutputMp4 = paramsAcc.source === "OUTPUT_MP4";
			const hlsTargets =
				paramsAcc.source === "OUTPUT_HLS"
					? enumerateExistingHlsQcTargets(plan)
					: [];
			if (hdr && hlsTargets.length !== 1)
				throw new Error("HDR_HLS_TARGET_UNAVAILABLE");
			const hdrTarget = hlsTargets[0];
			if (
				useOutputMp4 &&
				(gateCtx ||
					!row.triggerKey?.startsWith(
						labManualTriggerPrefix(row.encodingJobId ?? ""),
					) ||
					row.encodingJob.status !== "FINISHED")
			)
				throw new Error(
					"Existing MP4 measurements require a manual FINISHED encoding",
				);
			const measurementMethod =
				paramsAcc.measurementMethod === "FRAME_INDEX_BT709_10BIT"
					? paramsAcc.measurementMethod
					: undefined;
			if (measurementMethod && execution.backend !== "CLOUD")
				throw new Error("Frame-index measurement requires cloud validation");
			const referencePreparation = paramsAcc.referencePreparation;
			if (
				referencePreparation !== undefined &&
				(referencePreparation !== "LOSSLESS_DISPLAY_SCALE_REMUX" ||
					bandingOnly ||
					measurementMethod !== undefined ||
					gateCtx ||
					!row.triggerKey?.startsWith(
						labManualTriggerPrefix(row.encodingJobId ?? ""),
					) ||
					row.encodingJob.status !== "FINISHED" ||
					execution.backend !== "LOCAL" ||
					execution.localMode !== "AUTO")
			)
				throw new Error("VMAF_REFERENCE_PREPARATION_POLICY_INVALID");
			const selection =
				!bandingOnly &&
				((execution.backend === "LOCAL" && execution.localMode !== undefined) ||
					paramsAcc.localSelection !== undefined)
					? await resolveLocalSelection(
							{
								selectNative: deps.selectLocalNative,
								nativeFailure: deps.nativeSelectionFailure,
							},
							{
								execution,
								model: row.model,
								gate: Boolean(gateCtx),
								stored: paramsAcc.localSelection,
								signal,
							},
						)
					: undefined;
			if (referencePreparation && (!selection || selection.backend === "cpu"))
				throw new Error("VMAF_REFERENCE_PREPARATION_GPU_REQUIRED");
			// Effective settings belong to this run; shared resources stay shared.
			const jobDeps: VmafProcessorDeps = selection
				? {
						...deps,
						...(hdr
							? {
									ffmpegPath: deps.hdrFfmpegPath as string,
									ffprobePath: deps.hdrFfprobePath as string,
								}
							: {}),
						scoringBackend: selection.backend,
						decodePolicy: {
							backend: "cpu",
							device: selection.backend === "cpu" ? 0 : selection.device,
						},
					}
				: deps;
			const runner = isCloud
				? deps.runner
				: (jobDeps.localRunner ?? jobDeps.runner);
			const gpuGeneration = bandingOnly
				? undefined
				: localScoringGeneration({
						scoringVersion: row.scoringVersion,
						isCloud,
						scoringBackend: jobDeps.scoringBackend,
						decodeBackend: jobDeps.decodePolicy?.backend,
						storedScoring: paramsAcc.localScoring,
					});
			if (
				paramsAcc.localSelection !== undefined &&
				gpuGeneration &&
				row.scoringVersion !== gpuGeneration
			)
				throw new Error("VMAF_LOCAL_SELECTION_GENERATION_CHANGED");
			if (selection && paramsAcc.localSelection === undefined) {
				const existing = await deps.prisma.vmafResult.findMany({
					where: { vmafJobId },
					select: { id: true },
					take: 1,
				});
				if (existing.length)
					throw new Error(
						"This job has existing results without a pinned selection; create a new measurement",
					);
			}
			if (
				selection &&
				selection.backend !== "cpu" &&
				(!deps.nativePath ||
					!deps.localRunner ||
					!deps.localResources ||
					!deps.resolveLocalResources)
			)
				throw new Error("VMAF_LOCAL_GPU_RUNTIME_REQUIRED");
			if (!isCloud && gpuGeneration) {
				if (gateCtx)
					throw new Error(
						"Experimental GPU measurements cannot evaluate delivery gates; create a manual measurement",
					);
				const native =
					jobDeps.scoringBackend === "cuda" ||
					jobDeps.scoringBackend === "vulkan";
				if (native && row.scoringVersion !== gpuGeneration && !selection) {
					const existing = await deps.prisma.vmafResult.findMany({
						where: { vmafJobId },
						select: { id: true },
						take: 1,
					});
					if (existing.length)
						throw new Error(
							"This job has existing results from a different scorer; create a new measurement",
						);
				}
				const pinned = await deps.prisma.vmafJob.updateMany({
					where: { id: vmafJobId, status: "RUNNING" },
					data: {
						scoringVersion: gpuGeneration,
						...(native
							? {
									params: mergeParams({
										...(selection ? { localSelection: selection } : {}),
										localScoring: ownedScoringSnapshot(
											jobDeps.scoringBackend as "cuda" | "vulkan",
										),
									}),
								}
							: {}),
					},
				});
				if (selection && pinned.count !== 1)
					throw new Error("VMAF_LOCAL_SELECTION_NOT_PERSISTED");
			} else if (selection) {
				const pinned = await deps.prisma.vmafJob.updateMany({
					where: { id: vmafJobId, status: "RUNNING" },
					data: { params: mergeParams({ localSelection: selection }) },
				});
				if (pinned.count !== 1)
					throw new Error("VMAF_LOCAL_SELECTION_NOT_PERSISTED");
			}
			if (
				measurementMethod &&
				row.scoringVersion !== VMAF_FRAME_INDEX_SCORING_VERSION
			)
				throw new Error(
					"Frame-index measurement generation changed; create a new Lab measurement to retain the original report",
				);
			const nativeFrameIndex =
				measurementMethod &&
				paramsAcc.source === "QC_MIRROR" &&
				row.triggerKey === autoTriggerKey(row.encodingJobId ?? "") &&
				plan.qc?.measurementMethod === measurementMethod &&
				plan.qc.execution?.backend === "CLOUD" &&
				execution.backend === "CLOUD" &&
				plan.qc.execution.profileId === execution.profileId &&
				plan.qc.execution.budgetUsd === execution.budgetUsd;
			if (
				nativeFrameIndex &&
				!["FINISHED", "AWAITING_QC"].includes(row.encodingJob.status)
			)
				throw new Error(
					"Native frame-index measurement requires a completed encoding",
				);
			if (
				measurementMethod &&
				!nativeFrameIndex &&
				(gateCtx ||
					!row.triggerKey?.startsWith(
						labManualTriggerPrefix(row.encodingJobId ?? ""),
					) ||
					row.encodingJob.status !== "FINISHED")
			)
				throw new Error(
					"Frame-index measurements require a manual FINISHED encoding",
				);
			const bandingTargets = wantBanding
				? hdr
					? hlsTargets
					: enumerateBandingTargets(
							plan,
							useOutputMp4 ? "EXISTING_MP4" : "QC_MIRROR",
						)
				: [];
			const manualMeasurement =
				row.triggerKey?.startsWith(
					labManualTriggerPrefix(row.encodingJobId ?? ""),
				) === true;
			const verifiedReuse: NativeScoreReuseContext | undefined = (() => {
				if (
					!deps.reuseVerifiedNativeResults ||
					!manualMeasurement ||
					!selection ||
					selection.backend === "cpu" ||
					!gpuGeneration ||
					!row.organizationId ||
					!row.encodingJobId ||
					wantBanding ||
					referencePreparation
				)
					return undefined;
				const scope = {
					organizationId: row.organizationId,
					scoringVersion: gpuGeneration,
					selection,
				};
				const previous = paramsAcc.retryOf;
				if (
					typeof previous !== "string" ||
					!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(previous) ||
					previous === row.id ||
					row.triggerKey !==
						`${labManualTriggerPrefix(row.encodingJobId)}${row.model}:retry-${previous}`
				)
					return scope;
				return {
					...scope,
					load: (lookupKey) =>
						deps.prisma.vmafResult.findFirst({
							where: {
								organizationId: scope.organizationId,
								vmafJobId: previous,
								vmafJob: {
									organizationId: scope.organizationId,
									encodingJobId: row.encodingJobId,
									mode: "VOD",
									status: "ERROR",
									triggerKey: `retry-history:${previous}`,
									model: row.model,
									scoringVersion: scope.scoringVersion,
								},
								provenance: {
									path: ["verifiedNativeScore", "lookupKey"],
									equals: lookupKey,
								},
							},
							select: { framesGzip: true, provenance: true },
						}),
				};
			})();
			const targets = hdr
				? hlsTargets
				: bandingOnly
					? bandingTargets
					: useOutputMp4
						? enumerateExistingMp4Targets(plan)
						: measurementMethod
							? enumerateFrameIndexQcTargets(plan)
							: manualMeasurement || wantBanding
								? enumerateExistingQcMirrorTargets(plan)
								: enumerateQcTargets(plan);
			if (
				wantBanding &&
				!bandingOnly &&
				!sameQcTargetPopulation(targets, bandingTargets)
			)
				throw new Error(
					"COMBINED_QC_TARGET_POPULATION_MISMATCH: VMAF and banding require the same nonempty set of encoded outputs with a resolvable comparison reference for every output. Use Banding-only for transformed inputs without a comparison reference.",
				);
			if (wantBanding && targets.length === 0)
				throw new Error(
					"BANDING_TARGETS_UNAVAILABLE: No eligible encoded outputs for banding measurement",
				);
			if (measurementMethod && targets.length === 0)
				throw new Error(
					"Frame-index measurement requires complete mirrors with a direct full-length source",
				);
			if (useOutputMp4 && targets.length === 0)
				throw new Error("No eligible existing MP4 outputs");
			if (targets.length === 0) {
				if (hasOnlyXdcamVideo(plan))
					throw new Error(
						"Quality control is unavailable for XDCAM-only outputs",
					);
				// A qc job with no targets means the plan was not qc-enabled (or
				// every rendition's mirror/source was unresolvable) — finishing
				// with zero results is correct, not an error.
				assertExecutionActive(signal, execution);
				return await markTerminal(
					{ signal, execution },
					vmafJobId,
					"FINISHED",
					0,
					undefined,
					undefined,
					gateCtx,
				);
			}

			const resourceSession = !isCloud
				? deps.localResources?.begin(signal)
				: undefined;
			if (referencePreparation && !resourceSession?.exclusivePrepared)
				throw new Error("VMAF_REFERENCE_PREPARATION_ADMISSION_REQUIRED");
			await mkdir(jobDir, { recursive: true, mode: 0o700 });

			// Reference download + probe, ONCE per unique source (every rendition
			// of a single-input ladder shares it). Keyed by inputKey+inputPath.
			type Reference = {
				path: string;
				geometry: Geometry & {
					frameRate?: string;
					referenceGeometry?: VmafReferenceGeometry;
				};
				resourceVideo?: ResourceVideo;
				probe: string;
				provenance: DownloadProvenance;
				preparation?: VmafReferencePreparationEvidence;
				credential: ResolvedCredential;
				watch?: WatchReference;
			};
			const parent = row.encodingJob;
			const generation = watchGeneration(parent);
			const refCache = new Map<string, Promise<Reference>>();
			const referenceFor = (target: QcTarget): Promise<Reference> => {
				const cacheKey = `${target.reference.inputKey}\0${target.reference.inputPath}`;
				const cached = refCache.get(cacheKey);
				if (cached) {
					return cached;
				}
				const refIndex = refCache.size;
				const referencePath = join(jobDir, `ref-${refIndex}.mp4`);
				const pending = (async () => {
					const src = await resolveInputSource(
						deps,
						plan,
						target.reference.inputKey,
					);
					const intake = plan.intakeQc
						? await bindIntakeQcReference(
								deps.prisma,
								{
									organizationId: row.organizationId,
									jobId: row.encodingJobId,
									encodingId: parent.bitmovinEncodingId,
									plan,
									stepLog: parent.stepLog,
								},
								{ ...src, key: target.reference.inputPath },
							)
						: undefined;
					const key = intake?.key ?? target.reference.inputPath;
					const watch =
						generation === undefined
							? undefined
							: await bindWatchReference(
									deps.prisma,
									{
										encodingJobId: row.encodingJobId,
										generation,
										receipts: parent.watchedObjects,
									},
									{ ...src, key },
									signal,
								);
					if (watch) intake?.requireIdentity(watch.identity);
					const requiredIdentity = watch?.identity ?? intake?.identity;
					const referenceProvenance = await download({
						signal,
						...(requiredIdentity && { watchIdentity: requiredIdentity }),
						credential: src.credential,
						bucket: src.bucket,
						key,
						destPath: referencePath,
						label: `reference source for rendition ${target.renditionKey} (input "${target.reference.inputKey}")`,
					});
					intake?.verify(referenceProvenance);
					await watch?.verify(referenceProvenance);
					const referenceInputOptions = hdr
						? await hdrReferenceInputOptions(
								referencePath,
								paramsAcc.hdrReferenceColor === "P3_D65_PQ_RGB_FULL"
									? paramsAcc.hdrReferenceColor
									: undefined,
								signal,
							)
						: [];
					const probe = await runner.run(
						referenceInputOptions.length
							? jobDeps.ffprobePath
							: deps.ffprobePath,
						[
							"-v",
							"error",
							"-print_format",
							"json",
							"-show_streams",
							...(referenceInputOptions.length ||
							(!isCloud && deps.localResources)
								? ["-show_format"]
								: []),
							...referenceInputOptions,
							referencePath,
						],
						{ signal },
					);
					if (probe.code !== 0) {
						throw new Error(
							`ffprobe failed on the reference source (code ${probe.code}): ${stderrTail(probe.stderr)}`,
						);
					}
					let selectedPath = referencePath;
					let selectedProbe = probe.stdout;
					let preparation: VmafReferencePreparationEvidence | undefined;
					if (referencePreparation) {
						if (!resourceSession?.exclusivePrepared)
							throw new Error("VMAF_REFERENCE_PREPARATION_ADMISSION_REQUIRED");
						const prepared = await resourceSession.exclusivePrepared(
							`reference/${refIndex}`,
							async (_scoped, leaseSignal, assertOwned) => {
								await assertOwned();
								const prepared = await prepareDisplayScaleReference({
									runner,
									ffmpegPath: deps.ffmpegPath,
									ffprobePath: deps.ffprobePath,
									originalPath: referencePath,
									preparedPath: join(jobDir, `ref-${refIndex}-prepared.mov`),
									originalProbe: probe.stdout,
									originalSha256: referenceProvenance.sha256,
									signal: leaseSignal,
								});
								const evidence = vmafReferencePreparationEvidenceSchema.parse(
									prepared.evidence,
								);
								if (evidence.inputSha256 !== referenceProvenance.sha256)
									throw new Error("VMAF_REFERENCE_PREPARATION_INPUT_MISMATCH");
								await assertOwned();
								return { ...prepared, evidence };
							},
						);
						preparation = prepared.evidence;
						selectedPath = prepared.path;
						selectedProbe = prepared.probe;
					}
					const videoStream = JSON.parse(selectedProbe).streams?.find(
						(stream: { codec_type?: string }) => stream.codec_type === "video",
					);
					const codedGeometry = geometryFromProbe(selectedProbe);
					const sar = measurementMethod
						? sampleAspectRatioFromProbe(videoStream?.sample_aspect_ratio)
						: undefined;
					// Square pixels need no display claim. Preserve the request accepted
					// by existing digest-pinned generation-6 cloud workers.
					const referenceGeometry =
						sar && sar !== "1:1"
							? {
									width: codedGeometry.width,
									height: codedGeometry.height,
									sampleAspectRatio: sar,
								}
							: undefined;
					const geometry = {
						...codedGeometry,
						...(referenceGeometry
							? {
									...frameIndexDisplayGeometry(referenceGeometry),
									referenceGeometry,
								}
							: {}),
						...(measurementMethod
							? {
									frameRate:
										videoStream?.r_frame_rate || videoStream?.avg_frame_rate,
								}
							: {}),
					};
					const entry = {
						path: selectedPath,
						probe: selectedProbe,
						geometry,
						...(!isCloud && deps.localResources
							? { resourceVideo: resourceVideoFromProbe(selectedProbe) }
							: {}),
						provenance: referenceProvenance,
						watch,
						...(preparation ? { preparation } : {}),
						credential: src.credential,
					};
					// Persist the reference's geometry so the report can state the terms of
					// its own comparison. A VMAF number without the upscale factor beside it
					// is what turned a healthy pipeline into an hours-long investigation:
					// 300 kbps at 360p against a 1080p source scores ~15, correctly. Written
					// into the existing `params` JSON rather than a new column — the probe
					// already happens here, so this costs nothing.
					//
					// The index is assigned before I/O. Only the first distinct reference
					// writes geometry, even when several references are loading at once.
					if (refIndex === 0) {
						await deps.prisma.vmafJob
							.update({
								where: { id: vmafJobId },
								data: {
									params: mergeParams({
										reference: {
											width: geometry.width,
											height: geometry.height,
											...(measurementMethod
												? {
														codedWidth: codedGeometry.width,
														codedHeight: codedGeometry.height,
														...(sar ? { sampleAspectRatio: sar } : {}),
														sampleAspectRatioPolicy: sar
															? "reported"
															: "legacy-square-pixel",
													}
												: {}),
											...(geometry.fps !== undefined
												? { fps: geometry.fps }
												: {}),
										},
									}),
								},
							})
							// Never fail a scoring run over report metadata.
							.catch((err: unknown) => {
								console.error(
									"[worker:vmaf] could not record reference geometry:",
									err,
								);
							});
					}
					return entry;
				})().catch(async (error) => {
					await rm(referencePath, { force: true }).catch(() => {});
					throw error;
				});
				refCache.set(cacheKey, pending);
				return pending;
			};

			// A manual Lab choice overrides the saved plan; omission inherits it.
			const wantPsnr =
				typeof paramsAcc.psnr === "boolean"
					? paramsAcc.psnr
					: plan.qc?.psnr === true;

			// Over-counting fix (per-title only). PER-TITLE qc mirrors carry a
			// templated `{height}_{bitrate}_{uuid}` path, so they are resolved by
			// listing the bucket — and the placeholder regex would match EVERY run's
			// rungs ever written under that prefix (a re-run, or another job pointed
			// at the same output base, leaves stale mirrors there). Pass this
			// encoding's createdAt as the `modifiedSince` lower bound so a prior
			// run's older mirrors are dropped (a re-run-as-new gets a later
			// createdAt). This also applies to literal Per-Title paths: a fixed
			// template can be omitted even though we know its exact object key.
			// Only STANDARD renditions skip listing entirely.
			// createdAt is stamped at plan-build, BEFORE the encode runs — a
			// deliberately loose floor (always earlier than the mirror writes) so
			// THIS run's rungs are never wrongly dropped; don't tighten it to a
			// nonexistent "startedAt". Residual: an OLDER run still writing to the
			// same base after this floor isn't excluded (time window, not identity).
			const mirrorScopeFloor = row.encodingJob.createdAt.toISOString();

			// Build the full work list (target × resolved mirror key) up front — the
			// per-title placeholder resolution lists the bucket here — then score the
			// flat list with bounded concurrency below.
			type WorkItem = {
				target: BandingTarget | QcTarget;
				out: { credential: ResolvedCredential; bucket: string };
				key: string;
				variant: string | undefined;
				providerResult?: PerTitleProviderResult;
			};
			const work: WorkItem[] = [];
			/**
			 *  (paid audit HIGH-10): the per-title population is the
			 * ladder the provider BUILT — the CAPTURE_PER_TITLE_RESULTS snapshot —
			 * not whatever a bucket listing under the template finds in a time
			 * window. A rung with no mirror is recorded here by name and held to
			 * the gate as unmeasured; the listing stays only as the fallback for
			 * encodings that never captured (and says so in `params.perTitle`).
			 */
			const snapshot = capturedPerTitleSnapshot(row.encodingJob);
			// A watch folder can include a literal brace in a filename or rule.
			// Only a provider template generates a population to resolve.
			const perTitleModes = new Map(
				plan.renditions
					.filter(isPerTitleRendition)
					.map((rendition) => [rendition.key, rendition.mode]),
			);
			const hasPerTitleTargets = targets.some((target) =>
				perTitleModes.has(target.renditionKey),
			);
			if (measurementMethod && hasPerTitleTargets && !snapshot)
				throw new Error(
					"Frame-index Per-Title measurement requires a captured RESULT population",
				);
			if (
				snapshot &&
				((snapshot.schemaVersion ?? 0) < PER_TITLE_SCHEMA_VERSION ||
					(snapshot.attributionVersion ?? 0) < PER_TITLE_ATTRIBUTION_VERSION)
			) {
				throw new Error(
					`legacy per-title RESULT snapshot version (schema ${snapshot.schemaVersion ?? 0}/${PER_TITLE_SCHEMA_VERSION}, attribution ${snapshot.attributionVersion ?? 0}/${PER_TITLE_ATTRIBUTION_VERSION}) cannot drive a VMAF/QC population`,
				);
			}
			if (
				snapshot &&
				snapshot.scan.resultsCaptured !== snapshot.streams.length
			) {
				throw new Error(
					`inconsistent per-title RESULT snapshot: scan reports ${snapshot.scan.resultsCaptured} captured result(s), but ${snapshot.streams.length} are persisted`,
				);
			}
			// A flexible template may be pruned from an actual ladder. An empty
			// capture proves no ladder at all. Reject before listing or scoring:
			// even a successful standard mirror cannot cover the missing population.
			if (hasPerTitleTargets && snapshot && snapshot.streams.length === 0)
				throw new Error(
					`Cannot score Per-Title QC: empty provider RESULT population (${snapshot.scan.complete ? "complete" : "incomplete"} capture)`,
				);
			if (
				snapshot &&
				new Set(snapshot.streams.map((s) => s.streamId)).size !==
					snapshot.streams.length
			)
				throw new Error(
					"Ambiguous Per-Title QC mirror population: duplicate RESULT stream id",
				);
			const unmeasured: UnmeasuredRung[] = [];
			// Templates the PROVIDER generated no RESULT for
			// are shown for what they are, "not generated", never a
			// synthetic failed measurement. NOT part of `expectedUnits`.
			const notGenerated: { rendition: string }[] = [];
			// RESULT streams a target scored or marked unmeasured, so the sweep below
			// can find any the provider generated that NOTHING placed.
			const coveredStreamIds = new Set<string>();
			const providerOutputs = snapshot
				? providerOutputIdsFromStepLog(row.encodingJob.stepLog)
				: undefined;
			let population: "snapshot" | "listing" | "none" = "none";
			for (const target of targets) {
				const mode = perTitleModes.get(target.renditionKey);
				const isPerTitle = mode !== undefined;
				const out = await resolveOutputSource(
					deps,
					plan,
					target.distorted.outputKey,
				);
				if (isPerTitle && snapshot) {
					const providerOutputId = providerOutputs?.get(
						target.distorted.outputKey,
					);
					if (providerOutputId === undefined) {
						throw new Error(
							`Current per-title RESULT snapshot cannot be scored: DONE output:${target.distorted.outputKey} step-log entry carries no unambiguous provider output identity`,
						);
					}
					population = "snapshot";
					const rungs = perTitleRungsFromSnapshot(snapshot, {
						...target,
						providerOutputId,
					});
					for (const rung of rungs) {
						coveredStreamIds.add(rung.streamId);
						if ("missing" in rung) {
							unmeasured.push({
								rendition: target.renditionKey,
								variant: rung.variant,
								reason: rung.reason,
							});
							continue;
						}
						work.push({
							target,
							out,
							key: rung.key,
							variant: rung.variant,
							...(rung.providerResult !== undefined
								? { providerResult: rung.providerResult }
								: {}),
						});
					}
					if (!snapshot.scan.complete) {
						// A truncated provider scan cannot prove that the captured rungs are
						// this template's whole population. Keep the real rungs scoreable, but
						// add one explicit uncertainty unit per target so a partial set can
						// never satisfy a QC gate and release parked manifests.
						unmeasured.push({
							rendition: target.renditionKey,
							variant: "(capture incomplete)",
							reason:
								"the provider RESULT/muxing scan was incomplete, so the captured rungs cannot prove the template's whole population",
						});
					}
					// Match the verifier's FIXED mode: only a template that pins
					// both resolution and bitrate requires its own RESULT. Missing
					// evidence for it must reach the partial report and the gate.
					if (
						snapshot.scan.complete &&
						rungs.length === 0 &&
						mode === "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE"
					) {
						unmeasured.push({
							rendition: target.renditionKey,
							variant: "(fixed RESULT missing)",
							reason: "the fixed template has no attributed provider RESULT",
						});
						continue;
					}
					if (
						snapshot.scan.complete &&
						rungs.length === 0 &&
						!snapshot.streams.some(
							(stream) =>
								stream.templateRendition === undefined &&
								(stream.codecType === undefined ||
									stream.codecType ===
										(plan.internal?.hevcV2 && target.codec === "H265"
											? "H265V2"
											: target.codec)),
						)
					) {
						// No RESULT attributed to this flexible template, and no
						// unresolved matching RESULT. It can legitimately be omitted: the
						// paid run's real ladder was 6 of 7 (`v900` had no RESULT). Shown
						// as "not generated", NOT a synthetic failed measurement, and NOT
						// counted in `expectedUnits`. The whole-population false-green this
						// would otherwise reopen (attribution abstaining on everything →
						// 0 work, 0 unmeasured → FINISHED 0/0) is held by the sweep below:
						// any RESULT the provider DID generate but nothing placed is
						// counted UNMEASURED, so `expectedUnits` stays > 0 and the guard
						// fires ERROR.
						notGenerated.push({ rendition: target.renditionKey });
					}
					continue;
				}
				if (isPerTitle) {
					// Only reached when no snapshot exists for the whole run.
					population = "listing";
				}
				// Per-title mirrors carry {height}_{bitrate}_{uuid} placeholders the
				// runner can't predict — without a captured ladder, resolve to the
				// real key(s) by listing, scoped to this run's time window, then
				// score each rung as its own result. A non-templated (standard) path
				// resolves to itself: one key, no listing, no variant.
				const distorted = isPerTitle
					? await resolveDistortedKeys(
							listKeys,
							out.credential,
							out.bucket,
							target.distorted.matchPath ?? target.distorted.path,
							mirrorScopeFloor,
							"PER_TITLE",
						)
					: [{ key: target.distorted.path }];
				for (const d of distorted) {
					const variant = isPerTitle
						? perTitleVariantFromPath(d.key, target.distorted.path)
						: undefined;
					work.push({ target, out, key: d.key, variant });
				}
			}
			// Check every work item before scoring any, including paginated legacy listings.
			const claimedObjects = new Set<string>();
			const claimedResults = new Set<string>();
			for (const { target, key, variant } of work) {
				if (!perTitleModes.has(target.renditionKey)) continue;
				const object = JSON.stringify([target.distorted.outputKey, key]);
				const result = JSON.stringify([target.renditionKey, variant]);
				if (claimedObjects.has(object) || claimedResults.has(result))
					throw new Error("Ambiguous Per-Title QC mirror object or variant");
				claimedObjects.add(object);
				claimedResults.add(result);
			}
			// Every RESULT the provider generated stays in the population.
			// A per-title RESULT that no target scored and
			// no target marked unmeasured is one nothing could place — either
			// attribution abstained (a conflicting/missing stable witness) or it
			// landed on a rendition that is not a VMAF target. Either way it EXISTS,
			// so it is counted UNMEASURED rather than vanishing — which also holds the
			// whole-population line: were attribution to abstain on everything, these
			// keep `expectedUnits > 0` so the 0-result guard fires ERROR instead of a
			// false FINISHED 0/0 (the exact BLOCKER-6 shape, and what the
			// `notGenerated` reclassification above would otherwise reopen).
			if (snapshot && population === "snapshot") {
				for (const stream of snapshot.streams) {
					if (coveredStreamIds.has(stream.streamId)) {
						continue;
					}
					unmeasured.push({
						rendition: stream.templateRendition ?? "(unattributed)",
						variant: stream.streamId,
						reason:
							stream.templateRendition === undefined
								? "this captured RESULT could not be attributed to a template (no unique stable marker or exact copied fixed-settings match) — fail closed, not scored"
								: "this captured RESULT was attributed to a rendition with no VMAF target",
					});
				}
			}
			if (gateCtx) {
				gateCtx.unmeasured = unmeasured.map((u) => ({
					rendition: u.rendition,
					variant: u.variant,
				}));
				// A per-title template the provider generated no RESULT for is not
				// part of THIS run's population, so it
				// must not synthesize a failing gate actual — the "synthetic failed
				// rung" the fix forbids. Removing it from the DEFAULT expected set is
				// narrow and snapshot-evidence-based: a standard rendition never
				// enters `notGenerated` (the #40 unmeasured-rendition protection
				// stands), and a rule that NAMES the template still holds it (its
				// `rule.renditions` bypasses `expected`).
				if (notGenerated.length > 0) {
					const gone = new Set(notGenerated.map((n) => n.rendition));
					gateCtx.expected = gateCtx.expected.filter((r) => !gone.has(r));
				}
			}
			if (population !== "none") {
				// Which population this report scored, the rungs it could not, and the
				// templates the provider generated no RESULT for — beside `reference`
				// and `subsample`, report metadata that must never fail the run.
				await deps.prisma.vmafJob
					.update({
						where: { id: vmafJobId },
						data: {
							params: mergeParams({
								perTitle: { population, unmeasured, notGenerated },
							}),
						},
					})
					.catch((err: unknown) => {
						console.error(
							"[worker:vmaf] could not record the per-title population:",
							err,
						);
					});
			}

			// Now the unit count is known (incl. per-title rungs): record the
			// progress baseline + execution profile for the report. Best-effort —
			// a failed progress write must NEVER fail the run.
			//
			// `subsample` goes in too, because it changes what the numbers MEAN and not
			// just how long they take: libvmaf's `n_subsample=N` scores every Nth frame,
			// so the per-frame series is sparser and the `min` can miss the transient
			// worst frame entirely while the pooled mean barely moves. Two reports can
			// therefore both be scoring generation 2 and still not be comparable on
			// their minima, and nothing recorded which side of that a report was on. It
			// rides in the existing `params` JSON beside `reference` (same reason: no new
			// column for report metadata). Local runs omit it when unset or 1; cloud
			// runs explicitly record their enforced full-frame stride.
			// Explicit 1 also replaces stale local-stride metadata carried by retries.
			const subsampling =
				isCloud || hdr
					? 1
					: deps.subsample !== undefined && deps.subsample > 1
						? deps.subsample
						: undefined;
			// Each cloud pair owns a separate resource; local scoring keeps its CPU limit.
			const descriptorConcurrency = isCloud
				? work.length
				: resourceSession
					? resourceSession.descriptorConcurrency(work.length)
					: concurrency;
			const jobConcurrency = isCloud
				? work.length
				: resourceSession
					? (deps.localResources?.jobCapacity?.() ?? 1)
					: concurrency;
			await writeProgress(vmafJobId, {
				totalUnits: work.length,
				doneUnits: 0,
				...(isCloud
					? { cores: null, threads: null }
					: {
							...(resourceSession
								? {
										cores: Math.max(
											1,
											Math.floor(resourceSession.report().cpuCapacity),
										),
										threads: deps.threads ?? null,
									}
								: {
										...(deps.cores !== undefined ? { cores: deps.cores } : {}),
										...(deps.threads !== undefined
											? { threads: deps.threads }
											: {}),
									}),
						}),
				concurrency: jobConcurrency,
				...(isCloud || subsampling !== undefined
					? {
							params: mergeParams({
								...(isCloud
									? { automaticCompute: true, pairCount: work.length }
									: {}),
								...(subsampling !== undefined
									? { subsample: subsampling }
									: {}),
							}),
						}
					: {}),
			});

			// Full reference proofs need exclusive CPU/RAM authority. Resolve their
			// cache before any pool worker holds a lightweight preparation permit:
			// nested acquisition would deadlock when that permit has capacity one.
			if (referencePreparation) {
				for (const item of work) {
					if (!("reference" in item.target))
						throw new Error("VMAF_REFERENCE_REQUIRED");
					await referenceFor(item.target);
				}
			}

			// Bounded pool: `concurrency` workers pull from a shared index. On the
			// first error, stop pulling and let in-flight runs settle, then rethrow
			// (partial results already persisted stay; markTerminal ERROR follows).
			let next = 0;
			let firstError: unknown;
			const poolWorker = async (): Promise<void> => {
				while (next < work.length && firstError === undefined) {
					const item = work[next] as WorkItem;
					next += 1;
					const processItem = async () => {
						if (firstError !== undefined) return;
						try {
							if (bandingOnly) {
								if (!banding) throw new Error("BANDING_JOB_CONTRACT_INVALID");
								await scoreBandingTarget(
									jobDeps,
									vmafJobId,
									item.target,
									jobDir,
									item.out,
									item.key,
									item.variant,
									item.providerResult,
									signal,
									work.length,
									banding,
									resourceSession,
								);
							} else {
								if (!("reference" in item.target))
									throw new Error("VMAF_REFERENCE_REQUIRED");
								const reference = await referenceFor(item.target);
								await scoreTarget(
									jobDeps,
									vmafJobId,
									row.model,
									wantPsnr,
									item.target,
									reference.path,
									reference.geometry,
									reference.provenance,
									jobDir,
									item.out,
									item.key,
									item.variant,
									item.providerResult,
									signal,
									execution,
									work.length,
									executionProfile,
									measurementMethod,
									reference,
									resourceSession,
									reference.resourceVideo,
									reference.probe,
									selection,
									banding,
									reference.preparation,
									undefined,
									hdrTarget
										? {
												target: hdrTarget,
												...(paramsAcc.hdrReferenceColor === "P3_D65_PQ_RGB_FULL"
													? { referenceColor: "P3_D65_PQ_RGB_FULL" as const }
													: {}),
											}
										: undefined,
									verifiedReuse,
									!isCloud && gpuGeneration
										? gpuGeneration
										: row.scoringVersion,
								);
							}
							resultCount += 1;
							// Atomic increment — multiple pool workers bump concurrently, so
							// a read-modify-write would lose updates. Best-effort: a failed
							// progress write must not fail the run (results already persisted).
							await writeProgress(vmafJobId, { doneUnits: { increment: 1 } });
						} catch (error) {
							firstError ??= error;
							throw error;
						} finally {
							await cleanScoreFiles(jobDir, item.target, item.variant);
						}
					};
					try {
						if (resourceSession)
							await resourceSession.prepared(
								`${item.target.renditionKey}/${item.variant ?? "std"}`,
								processItem,
							);
						else await processItem();
					} catch (error) {
						firstError ??= error;
					}
				}
			};
			await Promise.all(
				Array.from(
					{ length: Math.min(descriptorConcurrency, work.length) },
					() => poolWorker(),
				),
			);
			if (resourceSession) {
				const report = resourceSession.report();
				await writeProgress(vmafJobId, {
					concurrency: Math.min(
						work.length,
						Math.max(1, report.maxObservedActive),
					),
					params: mergeParams({
						localResources: report as unknown as Prisma.InputJsonValue,
					}),
					...(report.units.length
						? { threads: Math.max(...report.units.map((unit) => unit.threads)) }
						: {}),
				});
			}
			if (firstError !== undefined) {
				throw firstError;
			}
			// A long-running cloud or local measurement must not release the
			// manifest gate if the linked upload changed during scoring.
			if (generation !== undefined) {
				for (const ref of refCache.values())
					await (await ref).watch?.revalidate();
			}

			/**
			 * A run that scored NOTHING is not a finished measurement

			 *
			 * Treating a rung with no mirror as UNMEASURED instead of fatal was
			 * right for the rung, wrong for the job, because nothing then held the
			 * whole-population case. When EVERY rung is unmeasured the pool has no
			 * work, no unit errors, and `markTerminal(FINISHED)` below reported a
			 * green report with `totalUnits 0 / doneUnits 0 / results 0` — the paid
			 * run `d62708cc` exactly (FINISHED, 0/0, results 0, unmeasured 7). A
			 * gate plan would have caught it (every rule fails on an unmeasured
			 * rendition); a plan WITHOUT a gate had no second reader at all, and
			 * `processor.test.ts` pinned that FINISHED as correct.
			 *
			 * So the population is the bar: `work + unmeasured` is what this job was
			 * asked to measure, and scoring none of it ends ERROR — with the count
			 * and every rung's own reason in the message, because "0 results" alone
			 * cannot tell an operator whether the ladder was never captured, the
			 * mirrors were never written, or the capture attributed no rung to the
			 * rendition. No new status: ERROR is the existing terminal for "this
			 * measurement did not happen".
			 */
			const expectedUnits = work.length + unmeasured.length;
			// The no-target case returned before population resolution. With
			// requested targets, even an empty derived work list is not success.
			if (expectedUnits === 0)
				throw new Error(
					"VMAF resolved no measurable units for the requested targets",
				);
			if (resultCount === 0) {
				throw new Error(
					`VMAF scored 0 of ${expectedUnits} expected rendition unit(s) — nothing was measured. ${describeUnmeasured(unmeasured)}`,
				);
			}

			/**
			 * PARTIAL: some rungs scored, some could not. FINISHED (the numbers that
			 * exist are real), but the row carries the shortfall in `error` as well
			 * as in `params.perTitle.unmeasured` — a reader looking at a status
			 * column and a result count would otherwise read "7 of 12 rungs" as a
			 * complete ladder. FINISHED-with-error is representable: markTerminal
			 * writes `status` and `error` in the same update on both its branches.
			 */
			const shortfall =
				unmeasured.length > 0
					? `${unmeasured.length} of ${expectedUnits} rung(s) unmeasured — this report is PARTIAL. ${describeUnmeasured(unmeasured)}`
					: undefined;

			assertExecutionActive(signal, execution);
			return await markTerminal(
				{ signal, execution },
				vmafJobId,
				"FINISHED",
				resultCount,
				shortfall,
				work.length,
				gateCtx,
			);
		} catch (err) {
			if (signal.aborted) throw signal.reason;
			const current = await deps.prisma.vmafJob.findUnique({
				where: { id: vmafJobId },
				select: { id: true, status: true },
			});
			if (!current) throw new ResetRowDeleted();
			// A cancellation can win the conditional terminal update before the
			// periodic observer sees it. Never replace its authoritative ERROR.
			if (current.status === "ERROR")
				throw new VmafStopped("Measurement stopped");
			const message = err instanceof Error ? err.message : "vmaf failed";
			// Partial results already persisted stay (real measurements); the job
			// status reflects the failure so the run never reads as complete.
			await markTerminal(
				{ signal },
				vmafJobId,
				"ERROR",
				resultCount,
				message,
				undefined,
				gateCtx,
			).catch(async (writeError) => {
				const latest = await deps.prisma.vmafJob.findUnique({
					where: { id: vmafJobId },
					select: { status: true },
				});
				if (latest?.status === "ERROR")
					throw new VmafStopped("Measurement stopped");
				throw writeError;
			});
			throw err;
		} finally {
			// Remove the whole per-job scratch dir (reference + any stragglers).
			await rm(jobDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	async function stoppedResult(
		vmafJobId: string,
		reason: Error,
	): Promise<VmafResult> {
		if (reason instanceof VmafDeadlineExceeded) {
			await deps.prisma.vmafJob.updateMany({
				where: { id: vmafJobId, status: { in: ["PENDING", "RUNNING"] } },
				data: { status: "ERROR", error: reason.message },
			});
		}
		const row = await deps.prisma.vmafJob.findUnique({
			where: { id: vmafJobId },
			include: { encodingJob: { include: deliveryRelations } },
		});
		if (!row)
			return { acknowledged: true, vmafJobId, status: "MISSING", results: 0 };
		if (row.status !== "ERROR" && row.status !== "FINISHED") throw reason;
		// ERROR was persisted by cancel or expiry. Wake a parked encoding only
		// after work has drained; its existing continuation treats ERROR as failure.
		const plan = historicalEncodingPlanSchema.safeParse(row.encodingJob?.plan);
		if (
			row.status === "ERROR" &&
			row.encodingJobId &&
			row.encodingJob &&
			row.encodingJob.status !== "FINISHED" &&
			row.triggerKey === autoTriggerKey(row.encodingJobId) &&
			plan.success &&
			plan.data.qc?.gate?.onFail === "BLOCK_MANIFESTS"
		) {
			await enqueueContinuation(
				{
					encodingJobId: row.encodingJobId,
					...continuationOwner(row.encodingJob),
					parked: row.encodingJob.status === "AWAITING_QC",
				},
				vmafJobId,
				true,
			);
		}
		const results = await deps.prisma.vmafResult.findMany({
			where: { vmafJobId },
			select: { id: true },
		});
		return {
			acknowledged: true,
			vmafJobId,
			status: row.status,
			results: results.length,
		};
	}

	return {
		async process(jobData: unknown): Promise<VmafResult> {
			const { vmafJobId } = vmafJobSchema.parse(jobData);
			// Terminal redelivery must enter run's failed-claim self-heal to wake
			// a blocking gate after a crash between ERROR persistence and enqueue.
			// The PENDING claim prevents restarting compute; later liveness checks
			// abort either backend after observing a persisted stop request.
			let initialRead = true;
			let cloudExecution = false;
			let deadlineAt: string | undefined;
			try {
				return await whileRowExists(
					async () => {
						const row = await deps.prisma.vmafJob.findUnique({
							where: { id: vmafJobId },
							select: { id: true, status: true, params: true },
						});
						const params = row?.params as {
							execution?: { backend?: string };
						} | null;
						cloudExecution = params?.execution?.backend === "CLOUD";
						const startup = initialRead;
						if (startup) {
							const execution = vmafExecutionSchema.safeParse(
								params?.execution,
							);
							if (
								execution.success &&
								execution.data.backend === "LOCAL" &&
								(row?.status === "PENDING" || row?.status === "RUNNING")
							)
								deadlineAt = execution.data.deadlineAt;
						}
						initialRead = false;
						if (!startup && row?.status === "ERROR")
							throw new VmafStopped("Measurement stopped");
						return Boolean(row);
					},
					(signal) =>
						withVmafDeadline(signal, deadlineAt, (runSignal) =>
							run(vmafJobId, runSignal),
						),
					() => (cloudExecution ? 1_000 : 100),
				);
			} catch (error) {
				if (
					error instanceof VmafStopped ||
					error instanceof VmafDeadlineExceeded
				)
					return stoppedResult(vmafJobId, error);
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

export type VmafProcessor = ReturnType<typeof createVmafProcessor>;
