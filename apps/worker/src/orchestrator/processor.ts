import { randomUUID } from "node:crypto";
import {
	applyRoleOutputAcl,
	azureSupplementStorageKeys,
	type CompiledOperation,
	checkHdr10PlusPlan,
	checkInternalHevcV2Plan,
	classifyProviderStatusWord,
	downgradeJitManifests,
	encodingPlanSchema,
	FILE_QC_UNAVAILABLE_MESSAGE,
	fileQcPublicationAdmissionSchema,
	hasRecordedRoleOutputAcl,
	historicalEncodingPlanSchema,
	isLocalGpuEnabled,
	type JitDowngrade,
	orchestratorJobSchema,
	planLocalGpuDisabledIssue,
	planRequestsFileQc,
	publicStorageDiagnostic,
	type QcVerdict,
	recoveryGenerationIncrement,
	redactSecrets,
	redactStepRequest,
	retiredProvisioningError,
	type StepLogEntry,
	soleEncodingStepId,
	stepLogSchema,
	validateEncodingSupplements,
	verificationRequestSha256,
	vodOutputKinds,
} from "@bitovp/core";
import { MAX_VOD_INPUT_PREPARATION_BYTES } from "@bitovp/core/vod-input-timeline";
import {
	type AppPrismaClient,
	attemptLeaseAvailable,
	authorizeFileQcStageStart,
	autoTriggerKey,
	claimFileQcPublicationAttemptForDelivery,
	createAndPinFileQcPublicationReport,
	ENCODING_ATTEMPT_LEASE_MS,
	type Prisma,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	updateFileQcPublicationAttempt,
	updateFileQcStagingAttempt,
} from "@bitovp/db";
import {
	fileQcStorageNamespace,
	ObjectCreateSizeLimitError,
} from "@bitovp/storage";
import { readVodStatusIntervalMs } from "../notify/dispatcher";
import type { EmitProductEvent } from "../notify/emitter";
import type { WakeWatch } from "../notify/wake-bus";
import {
	finishResetOwner,
	type ResetEncodingJournal,
	type ResetOwnerState,
} from "../reset/lost-encodings";
import { qcVmafEnabled } from "../settings/feature-flags";
import {
	type MeasurementOwner,
	withLockedMeasurementParent,
} from "../vmaf/measurement";
import { unresolvableModelMessage } from "../vmaf/model-error";
import { preflightAzureEncoderCredentials } from "./azure-encoder-admission";
import { resolveDelivery } from "./delivery";
import { deliveryRelations } from "./delivery-identity";
import {
	CancelRequested,
	type ExecutorContext,
	executeStep,
	type ResolvedCredential,
} from "./executor";
import {
	type FileQcDeliveryHandler,
	isFileQcDeliveryPhase,
	runFileQcDeliveryAttempt,
} from "./file-qc-delivery-attempt";
import type {
	FileQcStagingDriver,
	QualifiedFileQcStaging,
} from "./file-qc-stage-driver";
import { verifyFileQcStagingStepLog } from "./file-qc-staging";
import { verifyEncodingIntake, verifyIntakeQcJournal } from "./intake-qc";
import {
	assertInternalHevcV2Access,
	type InternalHevcV2,
	internalHevcV2StepsMatch,
} from "./internal-hevc-v2";
import {
	applyJitFallback,
	confirmRecordedJitFallback,
	isJitFallbackNote,
	type JitFallbackNote,
	planJitFallback,
	reconcileJitFallback,
} from "./jit-fallback";
import {
	recordedRoleManifests,
	stopRecordedRoleManifest,
} from "./manifest-resume";
import { VerificationProviderIdPersistenceError } from "./ops/encoding";
import { destinationOf } from "./ops/exec-shared";
import { BitmovinCallError } from "./ops/shared";
import { pollSleepFor } from "./poll-sleep";
import { prepareWebhooks } from "./prepare-webhooks";
import { ProviderCreateRefusal } from "./provider-create-refusal";
import type { SdkOps } from "./sdk-ops";
import {
	type CreateStamp,
	VerificationProviderIdDefinitelyNotPersistedError,
	VerificationProviderOwnershipLostError,
	verificationCreateIdentity,
} from "./stamping-fetch";
import type { StartRetryControl } from "./start-1004-retry";
import { neverDispatched, readStopEvidence } from "./stop-evidence";
import {
	needsVodOutputSetupCheck,
	vodOutputCheck,
} from "./vod-output-admission";
import { createVodStatusWait } from "./vod-status-wait";

/** Preserve the actual settings of an admitted encoding for monitoring and
 * cancellation. An interrupted START still has to prove it was accepted. */
function readStoredVodPlan(
	stored: unknown,
	entries: readonly StepLogEntry[],
	cleanupOnly: boolean,
) {
	const current = encodingPlanSchema.safeParse(stored);
	if (current.success)
		return {
			plan: current.data,
			startError: retiredProvisioningError(entries, "dispatch"),
		};
	const starts = entries.filter((e) => e.kind === "START_ENCODING");
	if (
		!cleanupOnly &&
		(!starts.length ||
			starts.some(
				(e) =>
					e.status !== "DONE" &&
					e.status !== "RUNNING" &&
					e.startedAt === undefined,
			))
	)
		throw current.error;
	const historical = historicalEncodingPlanSchema.safeParse(stored);
	if (!historical.success) throw current.error;
	return {
		plan: historical.data,
		startError:
			"The saved video settings are no longer supported. Review the encoder preset and H.264 slice count before starting a new job.",
	};
}

/**
 * Orchestrator (ARCHITECTURE §3): replays the job's persisted step log —
 * DONE steps are skipped (idempotent resume), each step persists its state
 * before and after execution, redacted snapshots satisfy C7. Single
 * writer per job (schema contract); BullMQ guarantees one active job per
 * jobId, and we use the EncodingJob id as the BullMQ jobId.
 */

export type OrchestratorDeps = {
	/** Available only to a trusted, version-qualified staged publication runner. */
	fileQcStaging?: FileQcStagingDriver;
	/** Available only to a trusted File QC publication runner. */
	fileQcDelivery?: FileQcDeliveryHandler;
	validateWatchSourceForDelivery?(
		encodingJobId: string,
		queueGeneration: number,
	): Promise<void>;
	validateInputPreparation?: (
		plan: import("@bitovp/core").EncodingPlan,
	) => Promise<void>;
	captureIngestInput?: (
		request: import("../library/input-capture").CaptureIngestRequest,
	) => Promise<import("../library/input-capture").CapturedIngestInput | null>;
	journalResetEncoding?: ResetEncodingJournal;
	acknowledgeResetEntity?: (
		entityKey: string,
		ownerToken: string | null,
	) => Promise<void>;
	prisma: AppPrismaClient;
	revealBitmovinAccount(accountId: string): Promise<{
		resourceScopeVersion?: string;
		apiKey: string;
		tenantOrgId: string | null;
	}>;
	resolveCredential(credentialId: string): Promise<ResolvedCredential>;
	/**
	 * Can THIS worker score with the named VMAF model?
	 *
	 * REQUIRED, with `null` as the explicit opt-out — deleting the wiring is a
	 * compile error, not a silent regression. review-234 caught this guard
	 * dormant once already (it was a `validatePlan` option nobody passed), and
	 * then caught me claiming a wiring assertion that did not exist: removing
	 * the line from `index.ts` left 1048/1048 green. `index.ts` cannot be
	 * imported in tests (module side effects — `sdk-ops.stamp.test.ts` records
	 * why), so the type is the only structural guard available; it is the same
	 * cure review-228 B1 applied when `hasEncoding` vanished past 2,467 tests.
	 *
	 * `null` still means "no capability claim ⇒ no refusal" — an unknown must
	 * not manufacture one.
	 */
	vmafModelAvailable: ((model: string) => boolean) | null;
	makeSdk(args: {
		internalHevcV2?: InternalHevcV2;
		apiKey: string;
		tenantOrgId: string | null;
		bitmovinAccountId: string;
		/** : create-op idempotency stamp, threaded to the fetch layer
		 * (and its adoptWindow to sdk-ops' adopt-before-create). Structural
		 * subtype of CreateStamp — the #163 lesson says a NARROWER declaration
		    here lets a wiring silently drop a field, so keep it in lockstep. */
		stamp?: CreateStamp;
		startControl?: StartRetryControl;
		onVodEncodingCreateUnsent?: () => void;
		withholdProviderDetails?: true;
	}): SdkOps;
	sleep(ms: number): Promise<void>;
	pollIntervalMs: number;
	pollTimeoutMs: number;
	now(): string;
	/**
	 * VOD completion hook (P4): invoked once, AFTER the job is persisted
	 * FINISHED, with the already-parsed plan. The VMAF trigger lives here so
	 * the orchestrator stays Bitmovin-only — it creates+enqueues a VmafJob
	 * iff the plan requested VMAF or PSNR (idempotently). Best-effort: a throw is
	 * logged and swallowed so a VMAF-trigger failure never reverts a green
	 * encoding to ERROR (the encoding genuinely finished).
	 */
	onVodFinished?(args: {
		encodingJobId: string;
		owner?: MeasurementOwner;
		plan: ReturnType<typeof encodingPlanSchema.parse>;
	}): Promise<void>;
	/**
	 * Product-event emit . BEST-EFFORT at the emitter: it never
	 * throws, so terminal transitions below call it unguarded — a notify
	 * outage can drop notifications, never FAIL a job. (It is awaited, so a
	 * wedged Redis delays the transition by ioredis's timeout — bounded, and
	 * accepted; review-183 N3.)
	 */
	emitEvent?: EmitProductEvent;
	/**
	 * Webhook-driven early wake . Optional: absent ⇒
	 * plain fixed-interval sleep, byte-identical behaviour to before. The
	 * interest set is READ per sleep (a getter), because the encoding id
	 * only exists after CREATE_ENCODING runs.
	 */
	registerWebhooks?(
		target: { encodingJobId: string } | { liveChannelRunId: string },
	): Promise<void>;
	wakeSleep?(ms: number, interestedIds: () => string[]): Promise<void>;
	watchVodEncoding?(encodingId: string): WakeWatch;
};

/**
 * How long an attempt's lease survives WITHOUT A HEARTBEAT before another
 * worker may take the job .
 *
 * The VOD twin of `PROVISION_LEASE_MS` in live-processor.ts, and the same
 * correction applies: this is a STALENESS window, not a run budget. An
 * encoding can legitimately run for hours; the lease is renewed on every poll
 * tick (and every persist), so an alive worker holds it however long the
 * provider takes. This window only decides how long a DEAD worker's claim
 * lingers before a redelivery may proceed — and a redelivery arriving inside
 * it returns quietly rather than starting a second tree.
 */
export const ATTEMPT_LEASE_MS = ENCODING_ATTEMPT_LEASE_MS;

/**
 * The rows a delivery may take over: non-terminal, and either unclaimed or held by
 * an attempt that stopped renewing more than a lease window ago.
 *
 * ONE derivation, TWO callers (review-322 C2): the processor's claim at the top of
 * `process`, and `index.ts`'s BullMQ `failed` handler. The handler used to match
 * on status alone, so a doubly-stalled ORIGINAL delivery's belated `failed` event —
 * which BullMQ raises independently of whether a redelivery has since claimed the
 * lease and is running correctly — flipped the winner's row to ERROR, nulled its
 * lease out from under it, and on the unattended path stopped its real encoding at
 * the provider. A fresh lease now excludes the row from that handler the same way it
 * excludes it from a second delivery.
 */
export function claimableWhere(
	encodingJobId: string,
	statuses: ("QUEUED" | "RUNNING" | "AWAITING_QC")[],
	now: Date,
): {
	id: string;
	status: { in: ("QUEUED" | "RUNNING" | "AWAITING_QC")[] };
	OR: [{ attemptClaimedAt: null }, { attemptClaimedAt: { lt: Date } }];
} {
	return {
		id: encodingJobId,
		status: { in: statuses },
		...attemptLeaseAvailable(now),
	};
}

export { attemptLeaseAvailable };

/*
 * Two properties of the timestamp lease that are NOT attempt-scoped, written down
 * because review-322 found the first one as a live hole:
 *
 * - `null` is a SHARED sentinel. Every attempt that leaves the row (FINISHED, ERROR,
 *   QC_FAILED, the AWAITING_QC park) writes it, so "attemptClaimedAt is null" proves
 *   nobody holds the lease NOW — it does not prove that the attempt reading it was the
 *   one that released it. The one write this processor makes AFTER its own release
 *   (the ERROR write when the QC trigger fails after the park) therefore also CASes on
 *   `status: "AWAITING_QC"`: that status is the park's one-way door, and the continuation
 *   that takes the row out of it is the only other writer. A monotonic per-claim
 *   generation would make this structurally impossible; the timestamp keeps the
 *   staleness check free of owner bookkeeping, so the guard is the status instead.
 * - Renewal happens BETWEEN steps (`persist`) and on poll ticks, never inside one step's
 *   own SDK work. `CAPTURE_PER_TITLE_RESULTS` and `stopSiblingEncodings` are sequential
 *   provider round-trips that renew nothing for their duration; at a realistic ladder
 *   they sit far inside the window, and both are read-only or idempotent-stop, so an
 *   overrun costs the attempt its already-done work when its next `persist` loses the
 *   fence — never a second billable tree. Accepted, like #38's adoption residual.
 */

/**
 * Raised when this attempt's lease is taken by another worker.
 *
 * A SENTINEL, not a step failure, for the reason live-processor.ts records
 * about `ProvisionLeaseLostError`: a step failure means the job is broken —
 * mark ERROR, stop siblings, emit JOB_ERROR. Losing the lease means the job is
 * FINE, another attempt owns it, and every one of those actions would land on
 * the row the winner is mid-way through. It is also NOT rethrown out of
 * `process`: BullMQ's `failed` handler flips a QUEUED/RUNNING row to ERROR
 * with no ownership check, so a rethrow would have the LOSER mark the WINNER's
 * job broken.
 */
export class AttemptLeaseLostError extends Error {
	constructor(encodingJobId: string) {
		super(
			`encoding job ${encodingJobId}: attempt lease lost to another worker — stopping before this attempt writes over the owner's step log or creates a second encoding tree`,
		);
		this.name = "AttemptLeaseLostError";
	}
}

class StagingWriteOutcomeUnknown extends AttemptLeaseLostError {
	constructor(readonly encodingJobId: string) {
		super(encodingJobId);
	}
}

class JitCommitReadbackUnavailable extends Error {}

/** This attempt was refused before sending CREATE or START. Keep any prior dispatch evidence. */
class LocalGpuDisabledBeforeSend extends Error {
	constructor() {
		super("LOCAL_GPU_DISABLED");
	}
}

function completedStagingEncoding(entries: readonly StepLogEntry[]) {
	const wait = entries.at(-1);
	if (wait?.kind !== "AWAIT_ENCODING" || wait.status !== "DONE") return null;
	const response = wait.response;
	const encoding = entries.find(({ step }) => step === wait.refs.encodingId);
	if (
		entries.some(({ status }) => status !== "DONE") ||
		encoding?.kind !== "CREATE_ENCODING" ||
		!encoding.resourceId ||
		!response ||
		typeof response !== "object" ||
		!("status" in response) ||
		response.status !== "FINISHED"
	)
		throw new Error("Missing durable completion for File QC staging");
	return encoding.resourceId;
}

function isTemporaryAccountReadError(error: unknown): boolean {
	// Initialization errors use errorCode. Tenant-scoped reads can also fail
	// while opening or running the Prisma transaction that supplies RLS.
	const failure = error as {
		code?: string;
		errorCode?: string;
		meta?: { code?: unknown };
	} | null;
	const prismaCode = failure?.code ?? failure?.errorCode;
	if (prismaCode === "P2010") {
		// The RLS setup itself uses raw SQL. Keep pending cleanup during
		// connection, rollback, resource, and operator-level failures.
		const sqlState = failure?.meta?.code;
		return (
			typeof sqlState === "string" &&
			!["08P01", "40002", "57P04"].includes(sqlState) &&
			(/^(08|40|53|57)[A-Z0-9]{3}$/.test(sqlState) ||
				["25P03", "25P04", "55P03", "58030"].includes(sqlState))
		);
	}
	return [
		"P1001",
		"P1002",
		"P1008",
		"P1017",
		"P2024",
		"P2028",
		"P2034",
		"P2037",
	].includes(prismaCode ?? "");
}

export function createOrchestratorProcessor(deps: OrchestratorDeps) {
	const process = async function process(
		jobData: unknown,
		resetOwner: ResetOwnerState,
		queueJobId?: string,
	): Promise<{
		acknowledged: true;
		encodingJobId: string;
		status: string;
	}> {
		const payload = orchestratorJobSchema.parse(jobData);
		const { encodingJobId } = payload;
		resetOwner.entityKey = `encodingJob:${encodingJobId}`;
		const initial = await deps.prisma.encodingJob.findUnique({
			where: { id: encodingJobId },
			include: deliveryRelations,
		});
		if (!initial) {
			console.warn(`[orchestrator] job ${encodingJobId} not found — skipping`);
			return { acknowledged: true, encodingJobId, status: "MISSING" };
		}
		if (
			initial.status === "FINISHED" ||
			initial.status === "CANCELED" ||
			initial.status === "ERROR" ||
			initial.status === "QC_FAILED"
		) {
			// QC_FAILED is terminal for the PROCESSOR too: delivery-despite-
			// failure is PR4's audited override, never a redelivered queue job.
			return { acknowledged: true, encodingJobId, status: initial.status };
		}
		const delivery = resolveDelivery(initial, payload, queueJobId);
		const staleDelivery = {
			acknowledged: true as const,
			encodingJobId,
			status: "STALE_DELIVERY",
		};
		if (
			!delivery ||
			(delivery.generation !== undefined && initial.fileQcPublicationPhase)
		)
			return staleDelivery;
		const generation = delivery.generation;
		const observedGeneration = initial.queueGeneration;
		const boundAttempt =
			generation !== undefined || delivery.measurement !== undefined;
		const generationFence = !boundAttempt
			? {}
			: {
					queueGeneration: observedGeneration,
					watchContinuationId: delivery.measurement ?? null,
				};
		const releaseContinuation = delivery.measurement
			? { watchContinuationId: null }
			: {};
		const checkWatchSource =
			generation === undefined
				? undefined
				: async () => {
						if (initial.watchSourceDetached)
							throw new Error(
								"The original Watch Folder upload receipt was removed.",
							);
						if (!deps.validateWatchSourceForDelivery)
							throw new Error("Watch Folder source verification unavailable.");
						await deps.validateWatchSourceForDelivery(
							encodingJobId,
							generation,
						);
					};
		if (
			!deps.fileQcDelivery &&
			isFileQcDeliveryPhase(initial.fileQcPublicationPhase) &&
			(initial.fileQcPublicationPhase === "PROMOTING" ||
				!initial.cancelRequested)
		) {
			return {
				acknowledged: true,
				encodingJobId,
				status: initial.fileQcPublicationPhase,
			};
		}

		/*
		 * TAKE THE ATTEMPT LEASE, atomically — before any write, any SDK call
		 *
		 *
		 * Everything below this line used to run on the strength of a single
		 * read: the row was not terminal, so proceed. A worker whose BullMQ
		 * lock lapsed mid-provider-call (a Redis blip, a paused container, an
		 * event loop stalled past lockDuration) never learned it had been
		 * redelivered; the second worker read the same non-terminal row and
		 * ran the same steps. Both created at the provider, both wrote the
		 * step log, the last writer won, and `stop-remote-encodings` — which
		 * enumerates only RECORDED ids — could not stop the tree that lost.
		 *
		 * `updateMany` is the lock: exactly one caller matches and gets
		 * `count === 1`. A loser with a live lease returns LEASE_HELD so the
		 * queue handler defers redelivery without acknowledging the job. The lease
		 * EXPIRES rather than being released by name so a worker killed
		 * mid-attempt cannot wedge the job; an alive worker renews it on every
		 * poll tick and every persist (see `renewLease` / `persist`).
		 */
		let heldAt: Date | null;
		if (initial.fileQcPublicationPhase) {
			const claim = await claimFileQcPublicationAttemptForDelivery(
				deps.prisma,
				encodingJobId,
			);
			if (claim === "STAGING_HOLD")
				return { acknowledged: true, encodingJobId, status: "LEASE_LOST" };
			heldAt = claim;
		} else {
			const now = new Date(deps.now());
			const claimed = await deps.prisma.encodingJob.updateMany({
				where: {
					...claimableWhere(
						encodingJobId,
						["QUEUED", "RUNNING", "AWAITING_QC"],
						now,
					),
					...delivery.where,
					fileQcPublicationPhase: null,
				},
				// Take the continuation, its lease and its measurement in
				// the same write. A crash cannot leave a RUNNING parent without
				// the durable identity required to recover this exact attempt.
				data: {
					attemptClaimedAt: now,
					...delivery.consume,
					...(delivery.measurement && {
						status: "RUNNING" as const,
						watchContinuationId: delivery.measurement,
					}),
				},
			});
			heldAt = claimed.count ? now : null;
		}
		if (!heldAt) {
			// The row may have been deleted or become terminal after our first
			// read. Only actual contention on resumable work needs redelivery.
			const current = await deps.prisma.encodingJob.findUnique({
				where: { id: encodingJobId },
			});
			if (!current) {
				return { acknowledged: true, encodingJobId, status: "MISSING" };
			}
			// Stale deliveries acknowledge quietly. A contended lease in the same
			// generation still needs a delayed wake-up.
			if (current.queueGeneration !== observedGeneration) return staleDelivery;
			if (
				delivery.recovery &&
				!(await deps.prisma.encodingJob.findFirst({
					where: { id: encodingJobId, ...delivery.where },
					select: { id: true },
				}))
			)
				return staleDelivery;
			if (!["QUEUED", "RUNNING", "AWAITING_QC"].includes(current.status)) {
				return { acknowledged: true, encodingJobId, status: current.status };
			}
			console.warn(
				`[orchestrator] job ${encodingJobId}: attempt lease held by another worker — not starting a second attempt`,
			);
			return { acknowledged: true, encodingJobId, status: "LEASE_HELD" };
		}
		/**
		 * The value THIS attempt last wrote — the fencing token. Every write
		 * below is a compare-and-swap against it, so an attempt whose lease
		 * was taken cannot write: the comparison fails and it stops.
		 *
		 * `null` is itself a valid token: after a RELEASING write (park, terminal)
		 * this attempt may still need to write — a trigger that fails right after
		 * the park must be able to record ERROR — and `null` then means "released
		 * by me and unclaimed since". If a continuation has claimed in between,
		 * the comparison fails and the continuation's ownership wins. The first
		 * cut kept the old Date here after releasing, which refused exactly that
		 * ERROR write and turned a real trigger failure into a silent LEASE_LOST.
		 */
		resetOwner.ownerToken = heldAt.toISOString();
		/**
		 * RE-READ after winning (the live lease's own lesson, review of #182):
		 * the snapshot above predates the claim, and a cancel, an override or a
		 * retry may have rewritten the row in between.
		 */
		const claimedRow = await deps.prisma.encodingJob.findUnique({
			where: { id: encodingJobId },
		});
		if (!claimedRow) {
			return { acknowledged: true, encodingJobId, status: "MISSING" };
		}
		const row = claimedRow;
		const publicationPhase = row.fileQcPublicationPhase ?? null;
		if (
			row.queueGeneration !== observedGeneration ||
			(boundAttempt &&
				(row.watchContinuationId ?? null) !== (delivery.measurement ?? null)) ||
			((publicationPhase || boundAttempt) &&
				row.attemptClaimedAt?.getTime() !== heldAt.getTime())
		)
			return { acknowledged: true, encodingJobId, status: "LEASE_LOST" };
		const writeStagingAttempt = async (
			data: Prisma.EncodingJobUncheckedUpdateManyInput,
			guard: Prisma.EncodingJobWhereInput = {},
			release = false,
		) => {
			if (!heldAt) return false;
			const updated = await updateFileQcStagingAttempt(
				deps.prisma,
				{ id: encodingJobId, attemptClaimedAt: heldAt },
				{ data, guard, release },
			).catch(() => {
				// A committed write can retain the same millisecond lease token.
				// Stop this delivery before a failure-path write replaces its journal.
				throw new StagingWriteOutcomeUnknown(encodingJobId);
			});
			if (!updated) return false;
			heldAt = updated.attemptClaimedAt;
			if (heldAt) resetOwner.ownerToken = heldAt.toISOString();
			return true;
		};
		/**
		 * Renew on every poll tick, with the timestamp itself as the token. A
		 * bare "refresh" would be incoherent — with no owner, a worker whose
		 * lease had already gone stale would extend whoever took it. So the
		 * renewal only matches while `attemptClaimedAt` is still OUR value.
		 */
		const renewLease = async (
			data: Prisma.EncodingJobUncheckedUpdateManyInput = {},
		): Promise<boolean> => {
			if (publicationPhase === "ADMITTED") return writeStagingAttempt(data);
			const next = new Date(new Date(deps.now()).getTime());
			const { count } = await deps.prisma.encodingJob.updateMany({
				where: {
					id: encodingJobId,
					...generationFence,
					attemptClaimedAt: heldAt,
				},
				data: { ...data, attemptClaimedAt: next },
			});
			if (count === 0) {
				return false;
			}
			heldAt = next;
			resetOwner.ownerToken = next.toISOString();
			return true;
		};
		/**
		 * The ONE write funnel for this attempt, FENCED on the lease.
		 *
		 * `where` carries the token we last wrote; a count of zero means another
		 * attempt owns the row now and this one stops without writing. The write
		 * also RENEWS the lease — every persist is a heartbeat — except on a
		 * status that leaves the attempt (terminal, parked at AWAITING_QC,
		 * canceled), where it RELEASES the lease instead: a retry after ERROR,
		 * an override after QC_FAILED, or the QC continuation after AWAITING_QC
		 * must be able to claim at once rather than wait out a window that was
		 * never protecting anything.
		 *
		 * Also bumps the denormalized list-view progress column in the SAME
		 * write (the orchestrator is the single writer of stepLog). The list API
		 * can't select stepLog (perf contract), so it reads doneSteps instead.
		 */
		/**
		 * The fenced write, returning whether it landed. `guard` narrows the fence
		 * beyond the lease token for the one call site whose token is the shared
		 * `null` sentinel (see the note above `claimableWhere`).
		 */
		let pendingJitCommit:
			| {
					fields: { plan: Prisma.InputJsonValue; totalSteps: number };
					receiptId: string;
			  }
			| undefined;
		const persistIf = async (
			id: string,
			stepEntries: StepLogEntry[],
			extra: Record<string, unknown> = {},
			guard: Prisma.EncodingJobWhereInput = {},
		): Promise<boolean> => {
			const doneSteps = stepEntries.reduce(
				(count, entry) => (entry.status === "DONE" ? count + 1 : count),
				0,
			);
			const leaving = extra.status !== undefined && extra.status !== "RUNNING";
			const originalLease = heldAt;
			const pending = pendingJitCommit;
			const data = {
				stepLog: stepEntries as unknown as Prisma.InputJsonValue,
				doneSteps,
				...extra,
				// Preserve the plan and progress count with the rewritten log.
				...pending?.fields,
			};
			if (publicationPhase === "ADMITTED")
				return writeStagingAttempt(data, guard, leaving);
			const next = new Date(deps.now());
			// Recovery must be able to distinguish a write that landed from its
			// previous lease, even when both times came from the same clock tick.
			if (pending && !leaving && originalLease && next <= originalLease)
				next.setTime(originalLease.getTime() + 1);
			const update = {
				where: {
					id,
					...generationFence,
					attemptClaimedAt: originalLease,
					...guard,
				},
				data: {
					...data,
					...(leaving && releaseContinuation),
					// Derive the completion stamp in the same write as FINISHED.
					...(extra.status === "FINISHED" ? { finishedAt: deps.now() } : {}),
					attemptClaimedAt: leaving ? null : next,
				},
			} satisfies Prisma.EncodingJobUpdateManyArgs;
			// A lost trigger reply can leave COMMIT in flight. Wait for that
			// insert before using the absence of a report to fail the parked gate.
			const write =
				guard.status === "AWAITING_QC"
					? withLockedMeasurementParent(deps.prisma, id, (tx) =>
							tx.encodingJob.updateMany(update),
						)
					: deps.prisma.encodingJob.updateMany(update);
			const { count } = await write.catch(async (error: unknown) => {
				if (!pending || leaving) throw error;
				const current = await deps.prisma.encodingJob
					.findUnique({
						where: { id },
						select: {
							status: true,
							queueGeneration: true,
							watchContinuationId: true,
							attemptClaimedAt: true,
							plan: true,
							totalSteps: true,
							stepLog: true,
							doneSteps: true,
						},
					})
					.catch(() => {
						throw new JitCommitReadbackUnavailable();
					});
				if (
					current?.status !== "RUNNING" ||
					(boundAttempt &&
						(current.queueGeneration !== observedGeneration ||
							(current.watchContinuationId ?? null) !==
								(delivery.measurement ?? null)))
				)
					throw new AttemptLeaseLostError(id);
				const leaseTime = current.attemptClaimedAt?.getTime();
				if (leaseTime === next.getTime()) {
					// The rewritten START log includes this write's opaque receipt.
					// Require the full plan/progress and matching lease before resuming.
					const snapshot = {
						plan: current.plan,
						totalSteps: current.totalSteps,
						stepLog: current.stepLog,
						doneSteps: current.doneSteps,
					};
					const expected = {
						...pending.fields,
						stepLog: stepEntries,
						doneSteps,
					};
					if (
						verificationRequestSha256(snapshot) ===
						verificationRequestSha256(expected)
					)
						return { count: 1 };
					throw new JitCommitReadbackUnavailable();
				}
				// The previous lease can still be visible while COMMIT finishes
				// after a lost reply. Keep delivery scheduled in that case.
				if (originalLease && leaseTime === originalLease.getTime())
					throw new JitCommitReadbackUnavailable();
				throw new AttemptLeaseLostError(id);
			});
			if (count === 0) {
				return false;
			}
			pendingJitCommit = undefined;
			heldAt = leaving ? null : next;
			if (!leaving) resetOwner.ownerToken = next.toISOString();
			return true;
		};
		const persist = async (
			id: string,
			stepEntries: StepLogEntry[],
			extra: Record<string, unknown> = {},
		): Promise<void> => {
			if (!(await persistIf(id, stepEntries, extra))) {
				throw new AttemptLeaseLostError(id);
			}
		};

		const deferManifestStop = async (error: string) => {
			// Recovery is already authorized by the saved block or accepted Cancel.
			// Release this delivery without rewriting its durable attempt journal.
			const { count } = await deps.prisma.encodingJob.updateMany({
				where: {
					id: encodingJobId,
					...generationFence,
					attemptClaimedAt: heldAt,
				},
				data: {
					status: "RUNNING",
					error,
					attemptClaimedAt: null,
					...releaseContinuation,
				},
			});
			if (count > 0) heldAt = null;
			return {
				acknowledged: true as const,
				encodingJobId,
				status: count > 0 ? "MANIFEST_STOP_PENDING" : "LEASE_LOST",
			};
		};

		const publicationResult = (status: string) => ({
			acknowledged: true as const,
			encodingJobId,
			status,
		});
		const cancelStagedPublication = async () => {
			if (!heldAt) return publicationResult("LEASE_LOST");
			const canceled =
				publicationPhase === "ADMITTED"
					? await writeStagingAttempt(
							{
								status: "CANCELED",
								fileQcPublicationPhase: "CANCELED",
								error: null,
							},
							{ cancelRequested: true },
							true,
						)
					: (
							await updateFileQcPublicationAttempt(
								deps.prisma,
								{ id: encodingJobId, attemptClaimedAt: heldAt },
								"PARK",
							)
						)?.phase === "CANCELED";
			if (!canceled) return publicationResult("LEASE_LOST");
			heldAt = null;
			await deps.emitEvent?.({
				kind: "JOB_CANCELED",
				jobId: encodingJobId,
				name: row.name,
				labels: row.labels,
				path: `/vod/jobs/${encodingJobId}`,
			});
			return publicationResult("CANCELED");
		};
		if (publicationPhase && publicationPhase !== "ADMITTED") {
			if (publicationPhase === "AWAITING_FILE_QC" && row.cancelRequested)
				return cancelStagedPublication();
			if (
				isFileQcDeliveryPhase(publicationPhase) &&
				deps.fileQcDelivery &&
				heldAt
			) {
				const { status, event } = await runFileQcDeliveryAttempt({
					prisma: deps.prisma,
					lease: { id: encodingJobId, attemptClaimedAt: heldAt },
					deliver: deps.fileQcDelivery,
					onRenewed: (at) => {
						resetOwner.ownerToken = at.toISOString();
					},
				});
				if (event) {
					await deps
						.emitEvent?.({
							kind: event,
							jobId: encodingJobId,
							name: row.name,
							labels: row.labels,
							path: `/vod/jobs/${encodingJobId}`,
						})
						.catch(() => {
							console.warn(
								`[orchestrator] job ${encodingJobId}: ${event} notification failed`,
							);
						});
				}
				return publicationResult(status);
			}
			const { count } = await deps.prisma.encodingJob.updateMany({
				where: {
					id: encodingJobId,
					attemptClaimedAt: heldAt,
					fileQcPublicationPhase: publicationPhase,
				},
				data: { attemptClaimedAt: null },
			});
			return publicationResult(count ? publicationPhase : "LEASE_LOST");
		}
		const deferStagedPublication = async (providerEncodingId: string) => {
			if (!heldAt) return publicationResult("LEASE_LOST");
			const current = await deps.prisma.encodingJob
				.findUnique({ where: { id: encodingJobId } })
				.catch(() => undefined);
			if (current === undefined) return publicationResult("LEASE_HELD");
			if (
				current?.fileQcPublicationPhase === "AWAITING_FILE_QC" ||
				current?.fileQcPublicationPhase === "PROMOTING"
			)
				return publicationResult(current.fileQcPublicationPhase);
			if (current?.attemptClaimedAt?.getTime() !== heldAt.getTime())
				return publicationResult("LEASE_LOST");
			if (current.cancelRequested) return cancelStagedPublication();
			const released = await writeStagingAttempt(
				{ error: "Waiting to verify the private File QC staging object." },
				{ bitmovinEncodingId: providerEncodingId, cancelRequested: false },
				true,
			);
			if (!released) return cancelStagedPublication();
			return publicationResult("FILE_QC_STAGING_PENDING");
		};
		const parkStagedPublication = async (
			qualified: QualifiedFileQcStaging,
			providerEncodingId: string,
			expectedOwner: string,
		) => {
			if (!heldAt) return publicationResult("LEASE_LOST");
			try {
				const current = await deps.prisma.encodingJob.findUnique({
					where: { id: encodingJobId },
				});
				if (
					current?.fileQcPublicationPhase !== "ADMITTED" ||
					current.bitmovinEncodingId !== providerEncodingId ||
					current.attemptClaimedAt?.getTime() !== heldAt.getTime()
				)
					return publicationResult("LEASE_LOST");
				if (current.cancelRequested) return cancelStagedPublication();
				const staged = await qualified.readStagedObject(providerEncodingId);
				const version =
					staged && parseFileQcSourceIdentity(staged.stagingIdentity);
				if (
					staged?.bucketOwnerAccountId === expectedOwner &&
					version &&
					version.etag &&
					version.versionId &&
					version.versionId !== "null" &&
					!version.generation &&
					version.size > 0
				) {
					if (version.size > MAX_VOD_INPUT_PREPARATION_BYTES)
						throw new ObjectCreateSizeLimitError();
					if (
						await createAndPinFileQcPublicationReport(
							deps.prisma,
							{ id: encodingJobId, attemptClaimedAt: heldAt },
							{ stagingIdentity: version, bucketOwnerAccountId: expectedOwner },
						)
					) {
						heldAt = null;
						return publicationResult("AWAITING_FILE_QC");
					}
				}
			} catch (error) {
				if (error instanceof ObjectCreateSizeLimitError) {
					const blocked = await writeStagingAttempt(
						{
							status: "QC_FAILED",
							fileQcPublicationPhase: "BLOCKED",
							error: "The staged MP4 exceeds the File QC delivery size limit.",
						},
						{ bitmovinEncodingId: providerEncodingId, cancelRequested: false },
						true,
					);
					if (blocked) return publicationResult("QC_FAILED");
				}
				// A lost database response can already have parked the job.
				// Reconcile under the retained attempt and never write after a release.
			}
			return deferStagedPublication(providerEncodingId);
		};

		if (row.status === "AWAITING_QC" && !publicationPhase) {
			// Direct, unversioned generation-zero calls only. Queue wakes
			// already changed status in the lease claim above. The claim SERIALIZES
			// deliveries that arrive while the row is parked: whichever loses
			// this CAS returns without touching the step log. It is a claim,
			// not a lease (review-201 I1) — a delivery that arrives AFTER the
			// winner flipped to RUNNING never enters this block and resumes
			// like any stalled-redelivery would, which is the codebase's
			// pre-existing accepted stall risk, not a new invariant: top-level
			// manifest creates dedupe through 's stamp + adopt
			// window, unstamped manifest CHILDREN (DASH periods/HLS media —
			// their SDK models lack customData) can duplicate inside an
			// adopted manifest. Ledger row 86 records that residual; the
			// per-measurement continuation ids (review-201 I2) keep routine
			// operation to one wake per verdict.
			const claim = await deps.prisma.encodingJob.updateMany({
				where: {
					id: encodingJobId,
					...generationFence,
					attemptClaimedAt: heldAt,
					status: "AWAITING_QC",
				},
				data: { status: "RUNNING" },
			});
			if (claim.count === 0) {
				// The row left AWAITING_QC between the re-read and this CAS — a
				// window the lease narrows to a few milliseconds but cannot close.
				// Whoever moved it owns the work; RELEASE the lease we just took so
				// they (or a retry) are not locked out for a full window.
				await deps.prisma.encodingJob.updateMany({
					where: {
						id: encodingJobId,
						...generationFence,
						attemptClaimedAt: heldAt,
					},
					data: { attemptClaimedAt: null },
				});
				return { acknowledged: true, encodingJobId, status: "CLAIMED" };
			}
			row.status = "RUNNING";
		}

		// Failures before the first step (corrupt plan, deleted account,
		// MASTER_KEY problems) must not strand the row in QUEUED — retry
		// only accepts ERROR.
		let plan: ReturnType<typeof encodingPlanSchema.parse>;
		let entries: ReturnType<typeof stepLogSchema.parse>;
		let resolveCredential = deps.resolveCredential;
		let checkOutputs: ReturnType<typeof vodOutputCheck>;
		let outputProvisioningChecked = false;
		let checkIntake: ((beforeStart: boolean) => Promise<void>) | undefined;
		let checkCloudTimeline: (() => Promise<void>) | undefined;
		let stagedPublication:
			| { io: QualifiedFileQcStaging; ownerAccountId: string }
			| undefined;
		let sdk: SdkOps;
		// : which step is executing, for the create-op stamp. Cleared on
		// BOTH exits of executeStep (the DONE path and the catch), so poll,
		// finalize, cancel and sibling-stop traffic all run with no stamp.
		let stampStep: string | undefined;
		// The adoption window is true only while a step that a previous
		// attempt left RUNNING re-executes. Same lifecycle as stampStep — the two
		// move in lockstep at all three sites (set, success-clear, catch-clear).
		let stampAdopt = false;
		let activeEntry: StepLogEntry | undefined;
		let isVerificationRun = false;
		let accountId: string;
		let resourceAccount: StepLogEntry["resourceAccount"];
		let cancelAtSetup = row.cancelRequested === true;
		let retiredStartError: string | undefined;
		for (;;) {
			try {
				// Stopping an admitted job uses its recorded provider IDs. Historical
				// HDR source declarations are never executed on this cancellation path.
				const stored = row.plan;
				entries = stepLogSchema.parse(row.stepLog);
				const deliveryBlocked = entries.some(
					(entry) => entry.roleDeliveryBlocked,
				);
				const cleanupOnly = cancelAtSetup || deliveryBlocked;
				const recovery = readStoredVodPlan(
					cancelAtSetup &&
						stored &&
						typeof stored === "object" &&
						!Array.isArray(stored)
						? { ...stored, hdr10PlusStreams: [] }
						: stored,
					entries,
					cleanupOnly,
				);
				plan = recovery.plan;
				retiredStartError = recovery.startError;
				resetOwner.entries = entries;
				// No cloud resources have been provisioned. Previously dispatched work
				// must still reach reconciliation, monitoring and cancellation.
				if (
					!cleanupOnly &&
					!row.bitmovinEncodingId &&
					planLocalGpuDisabledIssue(plan, isLocalGpuEnabled()) &&
					!entries.some(
						(e) =>
							(e.kind === "CREATE_ENCODING" || e.kind === "START_ENCODING") &&
							(e.status !== "PENDING" ||
								e.startedAt !== undefined ||
								e.resourceId),
					)
				)
					throw new LocalGpuDisabledBeforeSend();
				const manifestStopPending =
					deliveryBlocked ||
					(cancelAtSetup &&
						recordedRoleManifests(entries, vodOutputKinds(plan.outputs)).some(
							({ entry, attempted }) => attempted && entry.resourceId,
						));
				const retired = retiredProvisioningError(entries);
				if (!cleanupOnly && retired) throw new Error(retired);
				if (publicationPhase === "ADMITTED") {
					const driver = deps.fileQcStaging;
					const parsed = fileQcPublicationAdmissionSchema.safeParse(
						row.fileQcPublicationContext,
					);
					if (
						!parsed.success ||
						deliveryBlocked ||
						row.qcOverriddenAt ||
						(row.status !== "QUEUED" && row.status !== "RUNNING") ||
						plan.qc?.fileQc?.onFail !== "BLOCK_PUBLISH" ||
						!plan.qc.fileQc.compareWithSource ||
						!plan.bitmovin.accountId ||
						plan.bitmovin.accountId !== row.bitmovinAccountId
					)
						throw new Error(FILE_QC_UNAVAILABLE_MESSAGE);
					const admission = {
						...parsed.data,
						profileSnapshot: parseFileQcProfileSnapshot(
							parsed.data.profileSnapshot,
						),
					};
					const { staging, destination, referenceTarget } = admission;
					const organizationId = row.organizationId;
					const [sourceInput] = plan.inputs;
					if (
						![staging.orgId, destination.orgId, referenceTarget.orgId].every(
							(id) => id === organizationId,
						) ||
						staging.object.namespaceId !== "s3:aws" ||
						referenceTarget.namespaceId !== "s3:aws" ||
						sourceInput?.kind !== "S3" ||
						sourceInput.credentialId !== referenceTarget.credentialId ||
						sourceInput.bucket !== referenceTarget.bucket ||
						plan.ingest[0]?.inputPath.replace(/^\//u, "") !==
							referenceTarget.key ||
						admission.presetRevision !== row.presetRevision
					)
						throw new Error(FILE_QC_UNAVAILABLE_MESSAGE);
					entries = verifyFileQcStagingStepLog(
						plan,
						{
							credentialId: staging.credentialId,
							bucket: staging.object.bucket,
							objectKey: staging.object.key,
						},
						row.stepLog,
					);
					resetOwner.entries = entries;
					const completedEncoding = completedStagingEncoding(entries);
					if (completedEncoding && completedEncoding !== row.bitmovinEncodingId)
						throw new Error(
							"File QC staged encoding does not match the retained provider ID",
						);
					if (
						cancelAtSetup &&
						(completedEncoding ||
							!entries.some(
								(entry) =>
									entry.kind === "CREATE_ENCODING" &&
									(entry.startedAt || entry.resourceId),
							))
					)
						return cancelStagedPublication();
					if (!cleanupOnly) {
						if (!driver) throw new Error(FILE_QC_UNAVAILABLE_MESSAGE);
						const qualified = await driver
							.qualify({
								encodingJobId,
								organizationId: row.organizationId,
								plan: structuredClone(plan),
								admission: structuredClone(admission),
								entries: structuredClone(entries),
								providerEncodingId: row.bitmovinEncodingId,
							})
							.catch(() => null);
						if (!qualified) {
							if (completedEncoding)
								return deferStagedPublication(completedEncoding);
							throw new Error(FILE_QC_UNAVAILABLE_MESSAGE);
						}
						if (completedEncoding)
							return parkStagedPublication(
								qualified,
								completedEncoding,
								admission.stagingOwnerAccountId,
							);
						stagedPublication = {
							io: qualified,
							ownerAccountId: admission.stagingOwnerAccountId,
						};
						resolveCredential = async (id) => {
							if (
								id !== staging.credentialId &&
								id !== referenceTarget.credentialId
							)
								throw new Error("Unqualified credential in File QC staging");
							const qualifiedCredential = await qualified.resolveCredential(id);
							const { provider, config } = qualifiedCredential;
							if (
								provider !== "AWS_S3" ||
								fileQcStorageNamespace({ provider, config }) !== "s3:aws"
							)
								throw new Error(
									"File QC staging requires its qualified native S3 credential",
								);
							return qualifiedCredential;
						};
					}
				} else if (!cleanupOnly && planRequestsFileQc(plan.qc))
					throw new Error(FILE_QC_UNAVAILABLE_MESSAGE);
				if (!cleanupOnly && !stagedPublication) {
					if (plan.intakeQc) {
						verifyIntakeQcJournal(plan, entries);
						checkIntake = (beforeStart) =>
							verifyEncodingIntake({
								prisma: deps.prisma,
								resolveCredential: deps.resolveCredential,
								organizationId: row.organizationId,
								jobId: encodingJobId,
								plan,
								entries,
								beforeStart,
							});
					}
					// The cloud graph references live object paths. Check their current
					// identities again at each send, including after SDK retry backoff.
					if (plan.inputTimelinePreparation?.mode === "CLOUD_CONCATENATION") {
						checkCloudTimeline = async () => {
							if (!deps.validateInputPreparation)
								throw new Error("INPUT_PREPARATION_VALIDATOR_REQUIRED");
							await deps.validateInputPreparation(plan);
						};
					}
					// A crashed START can already be running. Reconcile its remote
					// status first. Validate fresh work before provisioning and again
					// immediately before a real START, including SDK retries.
					if (
						(checkWatchSource || checkIntake || checkCloudTimeline) &&
						entries.some(
							(entry) =>
								entry.kind === "START_ENCODING" &&
								entry.status === "PENDING" &&
								!entry.startedAt,
						)
					) {
						await checkWatchSource?.();
						await checkIntake?.(false);
						await checkCloudTimeline?.();
					}
					checkOutputs = vodOutputCheck(plan, entries, deps.resolveCredential);
					if (checkOutputs && needsVodOutputSetupCheck(entries)) {
						resolveCredential = await checkOutputs();
						outputProvisioningChecked = true;
					}
					resolveCredential = await preflightAzureEncoderCredentials(
						entries,
						resolveCredential,
					);
				}
				// Cleanup uses saved provider resources. Source receipts and scoring
				// capability can change without invalidating their recorded owner.
				if (
					!cleanupOnly &&
					((plan.inputTimelinePreparation && !checkCloudTimeline) ||
						(!row.bitmovinEncodingId &&
							plan.renditions.some((r) => r.codec === "AUDIO_PASSTHROUGH")))
				) {
					if (!deps.validateInputPreparation)
						throw new Error("INPUT_PREPARATION_VALIDATOR_REQUIRED");
					await deps.validateInputPreparation(plan);
				}
				const verification = verificationCreateIdentity(
					row.verificationKey,
					row.verificationRequestSha256,
				);
				isVerificationRun = verification !== undefined;
				const resolvedAccountId =
					cancelAtSetup && plan.internal?.hevcV2 && row.bitmovinAccountId
						? row.bitmovinAccountId
						: (plan.bitmovin.accountId ?? row.bitmovinAccountId);
				if (!resolvedAccountId) {
					throw new Error("Plan carries no Bitmovin account id");
				}
				if (
					manifestStopPending &&
					row.bitmovinAccountId &&
					row.bitmovinAccountId !== resolvedAccountId
				) {
					throw new Error(
						"The recorded Bitmovin account is required for manifest stop",
					);
				}
				if (!cleanupOnly) {
					const invalidHdr = checkHdr10PlusPlan(plan).find(
						(i) => i.level === "error",
					);
					if (invalidHdr) throw new Error(invalidHdr.message);
					if (checkInternalHevcV2Plan(plan).length)
						throw new Error("Invalid internal HEVCv2 persisted plan");
					if (plan.internal?.hevcV2) {
						assertInternalHevcV2Access(resolvedAccountId, plan.internal.hevcV2);
						if (
							row.bitmovinAccountId &&
							row.bitmovinAccountId !== resolvedAccountId
						)
							throw new Error("Invalid internal HEVCv2 persisted plan/account");
						if (!internalHevcV2StepsMatch(plan, entries))
							throw new Error(
								"Internal HEVCv2 persisted steps do not match the plan",
							);
					} else if (
						entries.some(
							(entry) =>
								entry.payload.internalHevcV2 !== undefined ||
								entry.payload.bcfVersion !== undefined ||
								entry.payload.encodingMode === "SMART_PASS",
						)
					) {
						throw new Error(
							"Internal HEVCv2 step requires the enabled plan profile",
						);
					}
				}
				accountId = resolvedAccountId;
				resetOwner.accountId = accountId;
				/**
				 * Refuse an unusable VMAF model HERE — before the first Bitmovin
				 * resource exists, so the refusal costs nothing.
				 *
				 * review-234 I1: the same check was added to `validatePlan` as an
				 * option and then never wired, so the protection existed only in
				 * its own tests. This site needs no plumbing: the worker IS the
				 * process that will score, `deps.vmafModelAvailable` is its real
				 * capability, and a plan whose model resolves to neither a
				 * built-in nor a bundled file would otherwise fail after the
				 * encode had finished and every QC mirror had been downloaded.
				 * Undefined capability ⇒ no refusal (the same rule as the
				 * validator: an unknown must not manufacture one).
				 */
				if (
					!cleanupOnly &&
					(plan.qc?.vmaf || plan.qc?.psnr) &&
					deps.vmafModelAvailable !== null
				) {
					const model = plan.qc.model;
					if (!deps.vmafModelAvailable(model)) {
						throw new Error(unresolvableModelMessage(model, undefined));
					}
				}
				let account: Awaited<
					ReturnType<OrchestratorDeps["revealBitmovinAccount"]>
				>;
				try {
					account = await deps.revealBitmovinAccount(accountId);
				} catch (error) {
					if (!manifestStopPending || !isTemporaryAccountReadError(error))
						throw error;
					// A failed release must leave the saved cleanup recoverable under
					// its old lease. Return the promise outside setup's terminal catch.
					return deferManifestStop(
						"Waiting to access the recorded Bitmovin account for manifest stop.",
					);
				}
				resourceAccount = account.resourceScopeVersion
					? { id: accountId, version: account.resourceScopeVersion }
					: undefined;
				sdk = deps.makeSdk({
					...(!isVerificationRun && {
						onVodEncodingCreateUnsent: () => {
							if (activeEntry?.kind === "CREATE_ENCODING")
								activeEntry.response = { providerCreateNotDispatched: true };
						},
					}),
					...(!cleanupOnly && plan.internal?.hevcV2
						? { internalHevcV2: plan.internal.hevcV2 }
						: {}),
					// GLOBAL External IDs are provider-managed and never enter our
					// journal. Detect role storage again when resuming a persisted job.
					...(plan.inputs.some((input) => input.kind === "S3_ROLE_BASED") ||
					plan.outputs.some((output) => output.kind === "S3_ROLE_BASED") ||
					entries.some(
						(entry) =>
							entry.kind === "CREATE_INPUT_S3_ROLE_BASED" ||
							entry.kind === "CREATE_OUTPUT_S3_ROLE_BASED",
					)
						? { withholdProviderDetails: true }
						: {}),
					startControl: {
						check: async (attempted) => {
							if (!(await renewLease()))
								throw new AttemptLeaseLostError(encodingJobId);
							if (await checkCancel())
								throw new CancelRequested(stampStep ?? "start", !attempted);
						},
						...((checkOutputs ||
							checkWatchSource ||
							checkIntake ||
							checkCloudTimeline) && {
							// The executor checks the first send. An SDK retry may follow
							// a long backoff and its own CREATED status reconciliation.
							beforeSend: async (attempted: boolean) => {
								if (attempted) await beforeOutputDispatch(true);
							},
						}),
						...(stagedPublication && {
							beforeSend: async (attempted) => {
								if (!heldAt) throw new AttemptLeaseLostError(encodingJobId);
								const authorization = await authorizeFileQcStageStart(
									deps.prisma,
									{ id: encodingJobId, attemptClaimedAt: heldAt },
								);
								switch (authorization) {
									case "AUTHORIZED":
										return;
									case "CANCELED":
										throw new CancelRequested(stampStep ?? "start", !attempted);
									case "QC_FAILED":
										throw new Error(
											"File QC input evidence no longer passes. Check the input again.",
										);
									case "INACTIVE":
										throw new Error(
											"Organization is inactive; starting File QC staging was suppressed.",
										);
									case "LEASE_LOST":
										throw new AttemptLeaseLostError(encodingJobId);
								}
							},
						}),
						sleep: deps.sleep,
					},
					apiKey: account.apiKey,
					tenantOrgId: account.tenantOrgId,
					bitmovinAccountId: accountId,
					// The step slot the stamping fetch reads at call time .
					// Set around executeStep below; per-job instance, so no cross-job race.
					stamp: {
						jobId: encodingJobId,
						currentStep: () => stampStep,
						adoptWindow: () => stampAdopt,
						roleStorageCreateJournal: () => {
							const entry = activeEntry;
							if (
								entry?.kind !== "CREATE_INPUT_S3_ROLE_BASED" &&
								entry?.kind !== "CREATE_OUTPUT_S3_ROLE_BASED"
							)
								return;
							const pending = entry.roleStorageCreate;
							if (
								pending &&
								(pending.accountId !== accountId ||
									pending.scopeVersion !== resourceAccount?.version)
							)
								throw new Error(
									"The original Bitmovin account is required to resolve the role storage create",
								);
							const record = async (
								next: StepLogEntry["roleStorageCreate"],
							) => {
								const previous = entry.roleStorageCreate;
								entry.roleStorageCreate = next;
								try {
									await persist(encodingJobId, entries);
								} catch (error) {
									entry.roleStorageCreate = previous;
									throw error;
								}
							};
							return {
								current: () => entry.roleStorageCreate,
								reserve: async () => {
									if (entry.roleStorageCreate)
										throw new Error(
											"The previous S3 role storage create is unresolved",
										);
									if (await checkCancel())
										throw new CancelRequested(entry.step, true);
									const id = randomUUID();
									const receipt = {
										id,
										accountId,
										scopeVersion: resourceAccount?.version,
										lookupName: `bitovp-role-${id}`,
									};
									await record(receipt);
									return receipt;
								},
								release: () => record(undefined),
							};
						},
						...(verification
							? {
									verification,
									onEncodingCreated: async (
										providerId: string,
										source: "created" | "adopted",
									) => {
										if (
											activeEntry?.kind !== "CREATE_ENCODING" ||
											activeEntry.status !== "RUNNING"
										) {
											throw new Error(
												"VERIFICATION_PROVIDER_ID_WITHOUT_ACTIVE_CREATE_STEP",
											);
										}
										activeEntry.resourceId = providerId;
										activeEntry.response = redactSecrets({
											providerId,
											source,
											durability: "PROVIDER_ID_PERSISTED",
										});
										try {
											await persist(encodingJobId, entries, {
												...(activeEntry.step === soleEncodingStepId(entries)
													? {
															bitmovinEncodingId: providerId,
															// rev431: the pointer is (re)written for an encoding
															// about to run — no confirmation can stand for it.
															encoderStoppedConfirmedFor: null,
														}
													: {}),
											});
										} catch (err) {
											if (err instanceof AttemptLeaseLostError) {
												return "OWNERSHIP_LOST" as const;
											}
											if ((err as { code?: unknown })?.code === "P1001") {
												throw new VerificationProviderIdDefinitelyNotPersistedError(
													err,
												);
											}
											throw err;
										}
										return "PERSISTED" as const;
									},
								}
							: {}),
					},
				});
				resetOwner.sdk = sdk;
				break;
			} catch (err) {
				const message = publicStorageDiagnostic(
					redactSecrets(err instanceof Error ? err.message : "setup failed"),
				);
				// Fenced and RELEASED like every other leaving write: a retry after
				// this ERROR must be able to claim immediately.
				const guard = { cancelRequested: cancelAtSetup };
				const failed =
					publicationPhase === "ADMITTED"
						? await writeStagingAttempt(
								{
									status: "ERROR",
									fileQcPublicationPhase: "BLOCKED",
									error: message,
								},
								guard,
								true,
							)
						: (
								await deps.prisma.encodingJob.updateMany({
									where: {
										id: encodingJobId,
										...generationFence,
										attemptClaimedAt: heldAt,
										...guard,
									},
									data: {
										status: "ERROR",
										error: message,
										attemptClaimedAt: null,
										...releaseContinuation,
									},
								})
							).count > 0;
				if (!failed) {
					// A successful cancel and a setup failure compete for the same
					// row. Retain this lease and make one cancellation-only pass when
					// the operator won. A displaced worker must perform no provider I/O.
					if (!cancelAtSetup && (await renewLease())) {
						cancelAtSetup = true;
						continue;
					}
					throw new AttemptLeaseLostError(encodingJobId);
				}
				heldAt = null;
				await deps.emitEvent?.({
					kind: "JOB_ERROR",
					jobId: encodingJobId,
					name: row.name,
					labels: row.labels,
					error: message,
					path: `/vod/jobs/${encodingJobId}`,
				});
				if (err instanceof Error && message !== err.message)
					throw new Error(message);
				throw err;
			}
		}

		// Resolve already-created resource ids from DONE entries up front: the
		// cancel finalize needs them (to stop the encoding) and so does the step
		// loop. Built BEFORE the RUNNING transition so a loop-top cancel can run
		// finalize without flipping the job to RUNNING first.
		const ids = new Map<string, string>();
		const outputKinds = vodOutputKinds(plan.outputs);
		const azureOutputs = azureSupplementStorageKeys(plan);
		let checkedSupplementStorage = false;
		// Hoisted: the answer cannot change during the run, and computing it per
		// step made this O(n^2) over the step log (review nit).
		const soleStep = soleEncodingStepId(entries);

		for (const entry of entries) {
			if (entry.kind === "CREATE_OUTPUT_SFTP")
				outputKinds.set(entry.step, "SFTP");
			if (entry.kind === "CREATE_OUTPUT_S3_ROLE_BASED") {
				outputKinds.set(entry.step, "S3_ROLE_BASED");
			}
			if (entry.status === "DONE" && entry.resourceId) {
				ids.set(entry.step, entry.resourceId);
			}
		}

		// A resumed POST_ENCODING run can still write a manifest even after
		// the encoder has finished. Check both its primary output and mirrors.
		const retiredManifests = new Set(
			entries
				.filter(
					({ kind, refs }) =>
						kind.startsWith("CREATE_MANIFEST_") &&
						[refs.outputId, refs.mirrorOutputIds]
							.flat()
							.some(
								(ref) =>
									typeof ref === "string" && outputKinds.get(ref) === "SFTP",
							),
				)
				.map(({ step }) => step),
		);
		const retiredManifestStart = (entry: StepLogEntry) =>
			entry.kind.startsWith("START_MANIFEST_") &&
			typeof entry.refs.manifestId === "string" &&
			retiredManifests.has(entry.refs.manifestId);
		const retiredOutputMessage =
			"SFTP output is no longer supported. Select a different output.";

		// Cooperative cancel , re-read from the DB each loop so a
		// crash+resume re-honors it idempotently. The row loaded above may be
		// stale by the time a step finishes, so we re-query the flag rather than
		// trust the initial snapshot.
		const checkCancel = async (): Promise<boolean> => {
			const fresh = await deps.prisma.encodingJob.findUnique({
				where: { id: encodingJobId },
				select: { cancelRequested: true },
			});
			if (fresh === null) {
				return true;
			}
			return fresh.cancelRequested === true;
		};
		const beforeOutputDispatch = async (attempted: boolean) => {
			if (activeEntry && retiredManifestStart(activeEntry))
				throw new Error(retiredOutputMessage);
			if (activeEntry?.kind === "START_ENCODING" && retiredStartError)
				throw new Error(retiredStartError);
			await checkOutputs?.();
			if (activeEntry?.kind === "START_ENCODING") {
				await checkWatchSource?.();
				await checkIntake?.(true);
				await checkCloudTimeline?.();
			}
			if (!(await renewLease())) throw new AttemptLeaseLostError(encodingJobId);
			if (await checkCancel())
				throw new CancelRequested(stampStep ?? "start", !attempted);
		};
		const roleManifests = recordedRoleManifests(entries, outputKinds);
		const recordedAccountMatches = (entry: StepLogEntry) =>
			entry.resourceAccount
				? entry.resourceAccount.id === accountId &&
					entry.resourceAccount.version === resourceAccount?.version
				: !resourceAccount && row.bitmovinAccountId === accountId;
		const assertStopLease = async () => {
			if (!(await renewLease())) throw new AttemptLeaseLostError(encodingJobId);
		};
		const stopEncodingScope =
			publicationPhase === "ADMITTED" ||
			[...outputKinds.values()].includes("S3_ROLE_BASED")
				? { matches: recordedAccountMatches, beforeStop: assertStopLease }
				: undefined;
		const blockRoleDelivery = async (steps: readonly StepLogEntry[]) => {
			for (const step of steps) step.roleDeliveryBlocked = true;
			await persist(encodingJobId, entries, { status: "RUNNING" });
		};
		const stopRoleManifests = async () => {
			let outcome: "TERMINAL" | "ACTIVE" | "UNVERIFIED" = "TERMINAL";
			const attempts = recordedRoleManifests(entries, outputKinds).filter(
				({ attempted }) => attempted,
			);
			// The block survives a crash before STOP acknowledgement and also
			// identifies a cleanup waiting for its first successful provider read.
			if (attempts.length)
				await blockRoleDelivery(attempts.map(({ entry }) => entry));
			for (const { entry, kind } of attempts) {
				const result =
					entry.resourceId && recordedAccountMatches(entry)
						? await stopRecordedRoleManifest(
								sdk,
								kind,
								entry.resourceId,
								encodingJobId,
								entry.step,
								assertStopLease,
							)
						: "UNVERIFIED";
				if (
					result === "ACTIVE" ||
					(result === "UNVERIFIED" && outcome === "TERMINAL")
				)
					outcome = result;
			}
			return outcome;
		};
		const failRoleDelivery = async (error: string) => {
			await persist(encodingJobId, entries, { status: "ERROR", error });
			await deps.emitEvent?.({
				kind: "JOB_ERROR",
				jobId: encodingJobId,
				name: row.name,
				labels: row.labels,
				error,
				path: `/vod/jobs/${encodingJobId}`,
			});
			return { acknowledged: true as const, encodingJobId, status: "ERROR" };
		};
		// Cancel finalize: stop the job's encoding(s) best-effort (a stop failure
		// is logged, never fatal — we still cancel locally), then persist CANCELED
		// with error:null (CANCELED is not an error). Sent START attempts retain
		// their markers; persist recomputes doneSteps from DONE entries.
		const finalizeCancel = async (
			manifestOutcome?: Awaited<ReturnType<typeof stopRoleManifests>>,
		): Promise<{
			acknowledged: true;
			encodingJobId: string;
			status: string;
		}> => {
			const manifests = manifestOutcome ?? (await stopRoleManifests());
			const { terminal, neverStarted } = await stopJobEncodings(
				entries,
				ids,
				sdk,
				stopEncodingScope,
			);
			if (manifests === "ACTIVE")
				return deferManifestStop(
					"Bitmovin manifest generation may still be stopping.",
				);
			if (manifests === "UNVERIFIED")
				return failRoleDelivery(
					"Could not verify whether Bitmovin stopped manifest generation.",
				);
			// : stamp the row's OWN pointer, and only when the provider
			// showed that encoding terminal — a later retry re-points the row
			// and the stamp stops matching by construction (rev425 C1).
			const pointer =
				(
					await deps.prisma.encodingJob.findUnique({
						where: { id: encodingJobId },
						select: { bitmovinEncodingId: true },
					})
				)?.bitmovinEncodingId ?? null;
			await persist(encodingJobId, entries, {
				status: "CANCELED",
				...(publicationPhase === "ADMITTED"
					? { fileQcPublicationPhase: "CANCELED" }
					: {}),
				error: null,
				encoderStoppedConfirmedFor:
					pointer && terminal.has(pointer) ? pointer : null,
				...(!isLocalGpuEnabled()
					? {
							confirmedTerminalEncodingIds: [...terminal].sort(),
							confirmedNeverStartedEncodingIds: [...neverStarted].sort(),
						}
					: {}),
			});
			await deps.emitEvent?.({
				kind: "JOB_CANCELED",
				jobId: encodingJobId,
				name: row.name,
				labels: row.labels,
				path: `/vod/jobs/${encodingJobId}`,
			});
			return { acknowledged: true, encodingJobId, status: "CANCELED" };
		};

		// Loop-top check: a cancel requested before any step runs (e.g. a QUEUED
		// job canceled before the worker picked it) → CANCELED immediately, before
		// the RUNNING flip, stopping nothing (no encoding created yet).
		try {
			if (cancelAtSetup || (await checkCancel())) return await finalizeCancel();
			// A new safe payload cannot repair an earlier attempt at a different
			// destination. A saved request also cannot prove what an adopted
			// provider manifest will actually publish.
			let unsafeDestination = entries.find(
				(entry) =>
					entry.roleDeliveryBlocked ||
					((entry.status === "DONE" ||
						entry.status === "RUNNING" ||
						entry.startedAt !== undefined) &&
						!hasRecordedRoleOutputAcl(
							entry,
							outputKinds,
							entry.status === "DONE" ? entry.request : entry.payload,
						)),
			);
			for (const { entry, kind } of roleManifests) {
				if (unsafeDestination) break;
				try {
					const destination = destinationOf(
						applyRoleOutputAcl(entry, outputKinds),
						{ ids, outputKinds },
					);
					if (
						entry.resourceId &&
						destination &&
						recordedAccountMatches(entry) &&
						(await sdk.getManifestRoleAcl(kind, entry.resourceId, destination))
					)
						continue;
				} catch {
					// A failed provider detail read cannot authorize delivery.
				}
				unsafeDestination = entry;
			}
			if (unsafeDestination) {
				const unsafe = unsafeDestination;
				const error = `Prior step "${unsafe.step}" lacks a verified safe role output ACL.`;
				const manifests = await stopRoleManifests();
				if (await checkCancel()) return await finalizeCancel(manifests);
				await stopJobEncodings(entries, ids, sdk, {
					matches: recordedAccountMatches,
					beforeStop: () => blockRoleDelivery([unsafe]),
				});
				if (manifests === "ACTIVE")
					return await deferManifestStop(
						`${error} Bitmovin manifest generation may still be stopping.`,
					);
				return await failRoleDelivery(
					manifests === "UNVERIFIED"
						? `${error} Could not verify whether Bitmovin stopped manifest generation.`
						: `${error} Create a new encoding job to use the updated output policy.`,
				);
			}
		} catch (error) {
			if (error instanceof StagingWriteOutcomeUnknown) throw error;
			if (error instanceof AttemptLeaseLostError)
				return { acknowledged: true, encodingJobId, status: "LEASE_LOST" };
			throw error;
		}

		if (
			!(await renewLease({
				status: "RUNNING",
				bitmovinAccountId: accountId,
				error: null,
			}))
		) {
			console.warn(new AttemptLeaseLostError(encodingJobId).message);
			return { acknowledged: true, encodingJobId, status: "LEASE_LOST" };
		}

		const captureIngestInput = stagedPublication
			? undefined
			: deps.captureIngestInput;
		const assertGpuBeforeDispatch = () => {
			if (planLocalGpuDisabledIssue(plan, isLocalGpuEnabled()))
				throw new LocalGpuDisabledBeforeSend();
		};
		const ctx: ExecutorContext = {
			sdk,
			ids,
			outputKinds,
			vodRenditionCodecs: new Map(
				plan.renditions.map(({ key, codec }) => [`stream:${key}`, codec]),
			),
			resolveCredential,
			beforeVodStart:
				retiredStartError ||
				retiredManifests.size ||
				checkOutputs ||
				checkWatchSource ||
				checkIntake ||
				checkCloudTimeline ||
				!isLocalGpuEnabled()
					? () => {
							// Manifest starts share this callback. Let already-started
							// encodings finish cloud-side delivery and its usual checks.
							if (activeEntry?.kind === "START_ENCODING")
								assertGpuBeforeDispatch();
							return beforeOutputDispatch(false);
						}
					: undefined,
			captureIngestInput: captureIngestInput
				? (input: { operation: CompiledOperation; encodingId: string }) =>
						captureIngestInput({
							...input,
							organizationId: row.organizationId,
							jobId: encodingJobId,
							sdk,
							checkpoint: async () => {
								if (!(await renewLease()))
									throw new AttemptLeaseLostError(encodingJobId);
								const current = await deps.prisma.encodingJob.findUnique({
									where: { id: encodingJobId },
									select: { cancelRequested: true },
								});
								if (current?.cancelRequested)
									throw new CancelRequested(input.operation.step);
							},
						})
				: undefined,
			poll: {
				intervalMs: deps.pollIntervalMs,
				timeoutMs: deps.pollTimeoutMs,
				// The wake variant closes over the RUN's resource ids; a signal
				// for any of them (in practice: the encoding) cuts one sleep
				// short. Poll semantics and writership are unchanged (#16).
				// Built by the extracted seam so the absent/present contract is
				// PINNED (review-186 I1: the inline ternary was dead code under
				// the whole suite — even a throwing sleep survived 842/842).
				// Heartbeat on the same tick the poll already waits for, so an
				// encode that legitimately runs for hours keeps its lease while a
				// dead worker's stops being renewed at once (CRITICAL-1).
				sleep: (async (ms: number) => {
					await pollSleepFor(deps, ids)(ms);
					if (!(await renewLease())) {
						throw new AttemptLeaseLostError(encodingJobId);
					}
				}) as (ms: number) => Promise<void>,
			},
			watchVodEncoding: (encodingId) => {
				if (!soleStep || activeEntry?.refs.encodingId !== soleStep)
					return undefined;
				const watch = deps.watchVodEncoding?.(encodingId);
				return (
					watch &&
					createVodStatusWait({
						watch,
						intervalMs: deps.pollIntervalMs,
						readIntervalMs: () =>
							readVodStatusIntervalMs(
								deps.prisma,
								encodingJobId,
								encodingId,
								accountId,
								deps.pollIntervalMs,
							),
						pollSleep: ctx.poll.sleep,
						renewLease: assertStopLease,
						shouldCancel: checkCancel,
					})
				);
			},
			shouldCancel: checkCancel,
			// Reuse the encoding poll; the job detail has no provider status request.
			onEncodingStatus: async (
				encodingId: string,
				status: string | undefined,
				progress?: number,
			) => {
				const entry = activeEntry;
				if (!entry || !soleStep || entry.refs.encodingId !== soleStep) return;
				const previous = entry.response;
				const observing = status === "QUEUED" || status === "RUNNING";
				if (!observing && previous === undefined) return;
				entry.response = observing
					? {
							encodingId,
							status,
							observedAt: deps.now(),
							...(status === "RUNNING" &&
							progress !== undefined &&
							progress >= 0 &&
							progress <= 100
								? { progress }
								: {}),
						}
					: undefined;
				// This optional UI observation must not move the attempt lease.
				// If the DB commits before losing the reply, the next fenced write
				// can proceed with the same lease and resolve the job normally.
				const write = await deps.prisma.encodingJob
					.updateMany({
						where: {
							id: encodingJobId,
							...generationFence,
							attemptClaimedAt: heldAt,
							status: "RUNNING",
						},
						data: { stepLog: entries as unknown as Prisma.InputJsonValue },
					})
					.catch(() => null);
				if (!write) {
					// A later poll retries a clear when its outcome is ambiguous.
					if (status !== "QUEUED") entry.response = previous;
					console.warn("Could not save the provider status observation", {
						encodingJobId,
					});
					return;
				}
				if (write.count === 0) throw new AttemptLeaseLostError(encodingJobId);
			},
		};

		/**
		 * QC boundary : decides what happens
		 * when the loop reaches the first phase:"post-qc" step. Reads the AUTO
		 * VmafJob for this encoding — the vmaf-runner writes gateVerdict
		 * atomically with its FINISHED status, so a FINISHED row either carries
		 * the verdict or predates the gate (fail-closed below). ("LATEST" until
		 * review-258 122-A2 scoped it, and the docblock kept saying LATEST for
		 * five days after the code stopped doing it.)
		 */
		const resolveQcBoundary = async (): Promise<
			{ kind: "pass" } | { kind: "wait" } | { kind: "fail"; reason: string }
		> => {
			const vmaf = await deps.prisma.vmafJob.findFirst({
				// review-258 122-A2: scoped to the AUTO row — the reader asks
				// for its own writer's row instead of "the latest", which was
				// only safe while the auto trigger was the sole writer of
				// encodingJobId-bearing rows. 's lab-manual rows now
				// share that space (an operator-chosen model, params {}), and
				// tier 2 contemplates admitting jobs before FINISHED; without
				// this scope, a lab row would read as "predates the gate" and
				// fail-closed a job that already passed.
				where: {
					encodingJobId,
					...(delivery.measurement && {
						id: delivery.measurement,
						mode: "VOD" as const,
					}),
					triggerKey: autoTriggerKey(encodingJobId),
				},
				orderBy: { createdAt: "desc" },
				select: { status: true, gateVerdict: true, error: true },
			});
			if (!vmaf) {
				//  / review-265 131-A1: with QC/VMAF off, no
				// measurement is EVER coming — the trigger creates nothing —
				// so waiting means parking the job forever in a state whose
				// only release (the override button) is QC_FAILED-only. Make
				// the setting an OUTCOME instead: the job lands QC_FAILED
				// with the reason, the override appears, and the documented
				// recovery path works unchanged. Checked only when there is
				// no AUTO row, so a job whose measurement is already running
				// still waits for it even if the flag flips mid-run.
				// EXPLICIT false only (review-265 131-B1): null means the
				// setting could not be read, and waiting is the recoverable
				// direction — the trigger creates the row as soon as the read
				// works, whereas a wrong fail needs a forced delivery to undo.
				if ((await qcVmafEnabled(deps.prisma)) === false) {
					return {
						kind: "fail",
						reason:
							"QC/VMAF is turned off for this deployment — no measurement will be produced. Deliver anyway to release this job, or enable QC/VMAF in Settings and re-run.",
					};
				}
				return { kind: "wait" };
			}
			if (vmaf.status === "PENDING" || vmaf.status === "RUNNING") {
				return { kind: "wait" };
			}
			if (vmaf.status !== "FINISHED") {
				// Measurement failed ≠ quality failed — both block, the error
				// string says which (design §6).
				return {
					kind: "fail",
					reason: `QC measurement failed: ${vmaf.error ?? "VMAF run errored"}`,
				};
			}
			const verdict = vmaf.gateVerdict as QcVerdict | null;
			if (!verdict) {
				// A FINISHED measurement with no verdict on a gate plan means the
				// runner predates the gate or crashed mid-write — refuse loudly,
				// never deliver on missing data.
				return {
					kind: "fail",
					reason: "QC verdict missing on a finished measurement",
				};
			}
			if (verdict.pass) {
				return { kind: "pass" };
			}
			const failed = verdict.ruleResults.filter((r) => !r.pass).length;
			return {
				kind: "fail",
				reason: `QC gate failed: ${failed} of ${verdict.ruleResults.length} rule(s) below threshold`,
			};
		};

		// Cleared once per processing pass; the deferred group is gated as a
		// GROUP (the first post-qc step consults the verdict, the rest ride).
		let postQcCleared = false;

		try {
			for (const entry of entries) {
				const previousResponse = entry.response;
				const priorNote =
					!stagedPublication &&
					typeof previousResponse === "object" &&
					previousResponse !== null
						? (previousResponse as { jitDowngrade?: unknown }).jitDowngrade
						: undefined;
				const unverifiedFallback =
					entry.kind === "START_ENCODING" &&
					plan.generation.timing === "POST_ENCODING" &&
					isJitFallbackNote(priorNote) &&
					priorNote.acceptanceVerified !== true
						? priorNote
						: undefined;
				const verifyCompletedFallback =
					entry.status === "DONE" &&
					unverifiedFallback &&
					entries.some(
						(step) =>
							step.status !== "DONE" &&
							unverifiedFallback.appendedSteps.includes(step.step),
					)
						? unverifiedFallback
						: undefined;
				if (entry.status === "DONE" && !verifyCompletedFallback) continue;
				// Before-each-step check: honor a cancel that arrived between steps
				// before starting the next one. The job is already RUNNING here, so the
				// finalize flips it to CANCELED.
				if (await checkCancel()) {
					return await finalizeCancel();
				}
				if (entry.phase === "post-qc" && !postQcCleared) {
					// Override-and-deliver : the audited route flips
					// QC_FAILED→QUEUED and stamps qcOverriddenAt; from then on the
					// boundary runs the group WITHOUT consulting the verdict — the
					// verdict still stands in the report, delivery was forced past
					// it, and re-judging here would just park the job again.
					//
					// INVARIANT (review-203 F4, empirically refuted as a hole
					// today, pinned below): AWAITING_QC has exactly ONE writer —
					// this boundary — and the flag short-circuits before it, so a
					// flagged row can never re-park and a STALE flag can never
					// force-deliver a FUTURE verdict. Any second AWAITING_QC
					// writer added later must re-establish this or scope the flag
					// to a measurement id.
					if (row.qcOverriddenAt) {
						postQcCleared = true;
					}
				}
				if (entry.phase === "post-qc" && !postQcCleared) {
					const outcome = await resolveQcBoundary();
					if (outcome.kind === "wait") {
						// Park: deferred steps stay PENDING, the vmaf-runner's
						// continuation re-enqueues this job when the verdict lands.
						// Persist BEFORE firing the trigger — a fast measurement's
						// continuation must find AWAITING_QC or its claim no-ops and
						// nothing ever re-delivers the verdict.
						// Parking transfers ownership to a new generation. A
						// belated failure of the original encode must never be able
						// to fail a later RUNNING continuation on the same row.
						const parkedGeneration =
							observedGeneration +
							recoveryGenerationIncrement(
								observedGeneration,
								generation !== undefined,
							);
						await persist(encodingJobId, entries, {
							status: "AWAITING_QC",
							queueGeneration: parkedGeneration,
						});
						if (deps.onVodFinished) {
							try {
								await deps.onVodFinished({
									encodingJobId,
									plan,
									owner: {
										queueGeneration: parkedGeneration,
										status: "AWAITING_QC",
										watch: generation !== undefined,
									},
								});
							} catch (hookErr) {
								// Unlike the FINISHED tail (best-effort), a trigger
								// failure HERE would park the job forever — no VmafJob
								// means no continuation. ERROR is the honest state, and
								// the retry route's ERROR→QUEUED path re-runs this
								// boundary (DONE steps skip) including the trigger.
								const message =
									hookErr instanceof Error
										? hookErr.message
										: "QC trigger failed";
								// The park RELEASED the lease, so this write's token is the
								// shared `null` — which a later attempt's own release also
								// writes. Review-322 C1 reproduced the interleaving: park →
								// trigger call in flight → another attempt claims, finishes
								// the whole job, releases → the trigger promise rejects → this
								// ERROR write matched `null` and landed a stale step log over
								// the finished row. The status is the guard: only a row still
								// PARKED can be errored by the attempt that parked it.
								const landed = await persistIf(
									encodingJobId,
									entries,
									{
										status: "ERROR",
										error: redactSecrets(`QC trigger failed: ${message}`),
									},
									{
										status: "AWAITING_QC",
										queueGeneration: parkedGeneration,
										watchContinuationId: null,
										watchHandoff: null,
										qcOverriddenAt: null,
										// A lost create acknowledgement must not release a
										// parent with a committed or already running report.
										vmafJobs: {
											none: {
												mode: "VOD" as const,
												triggerKey: autoTriggerKey(encodingJobId),
											},
										},
									},
								);
								if (!landed) {
									// Someone else owns the row now: no ERROR event about a job
									// they may have finished, and no rethrow — BullMQ's failed
									// handler would have nothing of ours to mark.
									return {
										acknowledged: true,
										encodingJobId,
										status: "LEASE_LOST",
									};
								}
								await deps.emitEvent?.({
									kind: "JOB_ERROR",
									jobId: encodingJobId,
									name: row.name,
									labels: row.labels,
									error: redactSecrets(`QC trigger failed: ${message}`),
									path: `/vod/jobs/${encodingJobId}`,
								});
								throw hookErr;
							}
						}
						return { acknowledged: true, encodingJobId, status: "AWAITING_QC" };
					}
					if (outcome.kind === "fail") {
						// QC_FAILED, never ERROR — a correct measurement of a bad
						// encode is not a malfunction (the #42 lesson). Deferred
						// steps stay PENDING so PR4's audited override is a plain
						// resume.
						await persist(encodingJobId, entries, {
							status: "QC_FAILED",
							error: redactSecrets(outcome.reason),
						});
						await deps.emitEvent?.({
							kind: "JOB_QC_FAILED",
							jobId: encodingJobId,
							name: row.name,
							labels: row.labels,
							reason: redactSecrets(outcome.reason),
							path: `/vod/jobs/${encodingJobId}`,
						});
						return { acknowledged: true, encodingJobId, status: "QC_FAILED" };
					}
					postQcCleared = true;
				}
				// A crash can leave RUNNING; an explicit Retry moves the entry
				// to PENDING and retains its prior dispatch time.
				const wasRunning = entry.status === "RUNNING";
				const previousStart =
					entry.kind === "START_ENCODING" && !isLocalGpuEnabled()
						? { ...entry }
						: undefined;
				let hasStartAttempt = entry.startedAt !== undefined;
				const ordinaryEncodingCreate =
					entry.kind === "CREATE_ENCODING" && !isVerificationRun;
				const recoverableCreate =
					ordinaryEncodingCreate ||
					entry.kind === "CREATE_ENCODING_SUPPLEMENT" ||
					entry.kind === "CREATE_PROGRESSIVE_TS_ID3";
				const knownNotAdmitted =
					previousResponse &&
					typeof previousResponse === "object" &&
					(("providerCreateRefused" in previousResponse &&
						previousResponse.providerCreateRefused === true) ||
						(ordinaryEncodingCreate &&
							"providerCreateNotDispatched" in previousResponse &&
							previousResponse.providerCreateNotDispatched === true));
				const reconcileCreate =
					recoverableCreate && hasStartAttempt && !knownNotAdmitted;
				const wasVerificationCreateAttempt =
					isVerificationRun &&
					entry.kind === "CREATE_ENCODING" &&
					(entry.startedAt !== undefined || entry.finishedAt !== undefined);
				const adoptExisting =
					wasRunning || wasVerificationCreateAttempt || reconcileCreate;
				const inspectStartOnResume =
					wasRunning ||
					((entry.kind === "START_ENCODING" || retiredManifestStart(entry)) &&
						hasStartAttempt);
				try {
					// A retry may retain startedAt even when the provider refused a
					// CREATE or DNS failed. A fresh POST still needs admission, but
					// adoption of a possibly committed CREATE must remain reachable.
					if (entry.kind === "CREATE_ENCODING" && !adoptExisting)
						assertGpuBeforeDispatch();
					if (retiredManifests.has(entry.step))
						throw new Error(retiredOutputMessage);
					// A poll can span a credential change. Recheck at the next
					// provisioning boundary, before reusing an output to
					// create a post-encoding manifest or a deferred delivery.
					if (checkOutputs) {
						if (entry.kind.startsWith("AWAIT_"))
							outputProvisioningChecked = false;
						else if (
							!outputProvisioningChecked &&
							entry.kind.startsWith("CREATE_")
						) {
							await checkOutputs();
							if (await checkCancel()) return await finalizeCancel();
							outputProvisioningChecked = true;
						}
					}
					if (stagedPublication && entry.kind === "START_ENCODING") {
						const providerEncodingId = soleStep && ids.get(soleStep);
						if (!providerEncodingId)
							throw new Error("Missing qualified File QC provider encoding");
						await stagedPublication.io
							.assertStartBindings({
								providerEncodingId,
								entries: structuredClone(entries),
							})
							.catch(() => {
								throw new Error(
									"File QC provider bindings could not be verified",
								);
							});
						if (!(await renewLease()))
							throw new AttemptLeaseLostError(encodingJobId);
						if (await checkCancel()) return await finalizeCancel();
					}
					if (verifyCompletedFallback) {
						await confirmRecordedJitFallback(entry, ctx);
						if (await checkCancel()) return await finalizeCancel();
						entry.response = redactSecrets({
							...(previousResponse as Record<string, unknown>),
							jitDowngrade: {
								...verifyCompletedFallback,
								acceptanceVerified: true,
							},
						});
						await persist(encodingJobId, entries);
						continue;
					}
					if (
						entry.kind === "CREATE_ENCODING_SUPPLEMENT" &&
						!wasRunning &&
						!reconcileCreate &&
						!checkedSupplementStorage &&
						azureOutputs.length > 1
					) {
						// Distinct credentials can point at the same container. Check all
						// planned writes before recording a new supplement dispatch.
						const storage = await Promise.all(
							azureOutputs.map(async (key) => {
								const id = ids.get(`output:${key}`);
								if (!id)
									throw new Error(
										"Missing Azure output for supplement verification",
									);
								return [key, await sdk.getAzureOutputStorageKey(id)] as const;
							}),
						);
						const conflict = validateEncodingSupplements(
							plan,
							new Map(storage),
						).find(
							(issue) =>
								issue.code === "PLAN_SUPPLEMENT_DESTINATION_MIRROR" ||
								issue.code === "PLAN_SUPPLEMENT_OUTPUT_COLLISION",
						);
						if (conflict) throw new Error(conflict.message);
						checkedSupplementStorage = true;
						if (await checkCancel()) return await finalizeCancel();
					}
					// Do not create an uncertain dispatch marker for a first refusal.
					// Resumed STARTs go through the executor's status readback first.
					if (
						entry.kind === "START_ENCODING" &&
						!hasStartAttempt &&
						entry.status === "PENDING"
					)
						assertGpuBeforeDispatch();
					// A preflight must not create evidence of an unsent START.
					if (
						(entry.kind === "START_ENCODING" ||
							entry.kind.startsWith("START_MANIFEST_")) &&
						deps.registerWebhooks
					) {
						await prepareWebhooks(deps.registerWebhooks, { encodingJobId });
						await assertStopLease();
						if (await checkCancel()) return await finalizeCancel();
					}
					// A resume can reconcile the exact payload if the reply is lost.
					const dispatchEntry: StepLogEntry = {
						...entry,
						payload: applyRoleOutputAcl(entry, outputKinds, {
							// Materialize inherited private grants on first dispatch only.
							// Previously attempted writes keep their recorded semantics.
							compilingVod:
								entry.status === "PENDING" &&
								!hasStartAttempt &&
								entry.request === undefined &&
								!entry.resourceId,
						}).payload,
						status: "RUNNING",
						startedAt: deps.now(),
						error: undefined,
						...((recoverableCreate || entry.kind === "AWAIT_ENCODING") && {
							response: undefined,
						}),
					};
					if (recoverableCreate) {
						// A failed journal write proves this attempt never reached the SDK.
						await persist(
							encodingJobId,
							entries.map((step) => (step === entry ? dispatchEntry : step)),
						);
						Object.assign(entry, dispatchEntry);
					} else {
						Object.assign(entry, dispatchEntry);
						await persist(encodingJobId, entries);
					}
					activeEntry = entry;
					stampStep = entry.step;
					// `/retry` reseeds FAILED/RUNNING to PENDING but deliberately
					// preserves its timing. A managed encoding or recorded child
					// CREATE may have committed. Reconcile its exact marker before
					// allowing any fresh dispatch.
					stampAdopt = adoptExisting;
					let jitNote: JitFallbackNote | undefined;
					let result: Awaited<ReturnType<typeof executeStep>> | undefined;
					let downgrade: JitDowngrade | undefined;
					let startRequestId: string | undefined;
					const pendingJitFallback =
						entry.kind === "START_ENCODING" &&
						entry.response &&
						typeof entry.response === "object" &&
						"jitFallbackPending" in entry.response &&
						entry.response.jitFallbackPending === true;
					if (unverifiedFallback) {
						hasStartAttempt = true;
						result = (await reconcileJitFallback(undefined, entry, ctx, true))
							.result;
						jitNote = { ...unverifiedFallback, acceptanceVerified: true };
					} else if (pendingJitFallback) {
						const saved = downgradeJitManifests(
							plan,
							entries.map((e) => e.step),
						);
						if (!saved.ok)
							throw new Error(
								"The pending VOD start fallback no longer matches the plan",
							);
						downgrade = saved;
					} else {
						try {
							result = await executeStep(entry, ctx, {
								wasRunning: inspectStartOnResume,
							});
						} catch (stepErr) {
							// A fallback rewrites the plan hash bound to the signed input receipt.
							const outcome = plan.intakeQc
								? undefined
								: planJitFallback(stepErr, entry, plan, entries);
							if (!outcome?.ok) {
								if (outcome && !outcome.ok) {
									console.warn(
										`[orchestrator] ${encodingJobId}: start refused 1004 and the JIT downgrade declined (${outcome.reason})`,
									);
								}
								throw stepErr;
							}
							downgrade = outcome;
							startRequestId =
								stepErr instanceof BitmovinCallError
									? stepErr.requestId
									: undefined;
						}
					}
					if (downgrade) {
						// Until the accepted START mode is proven, the original plan and
						// step remain the durable record. A restart can reconcile by exact ID.
						hasStartAttempt = true;
						if (!pendingJitFallback) {
							entry.response = { jitFallbackPending: true };
							await persist(encodingJobId, entries);
						}
						const recovery = await reconcileJitFallback(
							downgrade,
							entry,
							ctx,
							Boolean(pendingJitFallback),
						);
						result = recovery.result;
						if (recovery.acceptedFallback) {
							plan = downgrade.plan;
							jitNote = {
								...applyJitFallback(downgrade, entries, startRequestId),
								acceptanceVerified: true,
							};
							pendingJitCommit = {
								fields: {
									plan: plan as unknown as Prisma.InputJsonValue,
									totalSteps: entries.length,
								},
								receiptId: randomUUID(),
							};
						}
					}
					if (!result) throw new Error("VOD step did not return a result");
					stampStep = undefined;
					stampAdopt = false;
					activeEntry = undefined;
					entry.status = "DONE";
					entry.finishedAt = deps.now();
					entry.resourceId = result.resourceId;
					if (result.resourceId && resourceAccount)
						entry.resourceAccount = resourceAccount;
					entry.request = redactStepRequest(entry, result.request, entries);
					entry.response = redactSecrets(result.response);
					const note = jitNote ?? priorNote;
					if (note !== undefined) {
						const body =
							typeof result.response === "object" && result.response !== null
								? (result.response as Record<string, unknown>)
								: { result: result.response };
						entry.response = redactSecrets({
							...body,
							jitDowngrade: note,
							...(pendingJitCommit
								? { jitFallbackCommitId: pendingJitCommit.receiptId }
								: {}),
						});
					}
					if (result.resourceId) {
						ids.set(entry.step, result.resourceId);
					}
					// `encoding` is the step id only when the plan carries no explicit
					// `encodings` array. One explicitly-named encoding compiles to
					// `encoding:<key>`, so keying on the literal id left
					// `bitmovinEncodingId` null and both reprioritize and reschedule (NOT
					// reprioritize, reschedule, transfer retry) 409'd on an ordinary
					// single-encoding job with an unambiguous id — reprioritize and
					// reschedule, NOT cancel, which is a pure flag claim that never reads
					// this column (review catch). A
					// ladder still leaves it null: `soleEncodingStep` is deliberately
					// silent there, and denormalizing one sibling would point the
					// actions at the wrong encoding.
					const extra = {
						...(entry.step === soleStep && result.resourceId
							? {
									bitmovinEncodingId: result.resourceId,
									// rev431: see the early persist above — same reason.
									encoderStoppedConfirmedFor: null,
								}
							: {}),
					};
					await persist(encodingJobId, entries, extra);
				} catch (err) {
					stampStep = undefined;
					stampAdopt = false;
					activeEntry = undefined;
					if (err instanceof JitCommitReadbackUnavailable) {
						// Keep the queue delivery scheduled while the write outcome is open.
						return { acknowledged: true, encodingJobId, status: "LEASE_HELD" };
					}
					if (
						err instanceof AttemptLeaseLostError ||
						err instanceof VerificationProviderOwnershipLostError
					) {
						// Not a step failure. Re-raise BEFORE anything below runs:
						// marking FAILED/ERROR, stopping siblings, emitting JOB_ERROR
						// and persisting THIS attempt's now-stale entries would all
						// land on a job another worker is running correctly.
						throw err instanceof AttemptLeaseLostError
							? err
							: new AttemptLeaseLostError(encodingJobId);
					}
					const gpuRefusal = err instanceof LocalGpuDisabledBeforeSend;
					if (
						gpuRefusal &&
						entry.kind === "START_ENCODING" &&
						!hasStartAttempt &&
						!wasRunning
					) {
						entry.status = "PENDING";
						entry.startedAt = undefined;
						entry.finishedAt = undefined;
						entry.error = undefined;
					} else if (
						gpuRefusal &&
						previousStart &&
						(wasRunning || previousStart.startedAt !== undefined)
					) {
						// Keep the original uncertain dispatch marker; this attempt was refused.
						Object.assign(entry, previousStart);
					}
					// Cancellation is not a failed step. Preserve uncertain START
					// attempts so recovery never treats a sent request as unsent.
					if (err instanceof CancelRequested) {
						if (
							entry.kind !== "START_ENCODING" ||
							(err.beforeSend && !hasStartAttempt)
						) {
							entry.status = "PENDING";
							entry.startedAt = undefined;
						}
						entry.error = undefined;
						return await finalizeCancel();
					}
					const roleManifestFailure = recordedRoleManifests(
						entries,
						outputKinds,
					).some(
						({ entry: manifest, kind, attempted }) =>
							attempted &&
							entry.refs.manifestId === manifest.step &&
							(entry.kind === `START_MANIFEST_${kind.toUpperCase()}` ||
								entry.kind === `AWAIT_MANIFEST_${kind.toUpperCase()}`),
					);
					// A START or status failure does not end a running encoding.
					const cancelableFailure =
						entry.kind === "START_ENCODING" ||
						entry.kind === "AWAIT_ENCODING" ||
						roleManifestFailure;
					if (cancelableFailure && (await checkCancel()))
						return await finalizeCancel();
					const message = publicStorageDiagnostic(
						redactSecrets(err instanceof Error ? err.message : "step failed"),
					);
					if (err instanceof VerificationProviderIdPersistenceError) {
						// The callback learned this id directly from the CREATE response.
						// Its first durable write failed, but the failure-path write below
						// is a second chance to retain both the exact id and what bounded
						// compensation actually achieved. Recovery must distinguish a
						// successfully deleted id (prove it with provider 404) from an
						// unresolved create; prose in `error` is not machine authority.
						entry.resourceId = err.providerId;
						entry.response = redactSecrets({
							providerId: err.providerId,
							source: err.source,
							durability: err.durability,
							compensation: err.compensation,
						});
					}
					if (recoverableCreate && !wasRunning && !reconcileCreate) {
						if (err instanceof ProviderCreateRefusal)
							entry.response = {
								providerCreateRefused: true,
								httpStatusCode: err.status,
							};
					}
					if (!verifyCompletedFallback && !gpuRefusal) {
						entry.status = "FAILED";
						entry.finishedAt = deps.now();
						entry.error = message;
					}
					// ORCHESTRATOR CONTRACT (compiler await-emission site): when one
					// AWAIT_ENCODING fails, sibling encodings of the same plan are
					// still RUNNING (and billing) — stop them before failing the
					// job, mirroring the ladder scripts' _stop_encodings. The stops
					// land on the failed entry's response snapshot (step log).
					if (entry.kind === "AWAIT_ENCODING") {
						const stopped = await stopSiblingEncodings(
							entry,
							entries,
							ids,
							sdk,
						);
						if (stopped.length > 0) {
							entry.response = redactSecrets({ stoppedSiblings: stopped });
						}
					}
					// Read every sibling after all STOPs. The failed AWAIT's own
					// provider resource may also still be active.
					const proofIds = new Set<string>();
					if (!isLocalGpuEnabled()) {
						for (const e of entries)
							if (
								e.kind === "CREATE_ENCODING" &&
								e.resourceId &&
								(!stopEncodingScope || stopEncodingScope.matches(e))
							)
								proofIds.add(e.resourceId);
						if (row.bitmovinEncodingId && !stopEncodingScope)
							proofIds.add(row.bitmovinEncodingId);
					}
					const proof = proofIds.size
						? await readStopEvidence(entries, proofIds, sdk)
						: {};
					if (
						!(await persistIf(
							encodingJobId,
							entries,
							{
								status: "ERROR",
								...proof,
								error: message,
								...(publicationPhase === "ADMITTED"
									? { fileQcPublicationPhase: "BLOCKED" }
									: {}),
							},
							cancelableFailure ? { cancelRequested: false } : {},
						))
					) {
						if (cancelableFailure && (await checkCancel())) {
							if (!verifyCompletedFallback && !gpuRefusal) {
								entry.status = "RUNNING";
								entry.finishedAt = undefined;
								entry.error = undefined;
							}
							return await finalizeCancel();
						}
						throw new AttemptLeaseLostError(encodingJobId);
					}
					await deps.emitEvent?.({
						kind: "JOB_ERROR",
						jobId: encodingJobId,
						name: row.name,
						labels: row.labels,
						error: message,
						path: `/vod/jobs/${encodingJobId}`,
					});
					if (err instanceof Error && message !== err.message)
						throw new Error(message);
					throw err;
				}
			}

			if (stagedPublication) {
				const providerEncodingId = completedStagingEncoding(entries);
				if (!providerEncodingId)
					throw new Error("Missing durable completion for File QC staging");
				return parkStagedPublication(
					stagedPublication.io,
					providerEncodingId,
					stagedPublication.ownerAccountId,
				);
			}
			await persist(encodingJobId, entries, { status: "FINISHED" });
			await deps.emitEvent?.({
				kind: "JOB_FINISHED",
				jobId: encodingJobId,
				name: row.name,
				labels: row.labels,
				// review-203 N6: a FORCED delivery must be distinguishable on the
				// bus — a downstream consumer treating JOB_FINISHED as "gate
				// passed" would otherwise read an override as a pass.
				...(row.qcOverriddenAt ? { overridden: true } : {}),
				path: `/vod/jobs/${encodingJobId}`,
			});

			// VOD completion hook (VMAF trigger). Best-effort: the encoding is
			// already FINISHED and persisted; a trigger failure is logged and
			// swallowed so it can never revert a green encoding to ERROR.
			// A persisted post-QC step proves this delivery already crossed
			// the gate (or an explicit override). BLOCK_MANIFESTS by itself
			// proves nothing: qc.only and manifestless jobs score here.
			if (
				deps.onVodFinished &&
				!entries.some((entry) => entry.phase === "post-qc")
			) {
				try {
					await deps.onVodFinished({
						encodingJobId,
						plan,
						...(generation !== undefined && {
							owner: {
								queueGeneration: generation,
								status: "FINISHED" as const,
								watch: true,
							},
						}),
					});
				} catch (hookErr) {
					console.error(
						`[orchestrator] onVodFinished hook failed for ${encodingJobId}:`,
						hookErr instanceof Error ? hookErr.message : hookErr,
					);
				}
			}

			return { acknowledged: true, encodingJobId, status: "FINISHED" };
		} catch (err) {
			if (err instanceof StagingWriteOutcomeUnknown) throw err;
			if (err instanceof AttemptLeaseLostError) {
				/**
				 * Another worker owns this job. Return QUIETLY — exactly as the
				 * top-of-function loser does when its claim finds count 0.
				 *
				 * Not rethrown: BullMQ's `failed` handler flips a QUEUED/RUNNING
				 * row to ERROR with no ownership check and then stops its
				 * encodings, so a rethrow here would have the LOSER mark the
				 * WINNER's job broken and stop the winner's encoding.
				 */
				console.warn(err.message);
				return { acknowledged: true, encodingJobId, status: "LEASE_LOST" };
			}
			throw err;
		}
	};
	return async (jobData: unknown, queueJobId?: string) => {
		const owner: ResetOwnerState = {
			entityKey: "",
			ownerToken: null,
			entries: [],
		};
		let deferLeaseRecovery = false;
		try {
			const result = await process(jobData, owner, queueJobId);
			deferLeaseRecovery = result.status === "LEASE_HELD";
			return result;
		} catch (error) {
			if (!(error instanceof StagingWriteOutcomeUnknown)) throw error;
			// Let the tenant sweep classify the retained journal before another delivery.
			deferLeaseRecovery = true;
			return {
				acknowledged: true as const,
				encodingJobId: error.encodingJobId,
				status: "LEASE_LOST",
			};
		} finally {
			await finishResetOwner(
				deps,
				owner,
				async () =>
					!(await deps.prisma.encodingJob.findUnique({
						where: { id: owner.entityKey.slice("encodingJob:".length) },
						select: { id: true },
					})),
			).catch((error: unknown) => {
				// Reset cleanup also reads the database. A continued outage must
				// preserve the scheduled lease recovery instead of failing the job.
				if (!deferLeaseRecovery) throw error;
			});
		}
	};

	/**
	 * Cancel finalize : stops EVERY CREATE_ENCODING of the job that
	 * is still QUEUED/RUNNING on Bitmovin — best-effort. A stop failure (or a
	 * status probe failure) is logged and swallowed, NEVER thrown: the local
	 * CANCELED transition must still happen even if Bitmovin refuses the stop.
	 * Encodings never created (no id in `ids`) or already terminal are skipped,
	 * so a job canceled before any encoding started stops nothing. Unlike
	 * stopSiblingEncodings (which excludes the failed await's own encoding),
	 * this stops all of them — cancel takes the whole job down.
	 */
	/**
	 * the stop's OUTCOME is returned, not just attempted. `confirmed`
	 * is true only when every created encoding was SEEN terminal — either
	 * already terminal before the stop, or terminal on the readback after the
	 * stop call — so a stop that failed, or one the provider had not applied
	 * by the readback, leaves the job unconfirmed and the reset keeps blocking
	 * on its pointer. The reconcile
	 * route can confirm it later from the provider's own status.
	 */
	/**
	 * Stops the job's QUEUED/RUNNING encodings and reports which encoding ids
	 * the provider showed TERMINAL (FINISHED/ERROR/CANCELED) — already
	 * terminal, or terminal on the readback after the stop. A CREATED
	 * encoding is neither stopped nor terminal (a retry can still start it),
	 * and a failed stop or readback proves nothing for that id: only proof
	 * reaches the reset's stamp .
	 */
	async function stopJobEncodings(
		entries: StepLogEntry[],
		ids: Map<string, string>,
		sdk: SdkOps,
		scope?: {
			matches: (entry: StepLogEntry) => boolean;
			beforeStop: () => Promise<void>;
		},
	) {
		const terminal = new Set<string>();
		const neverStarted = new Set<string>();
		for (const entry of entries) {
			if (
				entry.kind !== "CREATE_ENCODING" ||
				(scope && !scope.matches(entry))
			) {
				continue;
			}
			const encodingId = ids.get(entry.step);
			if (!encodingId) {
				continue; // never created — nothing to stop
			}
			try {
				const before = (await sdk.getEncodingStatus(encodingId)).status;
				if (classifyProviderStatusWord(before) === "TERMINAL") {
					terminal.add(encodingId); // already terminal — leave it
					continue;
				}
				if (before !== "QUEUED" && before !== "RUNNING") {
					if (before === "CREATED" && neverDispatched(entries, encodingId))
						neverStarted.add(encodingId);
					continue;
				}
				await scope?.beforeStop();
				try {
					await sdk.stopEncoding(encodingId);
				} catch (stopErr) {
					if (stopErr instanceof AttemptLeaseLostError) throw stopErr;
					console.error(
						`[orchestrator] cancel: failed to stop encoding ${encodingId}:`,
						stopErr instanceof Error ? stopErr.message : stopErr,
					);
				}
				// Even a lost STOP response can have left the provider terminal.
				const after = (await sdk.getEncodingStatus(encodingId)).status;
				if (classifyProviderStatusWord(after) === "TERMINAL") {
					terminal.add(encodingId);
				}
				// else: accepted, not yet applied — unproven, no stamp
			} catch (stopErr) {
				if (stopErr instanceof AttemptLeaseLostError) throw stopErr;
				console.error(
					`[orchestrator] cancel: failed to stop encoding ${encodingId}:`,
					stopErr instanceof Error ? stopErr.message : stopErr,
				);
			}
		}
		return { terminal, neverStarted };
	}

	/**
	 * Stops every other CREATE_ENCODING of the job that is still
	 * QUEUED/RUNNING. Stop errors are logged into the result (and the
	 * console), never thrown — the original await failure must surface.
	 */
	async function stopSiblingEncodings(
		failedAwait: StepLogEntry,
		entries: StepLogEntry[],
		ids: Map<string, string>,
		sdk: SdkOps,
	): Promise<Record<string, unknown>[]> {
		const ownEncodingStep =
			typeof failedAwait.refs.encodingId === "string"
				? failedAwait.refs.encodingId
				: undefined;
		const stopped: Record<string, unknown>[] = [];
		for (const entry of entries) {
			if (entry.kind !== "CREATE_ENCODING" || entry.step === ownEncodingStep) {
				continue;
			}
			const encodingId = ids.get(entry.step);
			if (!encodingId) {
				continue; // never created — nothing to stop
			}
			try {
				const task = await sdk.getEncodingStatus(encodingId);
				if (task.status !== "QUEUED" && task.status !== "RUNNING") {
					continue;
				}
				await sdk.stopEncoding(encodingId);
				stopped.push({ step: entry.step, encodingId, status: task.status });
			} catch (stopErr) {
				const reason =
					stopErr instanceof Error ? stopErr.message : "stop failed";
				console.error(
					`[orchestrator] failed to stop sibling encoding ${encodingId}:`,
					reason,
				);
				stopped.push({
					step: entry.step,
					encodingId,
					error: redactSecrets(reason),
				});
			}
		}
		return stopped;
	}
}
