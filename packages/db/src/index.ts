// Model/enum types only — the runtime PrismaClient class is deliberately not
// re-exported. Construct clients via createPrismaClient/getPrisma (which
// enforce a global omit on ciphertext columns) and reach secrets only
// through the stores.

export type { FileQcReportGate } from "@bitovp/core";
export type * from "../generated/client";
export type {
	AisaLiveImportOutcome,
	VerifiedFinalAisaImport,
} from "./aisa-live";
export { AisaLiveImportConflict, persistFinalAisaImport } from "./aisa-live";
export type { AuditEntry } from "./audit";
export { writeAuditLog } from "./audit";
export type {
	BitmovinAccountStore,
	BitmovinAccountSummary,
	CreateBitmovinAccountInput,
	UpdateBitmovinAccountInput,
} from "./bitmovin-accounts";
export { createBitmovinAccountStore } from "./bitmovin-accounts";
export type { AppPrismaClient, AppTransactionClient } from "./client";
export { createPrismaClient, DB_NULL, dbSql, getPrisma } from "./client";
export type {
	CreateCredentialInput,
	CredentialStore,
	CredentialSummary,
	UpdateCredentialInput,
} from "./credentials";
export { createCredentialStore } from "./credentials";
export { findOrganizationDeliveryPreset } from "./delivery-presets";
export { recordUnrestrictedEgress } from "./egress-audit";
export type { ExperimentContext } from "./encoding-experiments";
export {
	addExperimentCampaign,
	claimExperimentTrial,
	completeExperimentTrial,
	controlExperimentCampaign,
	EncodingExperimentError,
	enqueueExperimentBatch,
	experimentCampaignDetail,
	experimentCampaignPage,
	experimentResultPage,
	experimentSelectionRows,
	experimentTrialPage,
	releaseExperimentTrial,
	renewExperimentTrial,
} from "./encoding-experiments";
export type { FeederSinglePassDispatchFence } from "./feeder-single-pass";
export {
	claimFeederSinglePassDispatch,
	hasSupersedingFeederStop,
} from "./feeder-single-pass";
export type { FileQcFastStructuralAcquisition } from "./file-qc-acquisition";
export {
	fileQcModes,
	isFastStructuralFileQcKey,
	isFastStructuralFileQcProvider,
	isFileQcInspectionToolVersion,
	parseFileQcFastStructuralAcquisition,
} from "./file-qc-acquisition";
export type {
	CreateFileQcJobInput,
	FileQcProfileSnapshot,
	FileQcSourceIdentity,
} from "./file-qc-admission";
export {
	createFileQcJob,
	FILE_QC_INTAKE_REFERENCE_SELECT,
	FileQcInvalidRequest,
	FileQcRequestConflict,
	fileQcReferenceMeasurementSha256,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
	verifiedFileQcIntakeReference,
} from "./file-qc-admission";
export { readFileQcDownload } from "./file-qc-download";
export {
	FILE_QC_GATE_FINDING_SELECT,
	FILE_QC_GATE_SELECT,
	fileQcReportGate,
} from "./file-qc-gate";
export { assertIntakeQcForSubmission, readIntakeQc } from "./file-qc-intake";
export type {
	CommittedFileQcIdentity,
	FileQcDiscoveryCursor,
	FileQcFindingData,
	FileQcTimeSeriesData,
	FinalizeFastStructuralFileQcJobInput,
	FinalizeFileQcJobInput,
} from "./file-qc-jobs";
export {
	authorizeFileQcSpoolReclaim,
	claimFileQcJob,
	FILE_QC_WAITING_FOR_SCAN_CAPACITY,
	failFileQcJob,
	finalizeFastStructuralFileQcJob,
	finalizeFileQcJob,
	finalizeFileQcJobWithReceipt,
	findClaimableFileQcJobs,
	pageClaimableFileQcJobs,
	renewFileQcLease,
	requestFileQcCancellation,
} from "./file-qc-jobs";
export type {
	FileQcPackageRendition,
	FileQcPublicationLease,
	VerifiedFileQcDelivery,
} from "./file-qc-publication";
export {
	admitFileQcPublication,
	assertFileQcPackageReady,
	attemptLeaseAvailable,
	authorizeFileQcStageStart,
	beginFileQcPromotion,
	claimFileQcPublicationAttempt,
	claimFileQcPublicationAttemptForDelivery,
	completeFileQcPublication,
	createAndPinFileQcPublicationReport,
	ENCODING_ATTEMPT_LEASE_MS,
	FILE_QC_PUBLICATION_TRIGGER_PREFIX,
	fileQcPublicationTriggerKey,
	findRecoverableFileQcPublications,
	findTerminalFileQcPublicationIds,
	loadFileQcPromotion,
	ownsFileQcPublicationDeliveryAttempt,
	pinFileQcPublicationReport,
	prepareFileQcPublication,
	readFileQcPromotionCandidate,
	recordAbandonedFileQcStagingFailure,
	rejectFirstFileQcPublicationConflict,
	rejectOccupiedFileQcDestination,
	updateFileQcPublicationAttempt,
	updateFileQcStagingAttempt,
} from "./file-qc-publication";
export {
	createAdmittedFileQcEncodingJob,
	createAdmittedFileQcEncodingJobInTransaction,
} from "./file-qc-publication-submission";
export {
	createQcProfile,
	reviewFileQcFinding,
	updateQcProfile,
} from "./file-qc-review";
export { persistFileQcShadowRun, readFileQcShadowRun } from "./file-qc-shadow";
export type {
	FileQcShadowByteStats,
	FileQcShadowDraft,
	FileQcShadowPayloadDraft,
	FileQcShadowStatus,
} from "./file-qc-shadow-evidence";
export type {
	AuthenticationToken,
	IdentityPrismaClient,
	IdentityTransactionClient,
} from "./identity-client";
export {
	getIdentityPrisma,
	resolveApiTokenForAuthentication,
	resolveWebhookOrganization,
	touchApiTokenForAuthentication,
} from "./identity-client";
export { readIngressSnapshot, writeIngressSnapshot } from "./ingress-setting";
export type { CapturedOriginalInput } from "./library-input-capture";
export {
	listCapturedOriginalInputs,
	resolveCapturedOriginalInput,
	resolveVodClipCapturedInput,
} from "./library-input-capture";
export type { LibraryMediaTaskEvidence } from "./library-media-task-evidence";
export {
	getLibraryMediaTaskEvidenceReadOnly,
	LibraryMediaTaskEvidenceError,
	verifyLibraryMediaTaskEvidence,
} from "./library-media-task-evidence";
export {
	getPreparedNormalizationReceipt,
	LibraryNormalizationClockError,
} from "./library-normalization-clock";
export {
	LibrarySourceError,
	requestLibrarySource,
	retainLibraryInputsBeforeJobDeletion,
} from "./library-source";
export type {
	LiveEffectAction,
	LiveEffectBeginInput,
	LiveEffectBeginResult,
	LiveEffectClaimHandle,
	LiveEffectTargetClaimResult,
	ResolveLiveEffectsAfterConfirmedStopInput,
	ResolveLiveEffectsAfterConfirmedStopResult,
	RtmpRetirementReceipt,
} from "./live-effect-claim";
export {
	acknowledgedProviderTargets,
	archivedStopRecoveryTarget,
	archivedStopRevision,
	assertLiveEffectCurrent,
	beginLiveEffect,
	bindArchivedStopTarget,
	bindArchivedStopTargetInTransaction,
	bindLiveEffectTarget,
	canObserveLiveStop,
	claimLiveStopSend,
	collectLiveStopTargets,
	competingScheduledStop,
	failUnstartedLoopFeederHandoff,
	LIVE_EFFECT_OPEN_STATES,
	liveChannelAccountId,
	liveEffectSendUncertainty,
	liveRunEndWrite,
	liveStopFeederWhere,
	liveStopKnownTargets,
	liveStopLogEncodings,
	liveStopRunOwnsEncoding,
	loadLiveEffectTargetClaim,
	markLiveEffectAcked,
	markLiveEffectAmbiguous,
	markLiveEffectFailed,
	mergeRtmpRetirementEvidence,
	outstandingLiveStopTargets,
	ownedLiveStopEncoders,
	pendingSecondaryStopTargets,
	readAiringEffectHistory,
	recordLiveStopFailure,
	reserveAisaStop,
	resolveLiveEffectsAfterConfirmedStop,
	STRANDED_RUN_ERROR,
	savedStopReadbacks,
	stopNotificationHistoryEligible,
	unconfirmedRtmpEncoders,
	unreservedStopTargets,
	unresolvedOrphanLiveClaimTargets,
	validLiveRetirementReceipts,
	wasLiveStopAcknowledged,
} from "./live-effect-claim";
export {
	readLockedLiveStartState,
	reconcileOrphanLiveStops,
} from "./live-reair-guard";
export {
	CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
	isLiveStopAdmissionFence,
	recordConfirmedLiveStopNotification,
	settleExhaustedStopSchedules,
} from "./live-stop-delivery";
export {
	admitLiveStreamKeys,
	type LiveStreamKeyReader,
	liveStreamKeyTransaction,
	observeLiveStreamKeys,
	pollingLiveStreamEncoding,
} from "./live-stream-key-admission";
export {
	claimLiveToVodAttempt,
	claimLiveToVodAttemptInTransaction,
	LiveToVodFenceError,
	persistLiveToVodAttempt,
	readLiveToVodAttempt,
} from "./live-to-vod-state";
export {
	acceptLiveVerification,
	bindRecoveredLiveAiring,
	type LiveJournal,
	LiveVerificationConflict,
	liveJournal,
	liveVerificationReceipt,
	readExecutionEvents,
} from "./live-verification";
export {
	LIVE_VMAF_RUN_SELECT,
	type LiveVmafSource,
	liveVmafPushProof,
	liveVmafSourceReceipt,
	readLiveVmafOutputs,
	readLiveVmafSource,
} from "./live-vmaf-source";
export type {
	CreateRemediationJobInput,
	RemediationLease,
} from "./remediation-jobs";
export {
	assertRemediationOutputProfileSupported,
	attachRemediationValidation,
	authorizeRemediationSpoolReclaim,
	beginRemediationRenderAfterMissingOutput,
	claimRemediationJob,
	commitRemediationDestinationDigest,
	createRemediationJob,
	failRemediationJob,
	findReconcilableRemediationJobs,
	pageClaimableRemediationJobs,
	reconcileRemediationValidation,
	renewRemediationLease,
	requestRemediationCancellation,
} from "./remediation-jobs";
export type {
	ResetCleanupAccount,
	ResetCleanupEncoding,
	ResetCleanupPayload,
	ResetCleanupWebhook,
} from "./reset-cleanup";
export {
	acknowledgeResetCleanupEntity,
	appendResetCleanupEncoding,
	createResetCleanupTask,
	findResetCleanupTaskForEntity,
	mutateResetCleanupTask,
	readResetCleanupTask,
	recordResetCleanupWebhookResult,
	revealResetCleanupAccount,
} from "./reset-cleanup";
export { readResetRtmpArchives } from "./reset-live-inventory";
export { readVerificationCleanupWork } from "./reset-verification-encodings";
export {
	readCheckedSlate,
	SLATE_INSPECTION_SELECT,
	type SlateInspection,
	type SlateReceipt,
	slateReceipt,
} from "./slate-receipt";
export {
	appendLiveChannelStepLogEntry,
	appendLiveEffectStepLogEntry,
	mergeEncodingJobSnapshot,
	replaceLiveRunStepLogSnapshot,
} from "./step-log";
export type { TenantClientOptions } from "./tenant-client";
export {
	createTenantPrismaClient,
	DEFAULT_ORGANIZATION_ID,
	getTenantPrisma,
	TENANT_ORGANIZATION,
	tenantOrganizationId,
} from "./tenant-client";
// Test doubles that honour `select`. Exported so worker/web suites share ONE
// projection contract instead of re-deriving it per file — six of twelve
// worker Prisma mocks were silently permissive before this existed.
export {
	projecting,
	projectingMany,
	projectSelected,
} from "./test-helpers";
export { resolveInspectedAudioSource } from "./verified-audio-source";
export * from "./vmaf-profiles";
export type { VmafTriggerKind } from "./vmaf-trigger-key";
export {
	autoTriggerKey,
	labManualTriggerKey,
	labManualTriggerPrefix,
	vmafTriggerKind,
} from "./vmaf-trigger-key";
export { azureWatchAccountName, watchAzureOutputAccounts } from "./watch-azure";
export {
	watchMeasurementOutput,
	watchMeasurementReservation,
	watchOutputConflict,
} from "./watch-measurement-output";
export {
	findProcessableWebhookEvents,
	pendingBitmovinWebhook,
	WEBHOOK_RECOVERY_BATCH_SIZE,
} from "./webhook-events";
export type {
	ResolveWebhookMasterSecretDeps,
	WebhookMasterSecret,
} from "./webhook-secret";
export {
	encodeWebhookMasterSecretRow,
	resolveWebhookMasterSecret,
	WEBHOOK_MASTER_SECRET_KEY,
} from "./webhook-secret";
