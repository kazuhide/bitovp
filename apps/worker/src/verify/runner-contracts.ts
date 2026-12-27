import type { FeederPlaybackMode, LiveEvidenceSummary } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import type { VerifyJobResult } from "./job";
import type { LiveCleanupSeal } from "./live-cleanup-seal";
import type { PreflightReport } from "./preflight";
import type { ReleaseAcceptance } from "./release-acceptance";
import type { ReleaseRuntime, ReleaseScope } from "./release-runtime";
import type { IntentRow } from "./resource-intent";
import type { PostCreateResponseLossEvidence } from "./response-loss-canary";
import type { ResumeEvidenceManifest } from "./resume-evidence";

export type ScenarioVerdict = "PASS" | "WARN" | "FAIL" | "SKIP" | "INVALID";

/** What the Feeder API acknowledged. Delivery still needs independent media evidence. */
export type LiveFeedReceipt = {
	playbackMode: FeederPlaybackMode;
	status: "NOT_REQUESTED" | "ACCEPTED" | "REFUSED" | "UNCONFIRMED";
	httpStatus?: number;
	/** Verified single-pass duration excluding source preparation. */
	fedSeconds?: number;
};

export type ScenarioOutcome = {
	liveFeed?: LiveFeedReceipt;
	scenario: string;
	verdict: ScenarioVerdict;
	/** Why, in one line — required for every non-PASS. */
	reason: string;
	jobId?: string;
	encodingId?: string;
	checks?: VerifyJobResult["report"]["counts"];
	elapsedMs?: number;
	/**
	 * LIVE only: how long the origin took to publish its first playable segment.
	 *
	 * Kept on the outcome so it reaches report.json and report.md. `MIN_SAMPLE_GAP_SEC = 10`
	 * governs whether the live movement checks can mean anything and was a reasoned guess; a
	 * reviewer's ask was that it be a measurement, and a measurement nobody can read is not one.
	 */
	firstPublishMs?: number;
	firstPublishNote?: string;
	/** Which wizard submit path produced the plan — see `wizardPaths` in this file. */
	submittedVia?: "wizard-form" | "wizard-import";
	/** The field the form could not author, when that is why the import path was used. */
	wizardDivergence?: string;
	/**
	 * What this PASS is a PASS *of* : the exact plan submitted,
	 * the source it read and the account it billed. `--resume-from` honours a
	 * prior PASS only when all three — and the report's fingerprint — match.
	 */
	planSha256?: string;
	sourceObject?: string;
	/** etag / versionId / size of the staged source , or "unavailable". */
	sourceIdentity?: string;
	bitmovinAccountId?: string | null;
	/** Prior run supplying this PASS; present only when no paid submit occurred. */
	resumedFromRunId?: string;
	/**
	 * LIVE only: the durable teardown seal
	 * provider terminal, local terminal, feeder `processGoneAt`, host process
	 * and queue, as one artefact. Rides onto the outcome so it lands in the
	 * VerificationRun evidence row; an unclean seal is what makes the verdict
	 * INVALID.
	 */
	liveCleanup?: LiveCleanupSeal;
	/** Informational comparison only. The execution gate always controls acceptance. */
	liveExecutionReview?: {
		reportVerdict: ScenarioVerdict;
		attribution: "MATCH" | "UNATTRIBUTED" | "UNKNOWN";
	};
	/**
	 * LIVE only: the versioned evidence-tuple summary
	 * — per output leg, complete or the elements it lacks.
	 * A PASS/WARN live outcome is refused (INVALID) unless every leg is
	 * complete, and the run recorder refuses SEALED for a green live outcome
	 * whose tuple is not. The full legs (object lists, hashes) live in the
	 * VerificationLiveEvidence child rows; this is the same summary the
	 * Dashboard renders.
	 */
	liveEvidence?: LiveEvidenceSummary;
};

export type RunReport = {
	runId: string;
	startedAt: string;
	finishedAt: string;
	/**
	 *  I-08: what code and what schema this run actually ran
	 * against — the E2E observed a dev DB carrying a migration the
	 * checkout lacked, and reports without a fingerprint cannot even
	 * express that drift.
	 */
	fingerprint: {
		commit: string;
		checkoutLatestMigration: string;
		dbLatestMigration: string;
		drift: boolean;
	};
	preflight: PreflightReport["capabilities"];
	outcomes: ScenarioOutcome[];
	counts: Record<ScenarioVerdict, number>;
	releaseAcceptance?: ReleaseAcceptance;
	releaseRuntime?: ReleaseRuntime;
	releaseScopeSha256?: string;
	/** EV-03: the HMAC/retention metadata and every retained PASS evidence hash. */
	evidence?: {
		version: number;
		algorithm: "SHA256" | "HMAC_SHA256";
		keyId: string | null;
		retentionUntil: string;
		manifest: ResumeEvidenceManifest;
		/** Exact report.md digest inside the JSON seal/HMAC contract. */
		reportMarkdownSha256: string;
	};
	/** EV-01: redacted DB-authoritative paid-resource closure dossiers. */
	resourceIntents?: IntentRow[];
	/** Audit canary proving one successful create was lost, adopted, and cleaned. */
	faultInjection?: PostCreateResponseLossEvidence & {
		lookupCandidates: number;
		exactLookupCandidates: number;
		intentState: string | null;
		cleanupState: string | null;
		exactResourceSet: boolean;
	};
};

export type RunnerConfig = {
	prisma: AppPrismaClient;
	/** Product base URL — the runner talks HTTP, like an operator. */
	baseUrl: string;
	/** Shared team password for the session cookie. */
	password?: string;
	/**
	 *  I-09: a scoped API token  — the preferred
	 * runner identity. When set, the runner never touches the password
	 * flow and every request rides `Authorization: Bearer`; runs are then
	 * attributable in AuditLog.actor instead of hiding behind a shared
	 * session (or an AUTH_MODE=none sidecar).
	 */
	apiToken?: string;
	/**
	 * The Bitmovin account the run bills . Required when more than
	 * one is registered — "the oldest" was the old answer, and a paid run must
	 * not choose its account by creation date.
	 */
	bitmovinAccountId?: string;
	/** Credential + bucket the rewrite points every S3 scenario at. */
	s3CredentialLabel: string;
	s3RoleCredentialLabel?: string;
	inputBucket: string;
	outputBucket: string;
	outputPrefixRoot?: string;
	/** Source object every rewritten scenario reads. */
	sourceObject: string;
	/** `verify-runs/<runId>` on disk. */
	runDir: string;
	runId: string;
	ffprobePath: string;
	concurrency: number;
	perScenarioTimeoutMs: number;
	/** Only these scenarios (names); empty = every runnable one. */
	only?: string[];
	/** Stop before submitting anything — the dry run the nightly job uses to check itself. */
	dryRun?: boolean;
	/**
	 *  I-03: the circuit breaker's caps. `maxSubmits` bounds how
	 * many scenarios may actually SUBMIT (cost cap); `resumeFrom` is a prior
	 * report.json whose PASSes are honored instead of re-spent.
	 */
	maxSubmits?: number;
	/** One-shot public audit canary; guarded to one selected, non-dry paid scenario. */
	injectPostCreateResponseLoss?: boolean;
	resumeFrom?: string;
	/** Acceptance requires fresh PASS for the explicit scope and named HMAC evidence. */
	releaseMode?: boolean;
	releaseRuntime?: ReleaseRuntime;
	releaseScope?: ReleaseScope;
	/** Rotation keyring; only key ids are persisted. */
	sealKeyring?: {
		activeKeyId?: string;
		keys: Readonly<Record<string, string>>;
	};
	/** Retain report/seal/scenario/plan evidence for this many days (default 90). */
	evidenceRetentionDays?: number;
	/**
	 * Seconds to feed each live channel. Omitted means the live tier is not run.
	 *
	 * Opt-in rather than default, because a live scenario costs encoder minutes per run
	 * while a VOD one costs a short encode — and the nightly job wants both while an
	 * ad-hoc `--only` usually does not. `runner-live.ts` refuses anything below the
	 * engine's sample-gap floor rather than spending those minutes to report SKIPs.
	 */
	liveFeedSeconds?: number;
	/** Use a finite stream copy. Omission keeps the product's LOOP default. */
	liveFeedOnce?: boolean;
	/** How long to wait for a live channel to reach RUNNING. */
	liveStartTimeoutSec?: number;
	liveEncoderVersion?: string;
	/** Override `qc.model` on VMAF-measuring scenarios — see `rewriteForRun`. */
	vmafModel?: string;
	/**
	 * Force `acl: PUBLIC_READ` on live destinations so the run's output can be
	 * played in a browser. Opt-in — see `rewriteLiveForRun`.
	 */
	livePublicRead?: boolean;
	/**
	 * The Akamai DELIVERY base URL an MSL stream is served from, for the
	 * delivery-mirror edge closure .
	 *
	 * This is the OVERRIDE (2026-09-02). The default lives on the `AKAMAI_MSL`
	 * credential as `edgeBaseUrl` — the question this docblock used to leave
	 * open, answered: a CDN property is an account/provisioning fact, not a
	 * plan literal and not a per-run flag — and `liveMslEdgeBaseUrlForRun`
	 * re-validates that value against the delivery-host allowlist per
	 * scenario. Absent both, an MSL mirror leg is UNOBSERVED (a SKIP that
	 * cannot pass the run), which is honest — the harness genuinely cannot
	 * see the mirror. Present, the runner reads master → children → segments
	 * back on the edge and the leg can PASS.
	 */
	liveMslEdgeBaseUrl?: string;
	/**
	 * Extra delivery hosts (`VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS`) for the edge
	 * base the CREDENTIAL declares (2026-09-02). The flag above is validated
	 * against them in `main` before anything is spent; a credential's
	 * `edgeBaseUrl` is only known per scenario, so the same allowlist has to
	 * travel with the config for `liveMslEdgeBaseUrlForRun` to apply it there.
	 */
	liveMslEdgeAllowedHosts?: readonly string[];
	/**
	 * Explicit additional event roots an MSL master may reference. Cross-origin
	 * children are refused unless their fully resolved URL remains beneath one
	 * of these validated HTTPS roots.
	 */
	liveMslEdgeAllowedRoots?: readonly string[];
	/** Immutable worker image reference/id (`sha256:<64>`), required for live evidence. */
	liveEvidenceImage?: string;
	/** The source object in the GenericS3 input bucket — see `storageEnv`. */
	genericS3SourceObject?: string;
	/** Where the corpus's declared asset paths live in the input bucket — see `storageEnv`. */
	assetPrefix?: string;
	/** A longer mezzanine for scenarios the default cannot satisfy — see `storageEnv`. */
	longSourceObject?: string;
	log?: (line: string) => void;
};
