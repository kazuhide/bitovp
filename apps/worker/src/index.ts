import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	cipherFromEnv,
	configuredInputCaptureGatewayOrigin,
	createVodClipClient,
	DEFAULT_ASR_MODEL_SHA256,
	enqueueFeederJob,
	FEEDER_CONCURRENCY,
	hashEditingEvidence,
	INGRESS_RESOLVE_INTERVAL_MS,
	type LiveChannelJob,
	LOCAL_SEMANTIC_INVENTORY_TTL_MS,
	type LocalSemanticTarget,
	loadEnv,
	localSemanticConnectionHash,
	localSemanticInventoryKey,
	localSemanticInventoryView,
	localSemanticTargetsEqual,
	PUBLISH_LOCAL_SEMANTIC_DIAGNOSTIC,
	PUBLISH_LOCAL_STORY_CHOICE_DIAGNOSTIC,
	parseIngressConfig,
	parseSecretEgressAllowlist,
	parseStorageEndpointAllowlist,
	publicStorageDiagnostic,
	QUEUE_NAMES,
	type QueueKey,
	REGISTRATION_RECONCILE_INTERVAL_MS,
	redactSecrets,
	SecretDecryptError,
	SLATE_NORMALIZE_PROMOTE_JOB,
	submitEncodingJob,
	verifiedWebhookJobSchema,
	vodClipEnabled,
} from "@bitovp/core";
import {
	type LocalCaptionTranslationSelection,
	readLocalCaptionTranslationSelection,
} from "@bitovp/core/local-caption-config";
import type { Prisma } from "@bitovp/db";
import {
	acknowledgeResetCleanupEntity,
	appendResetCleanupEncoding,
	createBitmovinAccountStore,
	createCredentialStore,
	findOrganizationDeliveryPreset,
	listVmafCloudProfiles,
	recordAbandonedFileQcStagingFailure,
	recordUnrestrictedEgress,
	resolveInspectedAudioSource,
} from "@bitovp/db";
import {
	listenForDatabaseNotifications,
	parseInboundWebhookNotification,
} from "@bitovp/db/notifications";
import type { BrowserCredential } from "@bitovp/storage";
import {
	createBrowserForCredential,
	verifyInputTimelinePreparation,
} from "@bitovp/storage";
import { type Job, Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { createAlertEngine, createOrphanResolver } from "./alerts/engine";
import { seedDefaultAlertRules } from "./alerts/seed";
import { feederOwnerId } from "./feeder/ownership";
import {
	createNodeProcessCommandReader,
	createNodeProcessRunner,
} from "./feeder/process-runner";
import {
	createFeederProcessor,
	FEEDER_TAKEOVER_DRAIN_MS,
} from "./feeder/processor";
import { createFeederOrphanReconciler } from "./feeder/reconcile-orphans";
import { startOwnedFileQcSweep } from "./file-qc/sweep";
import { createHandlers, HEARTBEAT_SWEEP_JOB } from "./handlers";
import { workerHealthServer } from "./health";
import { HEARTBEAT_SWEEP_INTERVAL_MS } from "./heartbeat-cadence";
import { pruneTenantHistory } from "./history-retention";
import { createIngressMonitor } from "./ingress/monitor";
import {
	createBoundedObjectProbe,
	createStorageInspectProcessor,
} from "./inspect/processor";
import { createInspectionPrune } from "./inspect/prune";
import { createStrandedInspectionReconciler } from "./inspect/reconcile-stranded";
import {
	ANALYSIS_SWEEP_INTERVAL_MS,
	createAnalysisProvider,
	createAnalysisSweep,
} from "./library/analysis-sweep";
import { createLibraryCaptureSweep } from "./library/capture-sweep";
import { createEncodingInputCapture } from "./library/input-capture";
import { createStoredAnalysisReader } from "./library/stored-analysis";
import { createVodClippingSweep } from "./library/vod-clipping";
import { alignSelectedCaptionSegments } from "./library-editing/caption-forced-alignment";
import { createConfiguredLocalCaptionTranslator } from "./library-editing/configured-local-caption-translation";
import { createLibraryGenerationHandler } from "./library-editing/generation";
import { createLocalStoryEngine } from "./library-editing/local-story-engine";
import { createLibraryMediaTaskSweep } from "./library-editing/media-task-sweep";
import {
	assertNativeGenerationReady,
	nativeGenerationComponents,
	probeNativeEditingRuntime,
} from "./library-editing/native-preflight";
import { MediaOperationError } from "./library-editing/process";
import {
	LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS,
	PUBLISH_LOCAL_SEMANTIC_INVENTORY,
	startLocalSemanticDiagnostics,
	startLocalStoryChoiceDiagnostics,
} from "./library-editing/runtime-diagnostics";
import {
	createClipEditingRuntimeGate,
	createConfiguredLibraryEditing,
	pinnedLocalSemanticAdmission,
} from "./library-editing/runtime-gate";
import {
	PUBLISH_LOCAL_SEMANTIC_HEARTBEAT,
	REMOVE_LOCAL_SEMANTIC_HEARTBEAT,
	startLocalSemanticHeartbeat,
} from "./library-editing/runtime-heartbeat";
import { createEditingWorkQueue } from "./library-editing/runtime-work-queue";
import { createLibraryEditingSweep } from "./library-editing/sweep";
import { createShutdown, createSweepLoop, createWorkDrain } from "./lifecycle";
import {
	createExpiredRestartReconciler,
	isFinalStopFailure,
	isRunBoundStopJob,
	recordDeadFeederJob,
	recordDeadJobScheduleOutcomes,
	recordFinalProvisionFailure,
	recordFinalRestartFailure,
	recordFinalStopFailure,
	releaseDeadStageClaim,
} from "./live/dead-job-outcome";
import { createExhaustedProvisionRecovery } from "./live/exhausted-provisions";
import { createExhaustedScheduledStopRecovery } from "./live/exhausted-scheduled-stops";
import { releaseDeadLiveToVodIfFinal } from "./live/live-to-vod-release";
import { createOriginObserver } from "./live/origin-observer";
import {
	createAbandonedProbeSweep,
	createProbeBatchProcessor,
} from "./live/probe-runner";
import {
	ABANDONED_LEASE_SWEEP_MS,
	reconcileAbandonedLeases,
} from "./live/provision-lease";
import { createStrandedRunReconciler } from "./live/reconcile-stranded-runs";
import { createUncertainStopReconciler } from "./live/reconcile-uncertain-stops";
import { createRunHeartbeatSummarizer } from "./live/run-heartbeat-summary";
import { reconcileStartupCancellations } from "./live/startup-cancel";
import { createStopNotificationSweep } from "./live/stop-notifications";
import {
	LIVE_HEARTBEAT_SLOTS,
	liveChannelConcurrency,
	reserveLiveStopCapacity,
} from "./live-capacity";
import {
	createInboundConsumer,
	createInboundDispatcher,
	readInboundEncodingWake,
} from "./notify/dispatcher";
import { createEventEmitter } from "./notify/emitter";
import { createInboundWakePump } from "./notify/inbound-wake";
import { createNotifyProcessor } from "./notify/processor";
import { withPendingReceiptRetry } from "./notify/receipt-retry";
import { createWakeBus, VOD_TERMINAL_WAKE_PREFIX } from "./notify/wake-bus";
import { pruneOperationAttempts } from "./operation-analytics/retention";
import {
	createLiveChannelProcessor,
	createLiveHeartbeatSweep,
	HEARTBEAT_RETENTION_MS,
	type LiveChannelDeps,
} from "./orchestrator/live-processor";
import { makeWorkerSdk } from "./orchestrator/make-sdk";
import {
	createManifestStopRecovery,
	roleManifestStopPendingWhere,
} from "./orchestrator/manifest-stop-recovery";
import {
	claimableWhere,
	createOrchestratorProcessor,
} from "./orchestrator/processor";
import {
	createUnstoppedEncodingReconciler,
	stopRemoteEncodingsFor,
} from "./orchestrator/stop-remote-encodings";
import { createResetCleanupSweep } from "./reset/cleanup";
import { resetCleanupProvider } from "./reset/provider";
import {
	createScheduleSweep,
	DEFAULT_START_GRACE_MINUTES,
	SCHEDULE_SWEEP_INTERVAL_MS,
} from "./scheduler/sweep";
import { qcVmafEnabled } from "./settings/feature-flags";
import { readLiveHeartbeatConfig } from "./settings/live-heartbeat";
import {
	createSlateNormalizeProcessor,
	createSlateNormalizePromoter,
	SLATE_NORMALIZE_PROMOTE_INTERVAL_MS,
} from "./slate/normalize-processor";
import { createSlatePreparer } from "./slate/prepare";
import {
	DEFAULT_LONG_JOB_MAX_STALLED_COUNT,
	stallOptionsFor,
} from "./stall-policy";
import {
	pruneSystemSweepHistory,
	scheduleSystemSweep,
	systemSweeps,
} from "./system-sweeps";
import { isTenantSystemSweep } from "./tenant/consumer";
import { tenantQueue } from "./tenant/queue";
import {
	forEachTenantService,
	requireOrganizationId,
	runInOrganization,
	tenantService,
} from "./tenant/scope";
import {
	createSweepConnection,
	createSweepCoordinator,
} from "./tenant/sweep-coordinator";
import { tenantVodEncodingWake, tenantWakeSleep } from "./tenant/wake";
import {
	createWorkerStorageCredentialResolver,
	createWorkerTenantContext,
} from "./tenant/worker-context";
import { createUsageBackfillProcessor } from "./usage/statistics-backfill";
import {
	createUsageStatisticsProvider,
	scheduleUsageSweep,
	sweepUsageStatistics,
	USAGE_SWEEP_INTERVAL_MS,
} from "./usage/statistics-sweep";
import {
	closeVmafBullWorker,
	createVmafOwnershipConnection,
	createVmafQueueRegistry,
	guardVmafQueueOwnership,
	readVmafQueueDatabase,
	startSplitVmafPrimaryWitness,
	startStandardVmafConsumer,
	waitForVmafBrokerClose,
} from "./vmaf/queue-ownership";
import { startOwnedVmafReconciliation } from "./vmaf/reconcile-stranded";
import { createVmafTrigger } from "./vmaf/trigger";
import { primaryWorkerQueues } from "./vmaf/worker-role";
import { createVmafWorkerServices } from "./vmaf/worker-services";
import { createVodInputPreviewSweep } from "./vod-input-preview/cleanup";
import { createVodInputPreviewProcessor } from "./vod-input-preview/processor";
import { createVodInputPreviewReservation } from "./vod-input-preview/resources";
import {
	type WatchSource,
	WatchStorageConfigurationError,
} from "./watch/event-identity";
import { createWatchEncodingJob, createWatchSweep } from "./watch/sweep";
import { createRegistrarProvider } from "./webhooks/provider";
import { createWebhookRegistrar } from "./webhooks/registrar";

// Next.js loads .env itself; plain Node processes do not. Pull the repo-root
// .env (if present) before reading config — same depth from src/ (tsx) and
// dist/ (bundled), absent in containers where env comes from the runtime.
const envFile = resolve(import.meta.dirname, "../../../.env");
if (existsSync(envFile)) {
	process.loadEnvFile(envFile);
}

const env = loadEnv();
// Reserve one total slot for stop/cancellation even while ordinary Live work
// waits on the provider. The same total config drives admission and BullMQ.
const LIVE_CHANNEL_CONCURRENCY = liveChannelConcurrency(
	process.env.LIVE_CHANNEL_CONCURRENCY,
);

const {
	basePrisma,
	prisma,
	identityPrisma,
	forEachOrganization,
	isOrganizationActive,
	consumeTenantJob,
} = createWorkerTenantContext(env.DATABASE_URL);

let stopping = false;
const sweepConnection = createSweepConnection(env.REDIS_URL);
const coordinate = createSweepCoordinator(sweepConnection, () => stopping);
function runTenantTick(run: () => unknown): void {
	if (stopping) return;
	void forEachOrganization(() => (stopping ? undefined : run())).catch(() =>
		console.error("[tenant] background tick failed; next tick retries"),
	);
}
function setTenantInterval(run: () => unknown, ms: number) {
	return setInterval(() => runTenantTick(run), ms);
}
const cipher = cipherFromEnv();
const credentials = createCredentialStore(prisma, cipher);
const bitmovinAccounts = createBitmovinAccountStore(prisma, cipher);
const resetCleanup = tenantService(() =>
	createResetCleanupSweep({
		prisma,
		cipher,
		providerFor: resetCleanupProvider(cipher),
	}),
);
const resetCleanupLoop = tenantService(() =>
	createSweepLoop(resetCleanup, () =>
		console.error("[reset-cleanup] retry pending"),
	),
);
runTenantTick(() => resetCleanupLoop.run());
setTenantInterval(() => resetCleanupLoop.run(), 30_000).unref();

const pruneAttempts = coordinate("operation-attempts", 60 * 60 * 1000, () =>
	pruneOperationAttempts(prisma),
);
runTenantTick(pruneAttempts);
setTenantInterval(pruneAttempts, 60 * 60 * 1000).unref();
setTenantInterval(
	coordinate("history", 60_000, () => pruneTenantHistory(prisma, env)),
	60_000,
).unref();

// Producer side of the feeder queue: the live channel worker enqueues
// feeder stops when a channel stops (P3-PR3 lifecycle coupling). The
// shared core helper applies the producer jobId convention (start = row
// id, stop = `<sessionId>:stop` deduped against route stops) and clears a
// SETTLED job parked under the stop id — failed or completed — so retries
// and reclaim stops are never swallowed. Also read by the orphan sweep
// below, which uses the START job's state to decide whether anybody is
// still supervising a push.
const feederQueue = tenantQueue(
	new Queue(QUEUE_NAMES.feederManager, {
		connection: { url: env.REDIS_URL },
	}),
);

// Producer side of the VMAF queue: the orchestrator enqueues a VMAF job when a
// VOD encoding that requested VMAF or PSNR reaches FINISHED (the trigger below).
const vmafQueue = tenantQueue(
	new Queue(QUEUE_NAMES.vmafRunner, {
		connection: { url: env.REDIS_URL },
	}),
);
const vmafTrigger = tenantService(() =>
	createVmafTrigger({
		prisma,
		queue: vmafQueue,
		allowNewWork: isOrganizationActive,
	}),
);

// Producer side of the ORCHESTRATOR queue : the vmaf-runner
// enqueues the post-QC continuation that wakes an AWAITING_QC encoding once
// the gate verdict is written. The consumer is this same process's worker.
// Producer-side handle for the stranded-inspection reconcile (#134): getJob
// answers "is anyone still working on this row" exactly, because the route
// enqueues with jobId = row id.
const storageInspectQueue = tenantQueue(
	new Queue(QUEUE_NAMES.storageInspect, {
		connection: { url: env.REDIS_URL },
	}),
);
const vodInputPreviewQueue = tenantQueue(
	new Queue(QUEUE_NAMES.vodInputPreview, {
		connection: { url: env.REDIS_URL },
	}),
);
// A global queue permit bounds CPU preview concurrency across worker replicas.
await vodInputPreviewQueue.setGlobalConcurrency(1);
// : slate normalization — the direct route enqueues, this process
// consumes, and the promoter below re-queues rows that were waiting for the
// live input.
const slateNormalizeQueue = tenantQueue(
	new Queue(QUEUE_NAMES.slateNormalize, {
		connection: { url: env.REDIS_URL },
	}),
);
const orchestratorProducerQueue = tenantQueue(
	new Queue(QUEUE_NAMES.orchestrator, {
		connection: { url: env.REDIS_URL },
	}),
);

// Outbound notification bus : every processor's terminal
// transitions emit product events into this queue; the consumer fans them
// out to matching channels. Best-effort at the emit end by contract.
const notifyQueue = tenantQueue(
	new Queue(QUEUE_NAMES.notify, {
		connection: { url: env.REDIS_URL },
	}),
);
const emitEvent = tenantService(() =>
	createEventEmitter({
		queue: notifyQueue,
		organizationId: requireOrganizationId(),
		publicBaseUrl: env.PUBLIC_BASE_URL,
	}),
);

// Redis fan-out wakes the owner of a running provider wait. Its source is the
// committed inbox and a bounded reconciliation covers a missed wake.
const WAKE_CHANNEL_PREFIX = "bm-events:";
const wakeBus = createWakeBus();
const wakePublisher = new Redis(env.REDIS_URL);
const wakeSubscriber = new Redis(env.REDIS_URL, { autoResubscribe: false });
wakeSubscriber.on("ready", () => {
	void wakeSubscriber
		.psubscribe(`${WAKE_CHANNEL_PREFIX}*`)
		.catch(() =>
			console.error(
				"[dispatch] Redis subscription unavailable; provider waits retain reconciliation",
			),
		);
});
wakeSubscriber.on("pmessage", (_pattern, channel, kind) => {
	const identity = channel.slice(WAKE_CHANNEL_PREFIX.length);
	wakeBus.signal(identity);
	if (kind === "vod-terminal")
		wakeBus.signal(VOD_TERMINAL_WAKE_PREFIX + identity);
});
const wakeSleep = tenantWakeSleep(wakeBus);

const verifiedWebhookQueue = tenantQueue(
	new Queue(QUEUE_NAMES.verifiedWebhook, {
		connection: { url: env.REDIS_URL, maxRetriesPerRequest: 2 },
		defaultJobOptions: {
			attempts: 8,
			backoff: { type: "exponential", delay: 1_000 },
			removeOnComplete: true,
			removeOnFail: { age: 7 * 24 * 60 * 60, count: 2_000 },
		},
	}),
);
async function enqueueVerifiedWebhook(
	work: ReturnType<typeof verifiedWebhookJobSchema.parse>,
	options: { jobId: string; delay?: number },
) {
	const job = await verifiedWebhookQueue.add(work.kind, work, options);
	if (await job.isFailed()) {
		try {
			await job.retry("failed", { resetAttemptsMade: true });
		} catch (error) {
			// Another recovery pass can requeue the same work concurrently.
			if (await job.isFailed()) throw error;
		}
	}
}
const inboundDispatch = tenantService(() =>
	createInboundDispatcher({
		prisma,
		enqueue: (eventId) =>
			enqueueVerifiedWebhook(
				{ kind: "receipt", eventId },
				{
					jobId: `incoming-webhook-${eventId}`,
				},
			),
	}),
);
const inboundWake = createInboundWakePump({
	dispatch: ({ organizationId, eventId }) =>
		runInOrganization(organizationId, () => inboundDispatch(eventId)),
	recover: () =>
		forEachOrganization(async () => {
			if (await isOrganizationActive(requireOrganizationId()))
				await inboundDispatch();
		}),
	failed: () =>
		console.error(
			"[dispatch] verified webhook handoff failed; pending receipts retained",
		),
});
// Polling rules list objects; event rules verify the reported key with HEAD.
// Both submit through the existing encoding pipeline and use its queue.
/** Validation context for watch-folder submissions, including DRM and secret egress. */
const workerValidationOptions = async () => ({
	secretEgressAllowedHosts: parseSecretEgressAllowlist(
		env.SECRET_EGRESS_ALLOWED_HOSTS,
	),
	credentialProviders: new Map(
		(
			await prisma.credential.findMany({
				select: { id: true, provider: true },
			})
		).map((c) => [c.id, c.provider as string]),
	) as ReadonlyMap<string, string>,
	// , rail 3b. The worker is the UNATTENDED submitter — the
	// watch-folder sweep auto-submits through here with no human at the door —
	// so it is the seam that must not be the one left behind. The web app's
	// mirror lives in `submitterValidationOptions`, and the two have already
	// diverged once on a gate: this one was declared and never passed.
	credentialHasPublishingAuth: await credentials.publishingAuthCredentialIds(),
});
async function watchBrowser(credentialId: string, source?: WatchSource) {
	const credential = await credentials.get(credentialId);
	if (
		!credential ||
		(source && credential.provider !== source.provider) ||
		(source?.provider === "AZURE_BLOB" &&
			(credential.config as { accountName?: unknown } | null)?.accountName !==
				source.accountName)
	) {
		throw new WatchStorageConfigurationError(
			"Watch rule storage credential is unavailable",
		);
	}
	let secret: Record<string, string>;
	try {
		secret = JSON.parse(await credentials.revealSecret(credentialId)) as Record<
			string,
			string
		>;
	} catch (error) {
		if (
			source &&
			(error instanceof SyntaxError || error instanceof SecretDecryptError)
		)
			throw new WatchStorageConfigurationError(
				"Watch storage secret could not be read",
			);
		throw error;
	}
	if (
		source?.provider === "AWS_S3" &&
		(!secret?.accessKeyId || !secret?.secretAccessKey)
	) {
		throw new WatchStorageConfigurationError("S3 access keys are missing");
	}
	return createBrowserForCredential(
		{
			provider: credential.provider as BrowserCredential["provider"],
			config: (credential.config ?? {}) as Record<string, unknown>,
			secret,
		},
		{
			endpointAllowlist:
				process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
					? undefined
					: parseStorageEndpointAllowlist(
							process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
						),
			onWarning: (message) => console.warn(`[watch] ${message}`),
			...(source ? { readTimeoutMs: 5_000 } : {}),
		},
	);
}
async function enqueueWatchEncoding(jobId: string) {
	await orchestratorProducerQueue.add(
		"orchestrate",
		{ encodingJobId: jobId },
		{ jobId, removeOnComplete: 1000, removeOnFail: 1000 },
	);
}

const watchSweep = tenantService(() =>
	createWatchSweep({
		prisma,
		listPage: async (rule, cursor) => {
			const browser = await watchBrowser(rule.credentialId, rule.source);
			try {
				const page = await browser.listObjects({
					bucket: rule.bucket,
					prefix: rule.prefix,
					cursor,
					recursive: true,
				});
				return { objects: page.objects, nextCursor: page.nextCursor };
			} finally {
				browser.dispose?.();
			}
		},
		headObject: async ({ credentialId, bucket, key, source }) => {
			const browser = await watchBrowser(credentialId, source);
			try {
				if (!browser.headObject)
					throw new WatchStorageConfigurationError("Storage HEAD unavailable");
				return await browser.headObject({ bucket, key });
			} finally {
				browser.dispose?.();
			}
		},
		enqueueEventJob: enqueueWatchEncoding,
		submitPlan: async (plan, provenance, eventObjectId) =>
			submitEncodingJob(plan, {
				loadDeliveryPreset: (presetId) =>
					findOrganizationDeliveryPreset(
						prisma,
						requireOrganizationId(),
						presetId,
					),
				internalHevcV2AccountId: env.BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID,
				//  (review-265 131-A2): the watch sweep is UNATTENDED —
				// every 30s, for as long as a rule is armed. Without this gate a
				// deployment with QC off minted a permanently-parked job per
				// detected object, with nobody watching.
				qcVmafEnabled: async () => (await qcVmafEnabled(prisma)) === true,
				cloudVmafProfileAvailable: async (profileId) =>
					(
						await listVmafCloudProfiles(
							prisma,
							process.env.VMAF_COMPUTE_PROFILES,
						)
					).some((profile) => profile.id === profileId),

				...(provenance ? { provenance } : {}),
				validationOptions: await workerValidationOptions(),
				recordEgress: (issues, bitmovinAccountId) =>
					recordUnrestrictedEgress(prisma, issues, {
						path: "worker:watch-sweep",
						bitmovinAccountId,
						// An explicit sentinel, not a null: no user submitted this,
						// the unattended sweep did, and the row should say so.
						actor: "worker:watch-sweep",
					}),
				loadAccountDefaults: (accountId) => bitmovinAccounts.get(accountId),
				createJob: async (data) =>
					createWatchEncodingJob(
						prisma,
						{
							...data,
							// #32 §5: the unattended sweep is the creator, matching
							// its own egress-audit actor above.
							createdBy: "worker:watch-sweep",
							plan: data.plan as unknown as Prisma.InputJsonValue,
							stepLog: data.stepLog as unknown as Prisma.InputJsonValue,
						},
						eventObjectId,
					),
				enqueue: async (jobId) => {
					// Event jobs use the same notification and queue handoff in
					// the initial path and recovery, after the database commit.
					if (!eventObjectId) await enqueueWatchEncoding(jobId);
				},
				markEnqueueFailed: async (jobId) => {
					await prisma.encodingJob.update({
						where: { id: jobId },
						data: { status: "ERROR", error: "Enqueue failed — retry the job" },
					});
				},
			}),
		emitEvent,
		now: () => new Date(),
		uuid: () => randomUUID(),
	}),
);
const watchWake = createInboundWakePump({
	dispatch: ({ organizationId, eventId }) =>
		runInOrganization(organizationId, async () => {
			if (!(await isOrganizationActive())) return;
			if (eventId === organizationId) {
				await watchSweep.recoverEventRules();
			} else {
				await watchSweep.processEventRule(eventId);
			}
		}),
	recover: () =>
		forEachOrganization(async () => {
			if (await isOrganizationActive()) await watchSweep.recoverEventRules();
		}),
	failed: () =>
		console.error(
			"[watch] storage event dispatch failed; pending uploads retained",
		),
});
const WATCH_SWEEP_INTERVAL_MS = 30_000;
setTenantInterval(
	coordinate("watch-poll", WATCH_SWEEP_INTERVAL_MS, async () => {
		if (!(await isOrganizationActive())) return;
		return watchSweep().catch((err) =>
			console.error(
				"[watch] sweep tick failed (next tick retries):",
				err instanceof Error ? err.message : err,
			),
		);
	}),
	WATCH_SWEEP_INTERVAL_MS,
).unref();

// Public ingress monitor (WP-G G-1): resolves this install's public base URL
// in the configured INGRESS_MODE, persists it under AppSetting[ingress.current]
// (the web app reads THAT, never the env) and emits INGRESS_CHANGED when it
// moves. A boot tick, then the 30s cadence; the sweep-loop shape so shutdown
// can drain a tick mid-persist. `parseIngressConfig` throws on a typo'd mode —
// deliberately fatal at boot rather than a silent "no webhooks".
// Per-encoding webhook registrar (WP-G G-2): reconciles WebhookRegistration
// against live jobs/runs + the persisted ingress every 10s — registers the
// four kinds (createByEncodingId, signed) once an encoding id exists, deletes
// at the provider on terminal/orphan, re-registers on an ingress or master
// change. A reconciler over persisted state rather than a hook in the
// orchestrator's lease-fenced step loop: crash-safe by construction and
// idempotent (a second start finds its rows). The ingress monitor's onChange
// runs a tick immediately so a rotated tunnel URL is re-registered within
// one provider round-trip, not one cadence.
const webhookRegistrar = tenantService(() =>
	createWebhookRegistrar({
		prisma,
		cipher,
		envSecret: env.BITMOVIN_WEBHOOK_SECRET,
		// WP-G G-3 (C37): the account-level Live Encoding Heartbeat hook. Its
		// cadence is Settings → Live (AppSetting `live:heartbeat-webhook`), read AT
		// USE once per tick, with HEARTBEAT_WEBHOOK_INTERVAL_S /
		// HEARTBEAT_WEBHOOK_IDLE_MINUTES as the deployment default (20 s is the
		// provider default, C37; 60 min is ours). `0` / `off` resolves to null: no hook, and an
		// existing one retires as idle — rev414 O1.
		heartbeat: () => readLiveHeartbeatConfig(prisma, process.env),
		heartbeatRolloutEnabledAt: async () =>
			(
				await identityPrisma.organization.findUnique({
					where: { id: requireOrganizationId() },
					select: { createdAt: true },
				})
			)?.createdAt ?? null,
		providerFor: createRegistrarProvider({
			prisma,
			revealBitmovinAccount: async (accountId) => {
				const account = await bitmovinAccounts.get(accountId);
				if (!account) {
					throw new Error("Bitmovin account no longer exists");
				}
				return {
					apiKey: await bitmovinAccounts.revealApiKey(accountId),
					tenantOrgId: account.tenantOrgId,
				};
			},
		}),
	}),
);
const registrarLoop = tenantService(() =>
	createSweepLoop(
		() => webhookRegistrar.tick(),
		(err) =>
			console.error(
				"[webhook-registrar] tick failed (next tick retries):",
				err instanceof Error ? err.message : err,
			),
	),
);

const captureLibrarySources = tenantService(() =>
	createLibraryCaptureSweep({ prisma }),
);
const importLibraryAnalysis = tenantService(() =>
	createAnalysisSweep({
		prisma,
		captureBindings: true,
		readOutput: createStoredAnalysisReader(async (credentialId) => {
			const credential = await credentials.get(credentialId);
			if (!credential) throw new Error("Storage credential no longer exists");
			return createBrowserForCredential(
				{
					provider: credential.provider as BrowserCredential["provider"],
					config: (credential.config ?? {}) as Record<string, unknown>,
					secret: JSON.parse(await credentials.revealSecret(credentialId)),
				},
				{
					readTimeoutMs: 25_000,
					endpointAllowlist:
						process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
							? undefined
							: parseStorageEndpointAllowlist(
									process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
								),
				},
			);
		}),
		providerFor: createAnalysisProvider({
			revealBitmovinAccount: async (accountId) => {
				const account = await bitmovinAccounts.get(accountId);
				if (!account) throw new Error("Bitmovin account no longer exists");
				return {
					apiKey: await bitmovinAccounts.revealApiKey(accountId),
					tenantOrgId: account.tenantOrgId,
				};
			},
		}),
	}),
);
const analysisSweepLoop = tenantService(() =>
	createSweepLoop(
		coordinate("library-analysis", ANALYSIS_SWEEP_INTERVAL_MS, async () => {
			await captureLibrarySources();
			await importLibraryAnalysis();
		}),
		() => console.error("[library-analysis] sweep failed; next tick retries"),
	),
);
runTenantTick(() => analysisSweepLoop.run());
setTenantInterval(
	() => analysisSweepLoop.run(),
	ANALYSIS_SWEEP_INTERVAL_MS,
).unref();

const editingShutdownController = new AbortController();
const editingBrowserFor = async (credentialId: string) => {
	const credential = await credentials.get(credentialId);
	if (!credential) throw new Error("Editing storage credential unavailable");
	return createBrowserForCredential(
		{
			provider: credential.provider as BrowserCredential["provider"],
			config: (credential.config ?? {}) as Record<string, unknown>,
			secret: JSON.parse(await credentials.revealSecret(credentialId)),
		},
		{
			readTimeoutMs: 25_000,
			endpointAllowlist:
				process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
					? undefined
					: parseStorageEndpointAllowlist(
							process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
						),
		},
	);
};
if (vodClipEnabled(process.env)) {
	const vodClipping = tenantService(() =>
		createSweepLoop(
			createVodClippingSweep({
				prisma,
				organizationId: requireOrganizationId(),
				allowNewWork: isOrganizationActive,
				browserFor: editingBrowserFor,
				captureGatewayOrigin: configuredInputCaptureGatewayOrigin(process.env),
				providerFor: async (binding) => {
					const account = await bitmovinAccounts.revealForEncoding(
						binding.accountId,
					);
					return account?.resourceScopeVersion === binding.scopeVersion
						? createVodClipClient(account)
						: null;
				},
			}),
			() => console.error("[vod-clipping] sweep failed; next tick retries"),
		),
	);
	runTenantTick(() => vodClipping.run());
	setTenantInterval(() => vodClipping.run(), 10_000).unref();
}
const editingAsrModel =
	process.env.WHISPER_MODEL_PATH && existsSync(process.env.WHISPER_MODEL_PATH)
		? {
				path: process.env.WHISPER_MODEL_PATH,
				sha256: process.env.WHISPER_MODEL_SHA256 ?? DEFAULT_ASR_MODEL_SHA256,
			}
		: undefined;
let editingCaptionModelHash: string | undefined;
let editingCaptionSelection: LocalCaptionTranslationSelection | undefined;
let editingGpuGate: ReturnType<typeof createClipEditingRuntimeGate> | undefined;
const editingInventoryReader =
	process.env.BITOVP_LOCAL_SEMANTIC_ENABLED === "1"
		? wakePublisher.duplicate({
				connectTimeout: 500,
				commandTimeout: 500,
				enableOfflineQueue: false,
				autoResendUnfulfilledCommands: false,
				maxRetriesPerRequest: 0,
			})
		: undefined;
editingInventoryReader?.on("error", () => {});
const editingWorkQueue = createEditingWorkQueue();
const editingSweepLoop = createConfiguredLibraryEditing(
	process.env,
	(editingSemanticConfiguration) => {
		const captionSelection = readLocalCaptionTranslationSelection(
			editingSemanticConfiguration,
		);
		editingCaptionSelection = captionSelection;
		editingCaptionModelHash = hashEditingEvidence(captionSelection.identity);
		const connectionHash = localSemanticConnectionHash(
			editingSemanticConfiguration,
			editingCaptionModelHash,
		);
		const gpuGate = createClipEditingRuntimeGate(
			editingSemanticConfiguration,
			captionSelection,
		);
		const storyEngine = (target?: LocalSemanticTarget) =>
			createLocalStoryEngine({
				prisma,
				config: editingSemanticConfiguration,
				model: editingAsrModel,
				ffmpegPath: env.FFMPEG_PATH,
				target,
			});
		const processLibraryProduction = tenantService(() =>
			createLibraryMediaTaskSweep({
				canClaim: async (organizationId, identity) => {
					const storyTarget = identity?.localStoryModel?.target;
					const captionModel = identity?.captionTranslationModel;
					const captionTarget =
						captionModel && "target" in captionModel
							? captionModel.target
							: undefined;
					const target = storyTarget ?? captionTarget;
					if (!target) return gpuGate.canClaim(organizationId);
					if (
						(identity?.localStoryModel && !storyTarget) ||
						(captionModel && !captionTarget)
					) {
						if (!(await gpuGate.canClaim(organizationId)))
							return "TARGET_WAITING";
					}
					if (
						storyTarget &&
						captionTarget &&
						!localSemanticTargetsEqual(storyTarget, captionTarget)
					)
						return "TARGET_RETIRED";
					if (!editingInventoryReader) return "TARGET_WAITING";
					try {
						const key = localSemanticInventoryKey(
							await connectionHash,
							organizationId,
						);
						const raw = await editingInventoryReader.get(key);
						const now = Date.now();
						const inventory = localSemanticInventoryView(
							raw,
							organizationId,
							editingSemanticConfiguration.profile,
							now,
						);
						return pinnedLocalSemanticAdmission(inventory, target, now);
					} catch {
						return "TARGET_WAITING";
					}
				},
				prisma,
				browserFor: editingBrowserFor,
				model: editingAsrModel,
				generate: createLibraryGenerationHandler({
					prisma,
					model: editingAsrModel,
					ffmpegPath: env.FFMPEG_PATH,
					localStoryEngine: storyEngine(),
					localStoryEngineForTarget: storyEngine,
					captionAligner: alignSelectedCaptionSegments,
					preflight: async (parameters, signal, hasAudio) => {
						const components = nativeGenerationComponents(parameters, hasAudio);
						const result = await probeNativeEditingRuntime({
							components,
							signal,
						});
						if (signal.aborted) throw new MediaOperationError("CANCELED");
						assertNativeGenerationReady(result, components);
					},
					captionTranslator: createConfiguredLocalCaptionTranslator({
						prisma,
						config: editingSemanticConfiguration,
						selection: captionSelection,
					}),
					captionTranslatorForTarget: (target) =>
						createConfiguredLocalCaptionTranslator({
							prisma,
							config: editingSemanticConfiguration,
							selection: readLocalCaptionTranslationSelection(
								editingSemanticConfiguration,
								{},
								target,
							),
						}),
				}),
				signal: editingShutdownController.signal,
				concurrency: 1,
			}),
		);
		const processLibraryEditing = tenantService(() =>
			createLibraryEditingSweep({
				canClaim: gpuGate.canClaim,
				prisma,
				signal: editingShutdownController.signal,
				browserFor: async (credentialId) => {
					const credential = await credentials.get(credentialId);
					if (!credential)
						throw new Error("Editing storage credential unavailable");
					return createBrowserForCredential(
						{
							provider: credential.provider as BrowserCredential["provider"],
							config: (credential.config ?? {}) as Record<string, unknown>,
							secret: JSON.parse(await credentials.revealSecret(credentialId)),
						},
						{
							readTimeoutMs: 25_000,
							endpointAllowlist:
								process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS === undefined
									? undefined
									: parseStorageEndpointAllowlist(
											process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS,
										),
						},
					);
				},
			}),
		);
		const sweepLoop = tenantService(() =>
			createSweepLoop(
				editingWorkQueue.createCycle(async () => {
					await processLibraryEditing();
					await processLibraryProduction();
				}, editingShutdownController.signal),
				() =>
					console.error("[library-editing] sweep failed; next tick retries"),
			),
		);
		editingGpuGate = gpuGate;
		gpuGate.start();
		return sweepLoop;
	},
);
const editingRuntimeHeartbeat = startLocalSemanticHeartbeat({
	env: process.env,
	captionModelHash: editingCaptionModelHash,
	initialized: Boolean(editingSweepLoop),
	clipAvailability: () =>
		editingGpuGate?.observation() ?? {
			version: "local-clip-availability-v2",
			checkedAt: 0,
			code: "UNAVAILABLE",
		},
	publish: (keys, row, ttlMs) =>
		wakePublisher.eval(
			PUBLISH_LOCAL_SEMANTIC_HEARTBEAT,
			2,
			keys.times,
			keys.records,
			row.instanceId,
			JSON.stringify(row),
			row.observedAt,
			ttlMs,
		),
	remove: (keys, instanceId) =>
		wakePublisher.eval(
			REMOVE_LOCAL_SEMANTIC_HEARTBEAT,
			2,
			keys.times,
			keys.records,
			instanceId,
		),
}).catch(() => ({ stop: async () => {} }));
const editingInventoryPublisher =
	process.env.BITOVP_LOCAL_SEMANTIC_ENABLED === "1"
		? wakePublisher.duplicate({
				connectTimeout: LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS,
				commandTimeout: LOCAL_SEMANTIC_INVENTORY_WRITE_TIMEOUT_MS,
				enableOfflineQueue: false,
				autoResendUnfulfilledCommands: false,
				maxRetriesPerRequest: 0,
			})
		: undefined;
editingInventoryPublisher?.on("error", () => {});
const editingRuntimeDiagnostics = startLocalSemanticDiagnostics({
	env: process.env,
	nativeProbe: (signal) => probeNativeEditingRuntime({ signal }),
	captionModelHash: editingCaptionModelHash,
	captionSelection: editingCaptionSelection,
	claim: (keys) => wakePublisher.rpop(keys.requests),
	publishInventory: editingInventoryPublisher
		? (key, record, deadline) =>
				editingInventoryPublisher.eval(
					PUBLISH_LOCAL_SEMANTIC_INVENTORY,
					1,
					key,
					record.observedAt,
					LOCAL_SEMANTIC_INVENTORY_TTL_MS,
					JSON.stringify(record),
					deadline,
				)
		: undefined,
	publish: (keys, result, inventoryReceipt) =>
		wakePublisher.eval(
			PUBLISH_LOCAL_SEMANTIC_DIAGNOSTIC,
			inventoryReceipt ? 3 : 2,
			keys.active,
			`${keys.results}${result.requestId}`,
			...(inventoryReceipt
				? [`${keys.inventoryResults}${result.requestId}`]
				: []),
			result.requestId,
			JSON.stringify(result),
			...(inventoryReceipt ? [JSON.stringify(inventoryReceipt)] : []),
		),
}).catch(() => ({ stop: async () => {} }));
const editingChoiceDiagnostics = startLocalStoryChoiceDiagnostics({
	env: process.env,
	initialized: Boolean(editingSweepLoop),
	captionModelHash: editingCaptionModelHash,
	captionSelection: editingCaptionSelection,
	claim: (keys) => wakePublisher.rpop(keys.requests),
	publish: (keys, result) =>
		wakePublisher.eval(
			PUBLISH_LOCAL_STORY_CHOICE_DIAGNOSTIC,
			2,
			keys.active,
			`${keys.results}${result.requestId}`,
			result.requestId,
			JSON.stringify(result),
		),
}).catch(() => ({ stop: async () => {} }));
if (editingSweepLoop) {
	runTenantTick(() => editingSweepLoop.run());
	setTenantInterval(() => editingSweepLoop.run(), 5_000).unref();
} else if (process.env.BITOVP_LOCAL_SEMANTIC_ENABLED === "1") {
	console.error(
		"[library-editing] disabled; local semantic initialization unavailable",
	);
}

const ingressMonitor = tenantService(() =>
	createIngressMonitor({
		prisma,
		config: parseIngressConfig(process.env),
		emitEvent,
		onChange: () => registrarLoop.run(),
	}),
);
const ingressLoop = tenantService(() =>
	createSweepLoop(
		() => ingressMonitor.tick(),
		(err) =>
			console.error(
				"[ingress] resolve tick failed (next tick retries):",
				err instanceof Error ? err.message : err,
			),
	),
);
runTenantTick(() => ingressLoop.run());
setTenantInterval(() => ingressLoop.run(), INGRESS_RESOLVE_INTERVAL_MS).unref();

// : the usage statistics sweep — Bitmovin's daily VOD / live encoding
// statistics per account, with a routine 90-day initial window. Older aggregate
// history uses the explicit backfill queue. In-process interval, best-effort, next tick retries;
// the first run is delayed so a boot is not a burst of provider reads.
const usageProviderFor = tenantService(() =>
	createUsageStatisticsProvider({
		revealBitmovinAccount: async (accountId) => {
			const account = await bitmovinAccounts.get(accountId);
			if (!account) {
				throw new Error("Bitmovin account no longer exists");
			}
			return {
				apiKey: await bitmovinAccounts.revealApiKey(accountId),
				tenantOrgId: account.tenantOrgId,
			};
		},
	}),
);
const runUsageSweep = coordinate("usage", USAGE_SWEEP_INTERVAL_MS, async () => {
	if (!(await isOrganizationActive())) return;
	return sweepUsageStatistics({ prisma, providerFor: usageProviderFor })
		.then((stats) => {
			if (stats.rowsUpserted > 0 || stats.errors.length > 0) {
				console.log(
					`[usage-sweep] accounts=${stats.accounts} rows=${stats.rowsUpserted} skipped=${stats.skippedNoDate} errors=${stats.errors.length}`,
				);
			}
		})
		.catch((err) => console.error("[usage-sweep] tick failed:", err));
});
scheduleUsageSweep(() => runTenantTick(runUsageSweep));
runTenantTick(() => registrarLoop.run());
setTenantInterval(
	() => registrarLoop.run(),
	REGISTRATION_RECONCILE_INTERVAL_MS,
).unref();

const resolveStorageCredential =
	createWorkerStorageCredentialResolver(credentials);

// Shared by the VOD orchestrator and the live channel worker — both replay
// compiled step logs through the same executor/sdk-ops boundary.
const processorDeps: LiveChannelDeps = {
	prisma,
	emitEvent,
	wakeSleep,
	enqueueFeederJob: (job) => enqueueFeederJob(feederQueue, job),
	async revealBitmovinAccount(accountId) {
		const access = await bitmovinAccounts.revealForEncoding(accountId);
		if (!access) throw new Error("Bitmovin account no longer exists");
		return access;
	},
	resolveCredential: resolveStorageCredential,
	// The exported factory, not an inline lambda: make-sdk.ts is the SAME
	// function object make-sdk.test.ts drives to the wire, so the dropped-
	// argument defect that shipped here once (review of PR #163, Mutation A)
	// now fails a test instead of a production run.
	makeSdk: makeWorkerSdk(prisma),
	journalResetEncoding: (entityKey, encodingId, accountId) =>
		appendResetCleanupEncoding(
			prisma,
			cipher,
			entityKey,
			encodingId,
			accountId,
		),
	acknowledgeResetEntity: async (entityKey, ownerToken) => {
		await acknowledgeResetCleanupEntity(prisma, cipher, entityKey, ownerToken);
	},
	sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	pollIntervalMs: 10_000,
	// Generous VOD ceiling; live AWAIT_RUNNING typically resolves in
	// minutes, but a stuck QUEUED start should fail by timeout, not hang.
	pollTimeoutMs: 4 * 60 * 60 * 1000,
	now: () => new Date().toISOString(),
};

// The orchestrator gets the VMAF trigger as its VOD completion hook; the
// live-channel processor does not (live → VOD VMAF is a later PR).
const orchestrate = tenantService(() =>
	createOrchestratorProcessor({
		...processorDeps,
		validateInputPreparation: async (plan) => {
			if (plan.renditions.some((r) => r.codec === "AUDIO_PASSTHROUGH")) {
				if (
					!process.env.BITOVP_CAPTURE_INPUT_BASE_URL ||
					(process.env.BITOVP_CAPTURE_INPUT_SECRET?.length ?? 0) < 32
				)
					throw new Error("INPUT_CAPTURE_CONFIGURATION_INVALID");
				await resolveInspectedAudioSource(
					prisma,
					requireOrganizationId(),
					plan,
				);
				return;
			}
			await verifyInputTimelinePreparation({
				plan,
				organizationId: requireOrganizationId(),
				allowExpired: true,
				findTask: (id) =>
					prisma.vodInputPreviewTask.findUnique({ where: { id } }),
				browserFor: editingBrowserFor,
				signal: AbortSignal.any([
					editingShutdownController.signal,
					AbortSignal.timeout(120_000),
				]),
			});
		},
		captureIngestInput: createEncodingInputCapture({
			prisma,
			browserFor: editingBrowserFor,
			config:
				process.env.BITOVP_CAPTURE_INPUT_BASE_URL &&
				process.env.BITOVP_CAPTURE_INPUT_SECRET
					? {
							baseUrl: process.env.BITOVP_CAPTURE_INPUT_BASE_URL,
							secret: process.env.BITOVP_CAPTURE_INPUT_SECRET,
						}
					: null,
		}),
		onVodFinished: vmafTrigger,
		watchVodEncoding: tenantVodEncodingWake(wakeBus),
		// Wrapped, not passed by reference: the capability is declared further
		// down (it needs the resolved model dir), and this closure resolves the
		// binding when a JOB arrives — long after module init.
		vmafModelAvailable: (model: string) => vmafRuntime.isModelAvailable(model),
	}),
);
const liveChannel = tenantService(() =>
	createLiveChannelProcessor({
		...processorDeps,
		//  — the slate compatibility gate's measuring instrument.
		// Wrapped for the SAME reason `vmafModelAvailable` above is: the runner
		// and work dir are declared further down, and this closure resolves the
		// bindings when a REGISTRATION arrives, long after module init.
		probeStorageObject: (args) =>
			createBoundedObjectProbe({
				resolveCredential: processorDeps.resolveCredential,
				runner: vmafRunner,
				ffprobePath: env.FFPROBE_PATH,
				workDir: join(vmafWorkDir, requireOrganizationId()),
			})(args),
		// : the scheduled slate's preparer, resolved at call time for the
		// same late-binding reason.
		prepareSlate: (args) => slatePreparer()(args),
	}),
);
// Alert transitions  ride the heartbeat sweep — no new poller.
// review-83b I2: the alert engine's staleness math MUST use the sweep's
// REAL interval — two same-value constants ~200 lines apart meant raising
// the sweep to 60s would false-CRIT every healthy channel. One constant —
// now declared in heartbeat-cadence.ts (review-260 127-A9 moved it so the
// #127 vouching-window coupling could import the real value in a test);
// this engine and the repeatable-job registration below both read it.
const alertEngine = tenantService(() =>
	createAlertEngine({
		prisma,
		emitEvent,
		now: () => new Date(),
		sweepIntervalMs: HEARTBEAT_SWEEP_INTERVAL_MS,
		heartbeatHistoryRetentionMs: HEARTBEAT_RETENTION_MS,
	}),
);
// review-83b C1: the stranded-alert escape — resolves open events whose
// channel/rule left the engine's reach, once per sweep.
const resolveOrphanedAlerts = tenantService(() =>
	createOrphanResolver({
		prisma,
		emitEvent,
		now: () => new Date(),
	}),
);
// The per-run heartbeat summary (retention is 7 days; a run keeps its summary
// past that) — written once per ended run, a few runs per sweep tick.
const summarizeEndedRuns = tenantService(() =>
	createRunHeartbeatSummarizer({
		prisma,
		now: processorDeps.now,
	}),
);
const liveHeartbeatSweepInner = tenantService(() =>
	createLiveHeartbeatSweep({
		...processorDeps,
		alertEngine,
		resolveOrphanedAlerts,
		summarizeEndedRuns,
		schedulePushSilence: async (check) => {
			const deadline = Date.parse(check.deadlineAt);
			await enqueueVerifiedWebhook(
				{ kind: "silence", ...check },
				{
					jobId: `push-deadline-${check.runId}-${check.registrationId}-${check.providerWebhookId}-${deadline}`,
					delay: Math.max(0, deadline - Date.now()),
				},
			);
		},
	}),
);
const inboundConsumer = tenantService(() =>
	createInboundConsumer({
		prisma,
		now: () => new Date(),
		async deliver(row) {
			if (row.eventType === "LIVE_ENCODING_HEARTBEAT") {
				await liveHeartbeatSweepInner.receivePush(row);
				return;
			}
			const wake = await readInboundEncodingWake(prisma, row);
			if (!wake) return;
			if (wake.liveTerminalRunId) {
				await liveHeartbeatSweepInner.reconcileLifecycle(
					wake.liveTerminalRunId,
					wake.encodingId,
				);
			}
			await wakePublisher.publish(
				`${WAKE_CHANNEL_PREFIX}${requireOrganizationId()}:${wake.encodingId}`,
				wake.vodTerminal ? "vod-terminal" : "poll",
			);
		},
	}),
);
/**
 * Audit F63-RUN-009, the boot half. The failure-time stop above runs
 * in-process, so a worker that is itself dying never makes it — and every job
 * stranded before that code existed has nobody to make it at all. Bounded
 * rotating passes at boot and every60s; RUNNING/QUEUED are deliberately
 * out of scope, because a live worker owns those.
 */
const reconcileUnstoppedEncodings = tenantService(() =>
	createUnstoppedEncodingReconciler(processorDeps),
);
const recoverVODManifestStops = tenantService(() =>
	createManifestStopRecovery({
		prisma,
		queue: orchestratorProducerQueue,
		now: () => new Date(),
	}),
);
const orphanEncodingSweep = () =>
	reconcileUnstoppedEncodings()
		.then((stopped) => {
			if (stopped > 0) {
				console.warn(
					`[orchestrator] requested STOP for ${stopped} orphan Bitmovin encoding(s); provider terminal confirmation is separate`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[orchestrator] unstopped-encoding reconcile failed:",
				err instanceof Error ? err.message : err,
			),
		);
const vodRecoverySweep = tenantService(() =>
	createSweepLoop(async () => {
		await Promise.all([
			orphanEncodingSweep(),
			recoverVODManifestStops().catch(() =>
				console.error(
					"[orchestrator] manifest stop recovery could not enqueue",
				),
			),
		]);
	}),
);
setTenantInterval(() => vodRecoverySweep.run(), 60_000).unref();
runTenantTick(() => vodRecoverySweep.run());
const reconcileUncertainStops = tenantService(() =>
	createUncertainStopReconciler(processorDeps, (job, activeTargets) =>
		liveChannel(job, undefined, false, activeTargets),
	),
);
const reconcileExpiredRestarts = tenantService(() =>
	createExpiredRestartReconciler(processorDeps.prisma, processorDeps.emitEvent),
);
const uncertainStopLoop = tenantService(() =>
	createSweepLoop(async () => {
		await reconcileUncertainStops();
		await reconcileExpiredRestarts();
	}),
);
setTenantInterval(() => uncertainStopLoop.run(), 60_000).unref();
runTenantTick(() => uncertainStopLoop.run());
// : the SAME stranding, storage-inspection pipeline — same
// claim shape (PENDING → RUNNING), same queue discriminator (jobId = row
// id), no DELETE route and a status-blind 30-day prune as the only exit.
// Same cadence as the VMAF reconciler and for the same review-3 I3 reason.
const reconcileStrandedInspections = tenantService(() =>
	createStrandedInspectionReconciler({
		prisma,
		queue: storageInspectQueue,
	}),
);
const strandedInspectionSweep = coordinate("inspection", 60_000, () => {
	return reconcileStrandedInspections()
		.then((retired) => {
			if (retired > 0) {
				console.warn(
					`[inspect] retired ${retired} stranded RUNNING inspection(s) — their worker went away`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[inspect] stranded-inspection reconcile failed (inspections still work):",
				err instanceof Error ? err.message : err,
			),
		);
});
setTenantInterval(strandedInspectionSweep, 60_000).unref();
runTenantTick(() => strandedInspectionSweep());
// Review-336 I1: a channel whose provisioning lease went stale with no
// takeover is wedged in PROVISIONING — no sweep, action or retry reached it.
// This sweep CAS-flips it to ERROR (exact-token fence), releases the lease and
// retires its transitional run, so "start" works again.
const abandonedLeaseSweep = () =>
	reconcileAbandonedLeases(prisma, new Date())
		.then((flipped) => {
			if (flipped > 0) {
				console.warn(
					`[live] released ${flipped} abandoned provisioning lease(s) — channel(s) marked ERROR, run(s) retired, start unblocked`,
				);
			}
		})
		.catch((err) => console.error("[live] abandoned-lease sweep failed:", err));
setTenantInterval(abandonedLeaseSweep, ABANDONED_LEASE_SWEEP_MS).unref();
runTenantTick(() => abandonedLeaseSweep());
// : runs stranded mid-transition under an ERROR channel — the
// signature no healthy transition can produce — blocked every restart via
// the one-live-run-per-channel index. One-shot covers history; the reaper
// now retires the run with the channel going forward.
runTenantTick(() =>
	createStrandedRunReconciler({ prisma })()
		.then((retired) => {
			if (retired > 0) {
				console.warn(
					`[live] retired ${retired} stranded transitional run(s) under ERROR channels — restarts unblocked`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[live] stranded-run reconcile failed (channels still work):",
				err instanceof Error ? err.message : err,
			),
		),
);
// One-shot on startup : marker-guarded, so an operator who
// deletes the defaults keeps their empty table.
runTenantTick(() =>
	seedDefaultAlertRules({ prisma }).catch((err) =>
		console.error(
			"[alerts] default seed failed (alerts still work, just unseeded):",
			err instanceof Error ? err.message : err,
		),
	),
);
// : the inspection age-prune rides the same 30s sweep tick.
// Fire-and-forget with a logged error — a prune failure must never break
// heartbeats (the same best-effort discipline as heartbeat-history writes).
const pruneInspections = tenantService(() =>
	createInspectionPrune({
		prisma,
		retentionDays: env.INSPECTION_RETENTION_DAYS,
		now: processorDeps.now,
	}),
);
const liveHeartbeatSweep = async () => {
	pruneInspections().catch((err) =>
		console.error(
			"[storage-inspect] retention prune failed:",
			err instanceof Error ? err.message : err,
		),
	);
	return liveHeartbeatSweepInner();
};

// Feeder-manager (P3-PR3): supervised ffmpeg loops pushing storage MP4s
// into live channels. Binaries resolve via FFMPEG_PATH/FFPROBE_PATH; the
// spool defaults under the OS tmpdir.
const WORKER_HOSTNAME = hostname();
/**
 * this worker INSTANCE, which is what a feeder ownership lease is
 * held by. The nonce is what makes each BOOT distinct — a restarted worker can
 * be handed the same pid, and a lease held by "whatever used to be 4711" is a
 * lease held by nobody.
 */
const WORKER_INSTANCE_ID = feederOwnerId({
	hostname: WORKER_HOSTNAME,
	pid: process.pid,
	nonce: randomUUID().slice(0, 8),
});
const feederCommandReader = createNodeProcessCommandReader();
/** Orphan-push sweep cadence (same 60s as the stranded-report reconcilers). */
const FEEDER_ORPHAN_SWEEP_MS = 60_000;
// The feeder spools its source and the normalized loop here; the live VMAF
// processor reads the loop from the same place when both run in this process.
const feederSpoolDir = env.FEEDER_SPOOL_DIR ?? join(tmpdir(), "bitovp-feeder");

const feederProcessor = tenantService(() =>
	createFeederProcessor({
		prisma,
		emitEvent,
		resolveCredential: processorDeps.resolveCredential,
		runner: createNodeProcessRunner(),
		ffmpegPath: env.FFMPEG_PATH,
		ffprobePath: env.FFPROBE_PATH,
		spoolDir: join(feederSpoolDir, requireOrganizationId()),
		// Persisted next to every pid: a bare number is only signallable on the
		// host that minted it (audit 2026-08-29 CRITICAL-2).
		hostname: WORKER_HOSTNAME,
		// : the holder of every ownership lease this process claims.
		ownerId: WORKER_INSTANCE_ID,
		sleep: processorDeps.sleep,
		now: processorDeps.now,
		// Orphan reaping on registry-miss stops (worker restarted mid-push) and
		// on TERMINAL rows that still record an unreclaimed pid: the processor
		// runs its verified kill ladder through this (signal 0 probes existence).
		killPid: (pid, signal) => process.kill(pid, signal),
		// Pid-reuse veto for that ladder — reads /proc/<pid>/cmdline (no `ps` in
		// this image) so a recycled number is recognised as not ours.
		readProcessCommand: feederCommandReader,
	}),
);
// Audit 2026-08-29 CRITICAL-2, boot half: a START job that died OUTSIDE the
// processor leaves a `-stream_loop -1` ffmpeg pushing forever — the child
// survives the worker that spawned it, and no product path reached it. This
// sweep kills what THIS host left behind (queue-dead job + identity-matched
// command line only) and records the proof on the row.
//
// On a tick, not only at boot, for the review-3 I3 reason the VMAF reconciler
// records: at boot the killed job is often still in BullMQ's `active` list
// (the stalled sweep that reclaims it has not run yet), so a one-shot would
// skip exactly the case it exists for and "fixed after two restarts" is not
// fixed.
const reconcileFeederOrphans = tenantService(() =>
	createFeederOrphanReconciler({
		prisma,
		queue: feederQueue,
		hostname: WORKER_HOSTNAME,
		killPid: (pid, signal) => process.kill(pid, signal),
		readProcessCommand: feederCommandReader,
		sleep: processorDeps.sleep,
		now: processorDeps.now,
		emitEvent,
	}),
);
const feederOrphanSweep = () => {
	reconcileFeederOrphans()
		.then((reclaimed) => {
			if (reclaimed > 0) {
				console.warn(
					`[feeder] reclaimed ${reclaimed} orphaned push(es) left by dead start job(s) — their ffmpeg was still pushing into a live ingest`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[feeder] orphan reconcile failed (feeders still work):",
				err instanceof Error ? err.message : err,
			),
		);
};
setTenantInterval(feederOrphanSweep, FEEDER_ORPHAN_SWEEP_MS).unref();
runTenantTick(() => feederOrphanSweep());

// , audit 2026-08-29 HIGH-5: resume feeder sessions whose owner
// stopped renewing its lease.
//
// This is the half the orphan sweep above CANNOT do. That one acts on pids
// minted on THIS host, so a session lost with another replica — or with the
// outgoing pod of a rolling deploy — had no path back at all: the registry
// that knew about it died with the process, and the BullMQ job that carried it
// is only classifiable by a worker on the same queue. The lease is a fact in
// the DATABASE, so any worker can see that a push has been unattended for
// three renewal windows and take it.
//
// On the same 60s tick as its sibling, and like it also at boot — though the
// boot pass will NOT usually see this host's own sessions: their last renewal
// is at most one interval old, so they stay protected for the takeover window
// and a later tick picks them up. What the boot pass does catch is what a
// LONG outage left behind, here or on any other host, and it costs one query.
const FEEDER_TAKEOVER_SWEEP_MS = 60_000;
const feederTakeoverSweep = () => {
	feederProcessor
		.takeOverStale()
		.then((ids) => {
			if (ids.length > 0) {
				console.warn(
					`[feeder] took over ${ids.length} session(s) whose owner stopped renewing its lease: ${ids.join(", ")}`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[feeder] ownership takeover sweep failed (the next tick retries):",
				err instanceof Error ? err.message : err,
			),
		);
};
setTenantInterval(feederTakeoverSweep, FEEDER_TAKEOVER_SWEEP_MS).unref();
runTenantTick(() => feederTakeoverSweep());

// VOD VMAF runner (P4-PR3): downloads each qc/<key>.mp4 mirror + the source
// and scores them with the image's libvmaf ffmpeg. Reuses the same process
// runner, binaries, and credential resolution as the feeder; the work dir
// defaults under the OS tmpdir.
const vmafWorkDir = env.VMAF_WORKDIR ?? join(tmpdir(), "bitovp-vmaf");
const vmafRunner = createNodeProcessRunner();
const vmafRuntime = await createVmafWorkerServices({
	mode: env.VMAF_QUEUE_OWNER === "dedicated" ? "producer" : "worker",
	env,
	prisma,
	cipher,
	processorDeps,
	emitEvent,
	orchestratorProducerQueue,
	vmafRunner,
	wakePublisher,
	vmafWorkDir,
	feederSpoolDir,
});
// VMAF cleanup uses host-specific cloud permissions. Every worker must be
// able to recover billable resources independently, including during Redis outages.
const cloudReconcile = () =>
	vmafRuntime
		.reconcileCloud()
		.catch(() =>
			console.error("[vmaf:cloud] resource reconciliation needs attention"),
		);
setTenantInterval(cloudReconcile, 30_000).unref();
void runTenantTick(() => cloudReconcile());

// Storage inspection (P5): bounded ffprobe over one customer object, so the
// storage browser can say what a file actually is before it becomes an input.
// Shares the VMAF work dir, process runner and credential resolution; the
// slice it downloads is removed in a finally (never keep customer bytes).
const storageInspectProcessor = tenantService(() =>
	createStorageInspectProcessor({
		prisma,
		resolveCredential: processorDeps.resolveCredential,
		runner: vmafRunner,
		ffprobePath: env.FFPROBE_PATH,
		workDir: join(vmafWorkDir, requireOrganizationId()),
		now: processorDeps.now,
	}),
);

const vodInputPreviewShutdown = new AbortController();
const vodInputPreviewRoot =
	process.env.VOD_INPUT_PREVIEW_DIR ??
	join(tmpdir(), "bitovp-vod-input-previews");
const vodInputPreviewReservation =
	createVodInputPreviewReservation(wakePublisher);
const vodInputPreviewProcessor = tenantService(() =>
	createVodInputPreviewProcessor({
		prisma,
		browserFor: editingBrowserFor,
		workDir: vodInputPreviewRoot,
		ffmpegPath: env.FFMPEG_PATH,
		ffprobePath: env.FFPROBE_PATH,
		signal: vodInputPreviewShutdown.signal,
		reserve: vodInputPreviewReservation,
	}),
);
const vodInputPreviewSweep = tenantService(() =>
	createVodInputPreviewSweep({
		prisma,
		queue: vodInputPreviewQueue,
		workDir: vodInputPreviewRoot,
		organizationId: requireOrganizationId(),
	}),
);
const vodInputPreviewSweepLoop = tenantService(() =>
	createSweepLoop(vodInputPreviewSweep, () =>
		console.error("[vod-input-preview] recovery/cleanup will retry"),
	),
);
runTenantTick(() => vodInputPreviewSweepLoop.run());
setTenantInterval(() => vodInputPreviewSweepLoop.run(), 30_000).unref();

// : slate normalization + registration. Shares the work dir, runner
// and credential resolution with the inspection above; every customer byte
// it downloads or produces is removed in a finally (`slate/prepare.ts`).
const slatePreparer = () =>
	createSlatePreparer({
		prisma,
		resolveCredential: processorDeps.resolveCredential,
		probeObject: createBoundedObjectProbe({
			resolveCredential: processorDeps.resolveCredential,
			runner: vmafRunner,
			ffprobePath: env.FFPROBE_PATH,
			workDir: join(vmafWorkDir, requireOrganizationId()),
		}),
		runner: vmafRunner,
		ffmpegPath: env.FFMPEG_PATH,
		workDir: join(vmafWorkDir, requireOrganizationId()),
	});
const slateNormalizeProcessor = tenantService(() =>
	createSlateNormalizeProcessor({
		prisma,
		prepare: (args) => slatePreparer()(args),
		revealBitmovinAccount: processorDeps.revealBitmovinAccount,
		makeSdk: processorDeps.makeSdk,
		resolveCredential: processorDeps.resolveCredential,
		now: () => new Date(processorDeps.now()),
		sleep: processorDeps.sleep,
		pollIntervalMs: processorDeps.pollIntervalMs,
	}),
);
const slateNormalizePromoter = tenantService(() =>
	createSlateNormalizePromoter({
		prisma,
		allowNewWork: isOrganizationActive,
		now: () => new Date(processorDeps.now()),
		// The epoch in the job id scopes BullMQ's dedupe to ONE enqueue: a row
		// re-queued after waiting must be a runnable job, not a completed one.
		enqueue: async (slateNormalizationId) => {
			await slateNormalizeQueue.add(
				"slate-normalize",
				{ slateNormalizationId },
				{
					jobId: `slate-normalize-${slateNormalizationId}-${Date.now()}`,
					attempts: 1,
					removeOnComplete: 1000,
					removeOnFail: 1000,
				},
			);
		},
	}),
);

const notifyProcessor = tenantService(() =>
	createNotifyProcessor({
		prisma,
		revealWebhookUrl: async (credentialId) => {
			const secret = JSON.parse(
				await credentials.revealSecret(credentialId),
			) as {
				url?: string;
			};
			if (!secret.url) {
				throw new Error("notification credential carries no url");
			}
			return secret.url;
		},
		// executor.ts parity (review-183 I1): loadEnv filters "" to undefined, so
		// an undefined-passthrough made the unset default skip the check SILENTLY
		// and the "empty-but-configured" branch unreachable in production. Always
		// an array; [] warns-and-delivers like every other worker egress point.
		egressAllowlist: () =>
			parseSecretEgressAllowlist(env.SECRET_EGRESS_ALLOWED_HOSTS),
	}),
);

const stopNotificationLoop = tenantService(() =>
	createSweepLoop(
		createStopNotificationSweep(prisma, notifyProcessor, env.PUBLIC_BASE_URL),
	),
);
setTenantInterval(() => stopNotificationLoop.run(), 5_000).unref();
runTenantTick(() => stopNotificationLoop.run());

//  PR4 — startup-probe batches. Probes ride the NORMAL live
// queue for provision/stop; this processor only orchestrates around them.
const enqueueLiveJob = async (
	job: { liveChannelId: string; action: string },
	dedupeId: string,
) => {
	await liveChannelQueue.add("live-channel", job, {
		jobId: dedupeId,
		attempts: 5,
		backoff: { type: "exponential", delay: 5_000 },
		removeOnComplete: 1000,
		removeOnFail: 1000,
	});
};
const sweepAbandonedProbes = tenantService(() =>
	createAbandonedProbeSweep(prisma),
);
const processProbeBatch = tenantService(() =>
	createProbeBatchProcessor({
		prisma,
		enqueueLiveJob,
		readLiveJob: (jobId) => liveChannelQueue.getJob(jobId),
		resolveCredential: processorDeps.resolveCredential,
	}),
);

const handlers = createHandlers({
	usageStatistics: tenantService(() =>
		createUsageBackfillProcessor({
			prisma,
			providerFor: usageProviderFor,
		}),
	),
	orchestrate,
	liveChannel,
	liveHeartbeatSweep,
	feeder: (jobData) => feederProcessor.process(jobData),
	vmaf: vmafRuntime.dispatchVmaf,
	storageInspect: (jobData) => storageInspectProcessor(jobData),
	vodInputPreview: (jobData) => vodInputPreviewProcessor(jobData),
	notify: (jobData) => notifyProcessor({ data: jobData }),
	verifiedWebhook: async (jobData) => {
		const work = verifiedWebhookJobSchema.parse(jobData);
		if (work.kind === "receipt") await inboundConsumer(work.eventId);
		else await liveHeartbeatSweepInner.reconcileSilence(work);
	},
	startupProbe: (jobData) => processProbeBatch(jobData),
	slateNormalize: (job) =>
		job.name === SLATE_NORMALIZE_PROMOTE_JOB
			? slateNormalizePromoter()
			: slateNormalizeProcessor(job.data),
});

// Repeatable heartbeat sweep (PR2 transport: one scheduler job polls every
// RUNNING channel; the dashboard UI lands in PR4). upsert = idempotent
// across worker restarts.
const liveChannelQueue = tenantQueue(
	new Queue(QUEUE_NAMES.liveChannel, {
		connection: { url: env.REDIS_URL },
	}),
);
const startupCancellationLoop = tenantService(() =>
	createSweepLoop(
		async () => {
			await reconcileStartupCancellations(prisma, async (job, jobId) => {
				const existing = await liveChannelQueue.getJob(jobId);
				if (
					existing &&
					["failed", "completed"].includes(await existing.getState())
				)
					await existing.remove();
				await liveChannelQueue.add("live-channel", job, {
					jobId,
					removeOnComplete: 1000,
					removeOnFail: 1000,
				});
			});
		},
		(error) =>
			console.error("[live] startup cancellation recovery failed:", error),
	),
);
setTenantInterval(
	startupCancellationLoop.run,
	ABANDONED_LEASE_SWEEP_MS,
).unref();
runTenantTick(() => startupCancellationLoop.run());

scheduleSystemSweep(
	liveChannelQueue,
	systemSweeps.liveChannel,
	HEARTBEAT_SWEEP_INTERVAL_MS,
).catch((err) =>
	console.error(
		"[worker:liveChannel] failed to schedule heartbeat sweep:",
		err,
	),
);

// : the slate promoter — re-queues rows that waited for the live
// input once the channel reports stream attributes. upsert = idempotent.
scheduleSystemSweep(
	slateNormalizeQueue,
	systemSweeps.slateNormalize,
	SLATE_NORMALIZE_PROMOTE_INTERVAL_MS,
).catch((err) =>
	console.error(
		"[worker:slateNormalize] failed to schedule the promoter:",
		err,
	),
);

// Live schedule sweep : fires ARMED LiveSchedule rows through
// the queue actions above — dispatcher idiom (in-process interval,
// best-effort, next tick retries). 30s matches the heartbeat cadence; a
// schedule is minute-granular, so the tick is never the bottleneck.
//  §3: the origin observer — bitovp's independent delivery-side
// witness, one fixed-cadence sweep (10s tick; per-channel due-at honors
// max(min segmentLength, 10s)). Best-effort like every sweep here.
const originObserver = tenantService(() =>
	createOriginObserver({
		prisma,
		resolveCredential: resolveStorageCredential,
		emitEvent,
	}),
);
// A single origin pass can outlast the interval by several network reads.
// Keep both the process-local latch and renewable per-tenant coordination.
setTenantInterval(
	coordinate("origin", 10_000, () =>
		originObserver().catch((err) =>
			console.error(
				"origin observer failed:",
				err instanceof Error ? err.message : err,
			),
		),
	),
	10_000,
).unref();

// #160 PR4 §4: the out-of-process probe teardown — a dead runner's RUNNING
// probe is stopped by the next minute's pass, independent of any batch job.
// STOP recovery must still run when Redis cannot grant sweep leases.
setTenantInterval(
	() =>
		sweepAbandonedProbes(new Date()).catch((err) =>
			console.error(
				"probe reconcile failed:",
				err instanceof Error ? err.message : err,
			),
		),
	60_000,
).unref();

async function enqueueScheduledLiveJob(job: LiveChannelJob, dedupeId: string) {
	await liveChannelQueue.add("live-channel", job, {
		jobId: dedupeId,
		// review-190 I3/C2: a scheduled action must survive a transient
		// failure (the review-183 C1 lesson — BullMQ's default attempts
		// is 0), and completed sched-* jobs must not pile up in Redis.
		attempts: 5,
		backoff: { type: "exponential", delay: 5_000 },
		removeOnComplete: 1000,
		removeOnFail: 1000,
	});
}

const scheduleSweep = tenantService(() => {
	const readJob = (id: string) => liveChannelQueue.getJob(id);
	const recoverStops = createExhaustedScheduledStopRecovery(
		processorDeps,
		readJob,
		enqueueScheduledLiveJob,
	);
	const recoverStarts = createExhaustedProvisionRecovery(
		prisma,
		readJob,
		enqueueScheduledLiveJob,
		emitEvent,
	);
	return createScheduleSweep({
		readStartJob: readJob,
		recoverExhaustedDeliveries: async () => {
			await recoverStops();
			await recoverStarts(new Date()).catch(() =>
				console.warn("[live] Failed startup queue inspection deferred"),
			);
		},
		prisma,
		allowNewWork: isOrganizationActive,
		enqueue: enqueueScheduledLiveJob,
		emitEvent,
		now: () => new Date(),
		startGraceMinutes: Number(
			process.env.SCHEDULE_START_GRACE_MINUTES ?? DEFAULT_START_GRACE_MINUTES,
		),
	});
});
// : the tick is now TRACKED, so `shutdown` can await a sweep
// that is between its committed claim and its `queue.add` instead of
// closing the queue underneath it.
const scheduleSweepLoop = tenantService(() =>
	createSweepLoop(
		async () => {
			const stats = await scheduleSweep();
			// review-190 re-verify N2: waiting/errors were computed and
			// discarded — a STOP waiting on a wedged channel was silent.
			if (
				stats.errors > 0 ||
				stats.waiting > 0 ||
				stats.redispatched > 0 ||
				stats.rearmsDropped > 0
			) {
				console.warn(
					`[scheduler] tick: ${stats.waiting} waiting, ${stats.errors} errors, ${stats.redispatched} re-dispatched, ${stats.rearmsDropped} re-arms dropped from the replay queue (fired ${stats.fired}, capStops ${stats.capStops})`,
				);
			}
		},
		(err) =>
			console.error(
				"[scheduler] sweep tick failed (next tick retries):",
				err instanceof Error ? err.message : err,
			),
	),
);
setTenantInterval(() => {
	scheduleSweepLoop.run();
}, SCHEDULE_SWEEP_INTERVAL_MS).unref();
// : the BOOT pass. A worker killed between a schedule row's
// claim and its `queue.add` leaves the action recoverable but unowned; the
// replacement process must pick it up on start, not a tick later — a lost
// STOP is a live encoding still billing.
runTenantTick(() =>
	scheduleSweep
		.dispatchPending()
		.then((count) => {
			if (count > 0) {
				console.warn(
					`[scheduler] boot: re-dispatched ${count} schedule row(s) whose queue handoff was lost`,
				);
			}
		})
		.catch((err) =>
			console.error(
				"[scheduler] boot dispatch recovery failed (the next tick retries):",
				err instanceof Error ? err.message : err,
			),
		),
);

// BullMQ owns the Redis connections (one per worker); it applies the
// blocking-connection settings (maxRetriesPerRequest: null) itself.
// feederManager needs concurrency > 1: a "start" job stays active for the
// entire push (hours), and "stop" jobs must still reach the in-process
// supervisor registry meanwhile. FEEDER_CONCURRENCY comes from core: the
// create route caps admissions at FEEDER_MAX_ACTIVE_SESSIONS (= this − 1)
// so at least one slot is always free for a stop.
/**
 * The orchestrator's concurrency, which was BullMQ's default of 1.
 *
 * An orchestrator job is almost entirely waiting — `await:encoding` polls Bitmovin for
 * minutes, `manifest-await:*` likewise — so a single slot serialises the whole system behind
 * whichever encoding is slowest. With one slot, a verification run submitting 38 scenarios
 * had 6 of them still at `step 0/N (status QUEUED)` when their 900s budget expired: the
 * harness reported INVALID for jobs the worker had never picked up.
 *
 * Found by a real corpus run, and it is a PRODUCT limit rather than a harness one — an
 * operator queueing three encodings from the wizard had exactly the same experience, with no
 * timeout to tell them why. Raised, and overridable, because the right number depends on how
 * many encodings an install runs at once.
 */
const ORCHESTRATOR_CONCURRENCY = Number(
	process.env.ORCHESTRATOR_CONCURRENCY ?? 8,
);

// Through the validated env, NOT `Number(process.env.X ?? DEFAULT)`:
// `Number("")` is 0, BullMQ reads 0 as "never fail", and `??` does not catch
// the empty string a `KEY=` line produces (review-final measured all four
// cases). `loadEnv` strips blanks and coerces, so an unset or blank var
// reaches the default and a garbage one fails loudly at startup.
const MAX_STALLED_COUNT =
	env.WORKER_MAX_STALLED_COUNT ?? DEFAULT_LONG_JOB_MAX_STALLED_COUNT;

const queuedVmafParents = vmafRuntime.admitVmaf(handlers.vmafRunner);
const vmafOwnerRedis = createVmafOwnershipConnection(env.REDIS_URL);
const vmafOwnership = createVmafQueueRegistry(vmafOwnerRedis);
const vmafOwnerConnection = vmafOwnerRedis.connect().catch(() => {});
const failedJobWrites = createWorkDrain();
function startQueueWorker(
	key: QueueKey,
	consume: (job: Job) => Promise<unknown>,
) {
	const worker = new Worker(
		QUEUE_NAMES[key],
		key === "liveChannel"
			? reserveLiveStopCapacity(LIVE_CHANNEL_CONCURRENCY, consume)
			: consume,
		{
			connection: { url: env.REDIS_URL },
			// : BullMQ's default retires a resumable job on its SECOND
			// worker death. See stall-policy.ts for the measurement.
			...stallOptionsFor(key, MAX_STALLED_COUNT),
			...(key === "feederManager" ? { concurrency: FEEDER_CONCURRENCY } : {}),
			...(key === "orchestrator"
				? { concurrency: ORCHESTRATOR_CONCURRENCY }
				: {}),
			...(key === "liveChannel"
				? { concurrency: LIVE_CHANNEL_CONCURRENCY + LIVE_HEARTBEAT_SLOTS }
				: {}),
			// review-183 I3: one slow webhook host must not serialize the bus.
			...(key === "notify" || key === "verifiedWebhook"
				? { concurrency: 4 }
				: {}),
			...(key === "vmafRunner" ? { concurrency: vmafRuntime.concurrency } : {}),
		},
	);
	if (key === "liveChannel" || key === "slateNormalize") {
		const queue =
			key === "liveChannel" ? liveChannelQueue : slateNormalizeQueue;
		const pruneAfterSweep = (job: Job | undefined) => {
			if (job && isTenantSystemSweep(key, job)) {
				void pruneSystemSweepHistory(
					wakePublisher,
					queue,
					systemSweeps[key],
				).catch((error) =>
					console.error(
						`[worker:${key}] failed to prune sweep history:`,
						error,
					),
				);
			}
		};
		worker.on("completed", pruneAfterSweep);
		worker.on("failed", pruneAfterSweep);
	}
	worker.on("ready", () => {
		// The concurrency is part of the line because it is otherwise invisible: the orchestrator
		// ran at BullMQ's default of 1 for the project's whole life, and the only symptom was
		// encodings that appeared to be "slow". An operator should be able to read it off a log.
		console.log(
			`[worker:${key}] listening on "${QUEUE_NAMES[key]}" ` +
				`(concurrency ${worker.opts.concurrency ?? 1}, ` +
				`maxStalledCount ${worker.opts.maxStalledCount ?? 1})`,
		);
	});
	worker.on("failed", (job, err) => {
		if (!job) return;
		const failureMessage = publicStorageDiagnostic(err.message);
		const handled = consumeTenantJob(
			key,
			async (job) => {
				console.error(`[worker:${key}] job ${job?.id} failed:`, failureMessage);
				// A job can die outside the processor (stalled twice, lock lost).
				// Without this, the row wedges in QUEUED/RUNNING and /retry 409s.
				if (key === "orchestrator") {
					const encodingJobId = (job?.data as { encodingJobId?: string })
						?.encodingJobId;
					if (encodingJobId) {
						const fallbackError = redactSecrets(failureMessage);
						await prisma.encodingJob
							.updateMany({
								// Only a row nobody holds — or one whose holder stopped
								// renewing a lease window ago. BullMQ raises `failed` for a
								// delivery that stalled twice regardless of whether a
								// REDELIVERY has since claimed the row and is running
								// correctly ; on status alone this
								// handler ERRORed that winner and stopped its encoding
								// (review-322 C2). Same derivation as the processor's claim.
								where: {
									...claimableWhere(
										encodingJobId,
										["QUEUED", "RUNNING"],
										new Date(),
									),
									// The tenant recovery sweep requeues durable manifest stops
									// even if this BullMQ delivery could not move to delayed.
									NOT: roleManifestStopPendingWhere,
									fileQcPublicationPhase: null,
								},
								// Redacted like every other persisted error string —
								// this is the one path outside the processors.
								// The lease is RELEASED here too (CRITICAL-1): this handler
								// fires when a job died outside the processor, and a retry
								// must be able to claim at once rather than wait out a
								// window nobody is renewing.
								data: {
									status: "ERROR",
									error: fallbackError,
									attemptClaimedAt: null,
								},
							})
							.then(async ({ count }) => {
								// marking the row
								// ERROR stops it wedging, but the ENCODING this job may have
								// started at Bitmovin keeps billing — and the cancel API
								// claims `status in (QUEUED, RUNNING)`, so the write above is
								// what makes every later cancel 409. Nothing else in the
								// product could stop it. Guarded on count so only the handler
								// that actually performed the transition acts.
								if (
									count === 0 &&
									!(await recordAbandonedFileQcStagingFailure(
										prisma,
										encodingJobId,
										fallbackError,
									))
								) {
									return;
								}
								// unattendedOnly: stopping an ATTENDED job's encoding would
								// destroy the documented Retry resume —  measured
								// a stalled job going FINISHED 34/34 in seventy seconds,
								// untouched, and a stopped encoding makes that throw on
								// CANCELED instead. Unattended jobs (watch sweep, scheduler)
								// have nobody to press Retry, so they stop at once; attended
								// ones are bounded by the boot sweep's grace window.
								return stopRemoteEncodingsFor(processorDeps, encodingJobId, {
									unattendedOnly: true,
								}).then(() => undefined);
							})
							.catch((updateErr) =>
								console.error(
									"[worker:orchestrator] failed to mark job ERROR or stop its encodings:",
									updateErr,
								),
							);
					}
				}
				// Same wedge prevention for live channels stuck mid-transition.
				// Scoped twice: heartbeat sweeps never flip status, and neither do
				// parameter actions (reset-timeshift/scte35/heartbeat) — only the
				// status-owning actions (provision/stop/restart) can strand a
				// transitional state, so only their dead jobs may reset one.
				const liveJob = job?.data as
					| {
							liveChannelId?: string;
							action?: string;
							attemptId?: string;
							liveChannelRunId?: string;
							encodingId?: string;
					  }
					| undefined;
				const liveAction = liveJob?.action ?? "provision";
				const boundStopJob = key === "liveChannel" && isRunBoundStopJob(job);
				const finalStopFailure = boundStopJob && isFinalStopFailure(job);
				if (
					key === "liveChannel" &&
					job?.name !== HEARTBEAT_SWEEP_JOB &&
					liveAction === "provision"
				) {
					await recordFinalProvisionFailure(
						prisma,
						job,
						failureMessage,
						new Date(),
						emitEvent,
					).catch((updateErr) =>
						console.error(
							"[worker:liveChannel] failed to record exhausted startup:",
							updateErr,
						),
					);
				}
				if (
					key === "liveChannel" &&
					job?.name !== HEARTBEAT_SWEEP_JOB &&
					liveAction === "restart"
				) {
					await recordFinalRestartFailure(
						prisma,
						job,
						failureMessage,
						new Date(),
						emitEvent,
					).catch((updateErr) =>
						console.error(
							"[worker:liveChannel] failed to project exhausted restart:",
							updateErr,
						),
					);
				}
				if (key === "liveChannel" && finalStopFailure) {
					await recordFinalStopFailure(
						prisma,
						job,
						failureMessage,
						emitEvent,
					).catch((updateErr) =>
						console.error(
							"[worker:liveChannel] failed to project exhausted manual stop:",
							updateErr,
						),
					);
				}
				//  / review-226 I1: a dead feeder-start/switch job left its
				// SCHEDULE row FIRED — success-green on the timeline, no error, no
				// note — for a feed that never started (and after a switch's stops,
				// dead air). The row is the operator's view; flip it to ERROR with
				// the reason. Guarded on FIRED so a row that already progressed
				// (note written by a successful retry racing this handler) is left
				// alone. The row's DELIVERY outcome is a separate, weaker claim and is
				// written by `recordDeadJobScheduleOutcomes` below — UNKNOWN, not
				// FAILED, because the audit's CRITICAL-2 shows this job can leave an
				// orphaned ffmpeg still pushing.
				// : a dead pre-stage releases its claim instead — the row has
				// not fired, and the next tick can stage it again while the lead lasts.
				if (key === "liveChannel" && liveAction === "feeder-stage") {
					await releaseDeadStageClaim(prisma, job);
				}
				if (
					key === "liveChannel" &&
					(liveAction === "feeder-start" ||
						liveAction === "feeder-switch" ||
						liveAction === "feeder-commit")
				) {
					const scheduleId = (liveJob as { params?: { scheduleId?: string } })
						?.params?.scheduleId;
					if (scheduleId) {
						await prisma.liveSchedule
							.updateMany({
								where: { id: scheduleId, status: "FIRED" },
								data: {
									status: "ERROR",
									error: redactSecrets(
										`scheduled feeder job died: ${failureMessage}`,
									),
								},
							})
							.catch((updateErr) =>
								console.error(
									"[worker:liveChannel] failed to mark feeder schedule row ERROR:",
									updateErr,
								),
							);
					}
				}
				/**
				 * , review-350 HIGH-1: EVERY dead liveChannel job closes the
				 * schedule row it fired.
				 *
				 * ONE call, and the decision lives in a module `index.ts` cannot hide —
				 * nothing imports this file, so the four branches this replaces were
				 * unreachable by every test in the repo, and the provision/stop one
				 * wrote nothing at all: a scheduled STOP whose job died stayed
				 * FIRED/PENDING ("outcome not confirmed yet") next to a channel the
				 * arm above had just marked ERROR, and the dangling row was resolved
				 * later by an unrelated stop. `live/dead-job-outcome.ts` carries the
				 * per-action verdicts and why each is UNKNOWN.
				 *
				 * The queue key is the ONLY condition here on purpose: the heartbeat
				 * sweep's exemption and every per-action rule live in the module, so
				 * they are stated once and tested, rather than half here and half
				 * there where the two copies can drift.
				 */
				if (key === "liveChannel" && (!boundStopJob || finalStopFailure)) {
					await recordDeadJobScheduleOutcomes(
						prisma,
						job,
						failureMessage,
						new Date(),
					);
				}
				// live-to-VOD needs the SAME wedge prevention, but on its OWN record —
				// never on `status` (a failed publish is not a channel failure). The
				// in-processor catch handles ordinary failures; an out-of-processor
				// death (stalled twice, lock lost, worker killed) writes nothing, and
				// the route hard-409s while the record says RUNNING, so the channel
				// could never publish again. Status-guarded so only a genuinely
				// in-flight record is released (review catch M1) — and a MERGE, not a
				// stamp : the blank `{ status: ERROR, manifests: [] }` this
				// used to write erased every family the worker had delivered before it
				// died. `live/live-to-vod-release.ts` keeps them.
				if (key === "liveChannel" && liveAction === "live-to-vod") {
					const { liveChannelId, liveChannelRunId, encodingId, attemptId } =
						liveJob ?? {};
					if (
						liveChannelId &&
						liveChannelRunId &&
						encodingId &&
						attemptId &&
						job
					) {
						await releaseDeadLiveToVodIfFinal(
							prisma,
							{ liveChannelId, liveChannelRunId, encodingId, attemptId },
							failureMessage,
							new Date(),
							() => job.getState(),
						).catch((updateErr) =>
							console.error(
								"[worker:liveChannel] failed to release live-to-VOD:",
								updateErr,
							),
						);
					}
				}
				// Feeder wedge prevention, scoped to dead START jobs only — moved into
				// `live/dead-job-outcome.ts` (review-351): it kept the forensic pid and
				// landed the session ERROR, but NOTIFIED nobody on the most common
				// trigger of the orphan-ffmpeg case, and 's emit instrument
				// could not see that because its population never included this file.
				if (key === "feederManager") {
					await recordDeadFeederJob({ prisma, emitEvent }, job, failureMessage);
				}
			},
			{ reserveFeederStopSlot: false, enforceActive: false },
		)(job).catch(() =>
			console.error(
				"[tenant] failed-job ownership unavailable; recovery remains scoped",
			),
		);
		failedJobWrites.track(handled);
	});
	worker.on("error", (err) => {
		console.error(`[worker:${key}] error:`, err);
	});
	return worker;
}
// QC starts separately after Redis confirms its registration.
const workers = primaryWorkerQueues(
	Object.keys(handlers) as QueueKey[],
	"dedicated",
).map((key) => {
	const consume = consumeTenantJob(key, handlers[key]);
	return startQueueWorker(
		key,
		key === "verifiedWebhook" ? withPendingReceiptRetry(consume) : consume,
	);
});
const stopInboundNotifications = listenForDatabaseNotifications({
	databaseUrl: env.DATABASE_URL,
	channel: "bitovp_inbound_webhook",
	ready: inboundWake.recover,
	unavailable: () =>
		console.warn(
			"[dispatch] inbox subscription disconnected; reconnect will recover pending receipts",
		),
	message(payload) {
		const wake = parseInboundWebhookNotification(payload);
		if (wake) inboundWake.message(wake);
	},
});
const stopWatchNotifications = listenForDatabaseNotifications({
	databaseUrl: env.DATABASE_URL,
	channel: "bitovp_watch_folder",
	ready: watchWake.recover,
	unavailable: () =>
		console.warn(
			"[watch] storage event subscription disconnected; reconnect will recover pending uploads",
		),
	message(payload) {
		const wake = parseInboundWebhookNotification(payload);
		if (wake) watchWake.message(wake);
	},
});
void verifiedWebhookQueue.client
	.then((client) => {
		if (!stopping) client.on("ready", inboundWake.recover);
	})
	.catch(() => {
		/* The PostgreSQL listener also starts recovery on connection. */
	});
void orchestratorProducerQueue.client
	.then((client) => {
		if (!stopping) client.on("ready", watchWake.recover);
	})
	.catch(() => {
		/* The PostgreSQL listener also starts recovery on connection. */
	});

let qcConsumer: ReturnType<typeof startQueueWorker> | undefined;
const standardVmaf =
	env.VMAF_QUEUE_OWNER === "worker"
		? startStandardVmafConsumer(
				{
					...vmafOwnership,
					claim: () =>
						vmafOwnerConnection.then(() => vmafOwnership.claim("worker")),
				},
				(owns) => {
					const handle = guardVmafQueueOwnership(
						owns,
						consumeTenantJob("vmafRunner", queuedVmafParents),
					);
					const worker = startQueueWorker("vmafRunner", handle);
					const stopSweep = startOwnedVmafReconciliation(
						owns,
						forEachOrganization,
						{
							prisma,
							queue: vmafQueue,
							orchestratorQueue: orchestratorProducerQueue,
						},
					);
					const stopFileQc = startOwnedFileQcSweep({
						owns,
						forEachOrganization,
						env,
						prisma,
						resolveCredential: resolveStorageCredential,
						allowNewWork: isOrganizationActive,
						qualityWork: vmafRuntime.qualityWork,
					});
					qcConsumer = worker;
					return {
						close: () =>
							closeVmafBullWorker(worker, handle.drain, {
								stopSweep: async () => {
									await Promise.all([stopSweep(), stopFileQc()]);
								},
							}),
					};
				},
			)
		: undefined;

let stopVmafPrimaryWitness: (() => Promise<void>) | undefined;
if (env.VMAF_QUEUE_OWNER === "dedicated") {
	const primaryQueues: string[] = [
		QUEUE_NAMES.orchestrator,
		QUEUE_NAMES.notify,
	];
	void Promise.all(
		workers
			.filter((worker) => primaryQueues.includes(worker.name))
			.map(async (worker) => ({
				worker,
				client: await worker.waitUntilReady(),
			})),
	)
		.then((producers) => {
			if (!stopping)
				stopVmafPrimaryWitness = startSplitVmafPrimaryWitness(
					vmafOwnership,
					() => {
						if (
							producers.length !== primaryQueues.length ||
							producers.some(
								({ worker, client }) =>
									client.status !== "ready" ||
									!worker.isRunning() ||
									worker.isPaused(),
							)
						)
							throw new Error("VMAF_QUEUE_PRIMARY_WORKERS_UNAVAILABLE");
						return readVmafQueueDatabase(basePrisma);
					},
				);
		})
		.catch(() =>
			console.warn("[worker:vmafRunner] split primary startup unavailable"),
		);
}

function drainTenantLoop(loop: { stop(): void; drain(): Promise<void> }) {
	return Promise.all(
		forEachTenantService(loop, (instance) => {
			instance.stop();
			return instance.drain();
		}),
	).then(() => undefined);
}

const health =
	process.env.BITOVP_WORKER_HEALTH === "true"
		? workerHealthServer({
				stopping: () => stopping,
				consumers: () => (standardVmaf ? [...workers, qcConsumer] : workers),
				database: () => basePrisma.$queryRaw`SELECT 1`,
				ownsQc: standardVmaf ? () => vmafOwnership.owns("worker") : undefined,
			}).listen(3101, "127.0.0.1")
		: undefined;

let qcShutdownUnconfirmed = false;
const shutdown = createShutdown({
	// Signal every running feeder supervisor FIRST: their ffmpeg children
	// would outlive this process otherwise. The active start jobs then
	// resolve to STOPPED and worker.close waits for them.
	stopFeeders: () => {
		stopping = true;
		health?.close();
		standardVmaf?.stop();
		vodInputPreviewShutdown.abort();
		editingShutdownController.abort();
		void editingGpuGate?.stop();
		return forEachTenantService(feederProcessor, (instance) =>
			instance.stopAll(),
		).flat();
	},
	// : a scheduler tick between its committed claim and its
	// `queue.add` finishes BEFORE the queue closes — the ordinary stop must
	// not manufacture the lost handoff the outbox exists to recover from.
	drains: [
		{
			name: "live STOP reconciliation",
			run: () => drainTenantLoop(uncertainStopLoop),
			recovery: "durable STOP claims are inspected after restart",
		},
		{
			name: "live STOP notification",
			run: () => drainTenantLoop(stopNotificationLoop),
			recovery: "pending STOP notifications resume after restart",
		},
		{
			name: "QC split primary witness",
			run: async () => stopVmafPrimaryWitness?.(),
		},
		{
			name: "VOD input preview recovery",
			run: () => drainTenantLoop(vodInputPreviewSweepLoop),
		},
		{
			name: "VOD manifest stop recovery",
			run: () => drainTenantLoop(vodRecoverySweep),
			recovery: "pending manifest stops resume after restart",
		},
		{
			name: "local semantic heartbeat",
			run: async () => {
				try {
					await Promise.all([
						editingRuntimeHeartbeat.then((heartbeat) => heartbeat.stop()),
						editingRuntimeDiagnostics.then((diagnostics) => diagnostics.stop()),
						editingChoiceDiagnostics.then((diagnostics) => diagnostics.stop()),
					]);
				} finally {
					editingInventoryPublisher?.disconnect();
					editingInventoryReader?.disconnect();
				}
			},
			timeoutMs: 2_000,
			recovery: "the per-instance readiness record expires automatically",
		},
		{
			name: "library editing",
			run: () =>
				editingSweepLoop
					? drainTenantLoop(editingSweepLoop)
					: Promise.resolve(),
			// Allow the independent 30s semantic cancellation receipt to settle.
			timeoutMs: editingSweepLoop ? 45_000 : undefined,
			recovery: "fixed editing revisions and leased runs resume after restart",
		},
		{
			name: "live startup cancellation",
			run: () => drainTenantLoop(startupCancellationLoop),
			recovery: "durable per-run cancellation intent retries after restart",
		},
		{
			name: "reset cleanup",
			run: () => drainTenantLoop(resetCleanupLoop),
			recovery: "encrypted reset cleanup receipts retry after restart",
		},
		{
			name: "library analysis",
			run: () => drainTenantLoop(analysisSweepLoop),
			recovery:
				"the persisted analysis request is retried after its lease expires",
		},
		{
			name: "schedule sweep",
			run: () => drainTenantLoop(scheduleSweepLoop),
			recovery: "the schedule outbox recovers it on the next boot",
		},
		// WP-G G-1: a tick between resolve and persist finishes, so the row
		// never holds a half-written snapshot across a deploy.
		{
			name: "ingress monitor",
			run: () => drainTenantLoop(ingressLoop),
			recovery: "the next boot's tick re-resolves and re-persists",
		},
		// WP-G G-2: a tick between a provider create and its ACTIVE row write
		// finishes; an abandoned one leaves a CAS-claimed row whose claim
		// expires in 60 s and is then retried (the provider hook, if created,
		// is re-created — the duplicate is harmless and listed).
		{
			name: "verified webhook inbox",
			run: async () => {
				try {
					await stopInboundNotifications();
				} finally {
					await inboundWake.close();
				}
			},
			recovery:
				"pending receipts are recovered on the next listener connection",
		},
		{
			name: "watch-folder events",
			run: async () => {
				try {
					await stopWatchNotifications();
				} finally {
					await watchWake.close();
				}
			},
			recovery: "pending uploads are recovered on the next listener connection",
		},
		{
			name: "webhook registrar",
			run: () => drainTenantLoop(registrarLoop),
			recovery: "the row's claim expires and the next boot's tick retries",
		},
		// : `worker.close` below waits for ACTIVE BullMQ jobs, which
		// is what lands every start-job session on STOPPED. A session this
		// process RESUMED has no job to be waited on, so without this drain a
		// deploy would exit with its ffmpeg still running and its row still
		// PUSHING — re-creating the orphan the takeover had just rescued.
		//
		// Its own budget (review-365 I-2): this drain waits for ffmpeg to die,
		// which takes longer than the 5s the bookkeeping sweeps get.
		{
			name: "feeder takeover",
			run: () =>
				Promise.all(
					forEachTenantService(feederProcessor, (instance) =>
						instance.drainTakeovers(),
					),
				).then(() => undefined),
			timeoutMs: FEEDER_TAKEOVER_DRAIN_MS,
			recovery:
				"its lease goes stale and another worker's takeover sweep resumes the session",
		},
	],
	closables: [
		...workers,
		{
			close: async () => {
				try {
					await standardVmaf?.close();
				} catch (error) {
					qcShutdownUnconfirmed = true;
					console.error(
						"[worker:vmafRunner] standard shutdown could not verify release:",
						redactSecrets(
							error instanceof Error ? error.message : String(error),
						),
					);
				}
			},
		},
		liveChannelQueue,
		feederQueue,
		verifiedWebhookQueue,
		vodInputPreviewQueue,
	],
	disconnect: async () => {
		// Worker.close has ended new deliveries. BullMQ does not await its failed listeners.
		await failedJobWrites.drain();
		try {
			await Promise.allSettled([
				waitForVmafBrokerClose(vmafQueue.close()),
				waitForVmafBrokerClose(orchestratorProducerQueue.close()),
			]);
			await notifyQueue.close();
		} finally {
			sweepConnection.disconnect();
			vmafOwnerRedis.disconnect();
			await basePrisma.$disconnect();
		}
	},
	exit: (code) => process.exit(qcShutdownUnconfirmed ? 1 : code),
});

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
