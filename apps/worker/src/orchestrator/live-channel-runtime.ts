import { type FeederJob, publicStorageDiagnostic } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import type { BoundedObjectProbe } from "../inspect/processor";
import type { EmitProductEvent } from "../notify/emitter";
import type { ResetEncodingJournal } from "../reset/lost-encodings";
import type { SlatePreparer } from "../slate/prepare";
import type { AisaLiveControl } from "./aisa-live-ops";
import type { ResolvedCredential } from "./executor";
import type { SdkOps } from "./sdk-ops";
import type { CreateStamp } from "./stamping-fetch";
import type { StartRetryControl } from "./start-1004-retry";

export type LiveChannelDeps = {
	journalResetEncoding?: ResetEncodingJournal;
	acknowledgeResetEntity?: (
		entityKey: string,
		ownerToken: string | null,
	) => Promise<void>;
	/**
	 * How often the provisioning lease is renewed DURING a long SDK call
	 * the poll seam renews between polls, but a create/start
	 * call that outlives the lease window had nothing renewing it. Test seam;
	 * defaults to a third of PROVISION_LEASE_MS.
	 */
	leaseRenewalIntervalMs?: number;
	/** Product-event emit ; never throws. */
	emitEvent?: EmitProductEvent;
	/** Webhook-driven early wake ; optional. */
	registerWebhooks?(
		target: { encodingJobId: string } | { liveChannelRunId: string },
	): Promise<void>;
	wakeSleep?(ms: number, interestedIds: () => string[]): Promise<void>;
	prisma: AppPrismaClient;
	revealBitmovinAccount(accountId: string): Promise<{
		resourceScopeVersion?: string;
		apiKey: string;
		tenantOrgId: string | null;
	}>;
	resolveCredential(credentialId: string): Promise<ResolvedCredential>;
	makeSdk(args: {
		apiKey: string;
		tenantOrgId: string | null;
		bitmovinAccountId: string;
		/**
		 * The create stamp is typed here so index.ts's shared
		 * implementation cannot be assignability-masked into dropping it again
		 * (contravariance made tsc silent the first time — review of PR #163,
		 * C1). The PROVISION path passes one (job = the CHANNEL id; step
		 * identity is `step#attempt` so a stale-RTMP rebuild can never adopt
		 * the abandoned generation's resource). The actions/heartbeat call
		 * site stays stampless: it issues runtime actions and the LEGACY
		 * default-manifest flow, whose adoption keys on encodingId (S6),
		 * not on a stamp.
		 */
		stamp?: CreateStamp;
		monitoringSignal?: AbortSignal;
		/** Only individual Live stream-key GETs, with a new deadline per observation. */
		reservationSignal?: AbortSignal;
		withholdProviderDetails?: true;
		startControl?: StartRetryControl;
		aisaLive?: AisaLiveControl;
	}): SdkOps;
	sleep(ms: number): Promise<void>;
	pollIntervalMs: number;
	pollTimeoutMs: number;
	now(): string;
	/**
	 * Producer for the feeder-manager queue (P3-PR3 lifecycle coupling):
	 * stopChannel enqueues a stop for every attached active feeder session.
	 */
	enqueueFeederJob(job: FeederJob): Promise<void>;
	/**
	 * Heartbeat-history retention window. Each sweep appends one LiveHeartbeat
	 * row per RUNNING channel and prunes that channel's rows older than this
	 * in capped batches; defaults to HEARTBEAT_RETENTION_MS (7 days ≈ 20k
	 * rows/channel/week @30s, bounded).
	 */
	heartbeatRetentionMs?: number;
	/**
	 *  — bounded ffprobe over one customer object
	 * (`createBoundedObjectProbe`). Slate registration uses it to check a clip
	 * against what the encoder is ingesting before creating anything at the
	 * provider. Optional: absent = the check stands down, which is what every
	 * test that is not about the check wants.
	 */
	probeStorageObject?: BoundedObjectProbe;
	/**
	 * the slate preparer (`createSlatePreparer`) — transcodes a
	 * scheduled slate to match the ingest before it is registered. Optional
	 * for the same reason as `probeStorageObject`.
	 */
	prepareSlate?: SlatePreparer;
};

export class ChannelStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ChannelStateError";
	}
}

export type LiveChannelRow = NonNullable<
	Awaited<ReturnType<AppPrismaClient["liveChannel"]["findUnique"]>>
>;

/**
 * channel product events. Loads the name lazily (terminal
 * transitions only — never on the poll path); best-effort by the emitter's
 * contract, so callers never guard it.
 */
export async function emitChannelEvent(
	deps: LiveChannelDeps,
	kind: "CHANNEL_RUNNING" | "CHANNEL_ERROR" | "CHANNEL_STOPPED",
	liveChannelId: string,
	error?: string,
): Promise<void> {
	if (!deps.emitEvent) {
		return;
	}
	const row = await deps.prisma.liveChannel
		.findUnique({ where: { id: liveChannelId }, select: { name: true } })
		.catch(() => null);
	const name = row?.name ?? liveChannelId;
	const path = `/live/${liveChannelId}`;
	if (kind === "CHANNEL_ERROR") {
		await deps.emitEvent({
			kind,
			liveChannelId,
			name,
			error: publicStorageDiagnostic(error ?? "channel error"),
			path,
		});
		return;
	}
	await deps.emitEvent({ kind, liveChannelId, name, path });
}
