import { createHash } from "node:crypto";
import { isWebhookToken } from "./keys";

/** The four groups with account list/delete support in the pinned SDK. */
export const WEBHOOK_REGISTRATION_KINDS = [
	"finished",
	"error",
	"transferError",
	"liveManifestReady",
] as const;

export type WebhookRegistrationKind =
	(typeof WEBHOOK_REGISTRATION_KINDS)[number];

export function isWebhookRegistrationKind(
	raw: string,
): raw is WebhookRegistrationKind {
	return (WEBHOOK_REGISTRATION_KINDS as readonly string[]).includes(raw);
}

/** The worker registers these per resource. They are not account settings. */
export const VOD_WEBHOOK_KINDS = [
	"finished",
	"error",
	"transferError",
	"encodingStatusChanged",
] as const;
export const LIVE_WEBHOOK_KINDS = [
	...WEBHOOK_REGISTRATION_KINDS,
	"liveInputStreamChanged",
] as const;
export const MANIFEST_WEBHOOK_KINDS = [
	"manifestFinished",
	"manifestError",
] as const;

export type ManagedWebhookKind =
	| (typeof VOD_WEBHOOK_KINDS)[number]
	| (typeof LIVE_WEBHOOK_KINDS)[number]
	| (typeof MANIFEST_WEBHOOK_KINDS)[number];

export function isManifestWebhookKind(
	raw: string,
): raw is (typeof MANIFEST_WEBHOOK_KINDS)[number] {
	return (MANIFEST_WEBHOOK_KINDS as readonly string[]).includes(raw);
}

export function isManagedWebhookKind(raw: string): raw is ManagedWebhookKind {
	return (
		isWebhookRegistrationKind(raw) ||
		raw === "encodingStatusChanged" ||
		raw === "liveInputStreamChanged" ||
		isManifestWebhookKind(raw)
	);
}

/** A registration may predate versioned intents. Retain the exact creator's
 * account when the job or run is removed. A conflicting stamp is never a
 * license to use the current credential. */
export function webhookResourceAccount(
	stepLog: unknown,
	id: string,
): { id: string; version: string } | "conflict" | undefined {
	if (!Array.isArray(stepLog)) return;
	let result: { id: string; version: string } | undefined;
	for (const step of stepLog) {
		if (
			step?.status !== "DONE" ||
			step.resourceId !== id ||
			step.resourceAccount == null
		)
			continue;
		switch (step.kind) {
			case "CREATE_ENCODING":
			case "RESOLVE_AISA_LIVE_ENCODING":
			case "CREATE_MANIFEST_DASH":
			case "CREATE_MANIFEST_HLS":
			case "CREATE_MANIFEST_SMOOTH":
				break;
			default:
				continue;
		}
		const account = step.resourceAccount;
		if (
			typeof account.id !== "string" ||
			!account.id ||
			typeof account.version !== "string" ||
			!account.version ||
			(result &&
				(result.id !== account.id || result.version !== account.version))
		)
			return "conflict";
		result = { id: account.id, version: account.version };
	}
	return result;
}

const providerId =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Only the orchestrator's committed CREATE entries establish ownership.
 * An encoding ladder has no single denormalized ID. A manifest's own ID,
 * never one of the IDs in payload/refs or in a START response, is the
 * resource accepted by the notification API.
 */
export function webhookResourceIds(
	stepLog: unknown,
	accountId?: string,
	scopeVersion?: string,
): { encodingIds: string[]; manifestIds: string[] } {
	const encodings = new Set<string>();
	const manifests = new Set<string>();
	if (Array.isArray(stepLog)) {
		for (const entry of stepLog) {
			if (
				entry?.status !== "DONE" ||
				typeof entry.resourceId !== "string" ||
				!providerId.test(entry.resourceId) ||
				(accountId !== undefined && entry.resourceAccount?.id !== accountId) ||
				(scopeVersion !== undefined &&
					entry.resourceAccount?.version !== scopeVersion)
			)
				continue;
			switch (entry.kind) {
				case "CREATE_ENCODING":
					encodings.add(entry.resourceId);
					break;
				case "CREATE_MANIFEST_HLS":
				case "CREATE_MANIFEST_DASH":
				case "CREATE_MANIFEST_SMOOTH":
					manifests.add(entry.resourceId);
			}
		}
	}
	return { encodingIds: [...encodings], manifestIds: [...manifests] };
}

/** The receiver's lookup key for a `j` token — never the token itself. */
export function hashWebhookToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * A short fingerprint of the master secret a key was derived from. Stored
 * on the registration row so a rotated master (env set, env removed, row
 * regenerated) makes every older registration visibly stale — the registrar
 * re-registers them instead of leaving hooks whose signatures can no longer
 * verify.
 */
export function webhookKeyId(masterSecret: string | Buffer): string {
	return createHash("sha256")
		.update("bitovp-webhook-key-id:")
		.update(masterSecret)
		.digest("hex")
		.slice(0, 16);
}

const RECEIVER_PATH = /\/api\/webhooks\/bitmovin\/j\/([A-Za-z0-9_-]{22})$/;

/** The token a `j` receiver URL carries, or null when it is not one of ours. */
export function tokenFromReceiverUrl(url: string): string | null {
	const match = RECEIVER_PATH.exec(url);
	const token = match?.[1];
	return token && isWebhookToken(token) ? token : null;
}

/** Does this registered URL sit under the given public base (origin)? */
export function webhookUrlMatchesBase(url: string, baseUrl: string): boolean {
	try {
		return new URL(url).origin === new URL(baseUrl).origin;
	} catch {
		return false;
	}
}

/** Bounded exponential backoff for FAILED rows: 30 s · 2^n, capped at 10 min. */
export const REGISTRATION_BACKOFF_BASE_MS = 30_000;
export const REGISTRATION_BACKOFF_MAX_MS = 10 * 60_000;

export function nextRegistrationAttemptAt(attempts: number, now: Date): Date {
	const exponent = Math.max(0, Math.min(attempts, 20));
	const delay = Math.min(
		REGISTRATION_BACKOFF_BASE_MS * 2 ** exponent,
		REGISTRATION_BACKOFF_MAX_MS,
	);
	return new Date(now.getTime() + delay);
}

/** DELETED rows are pruned after this — the table is a working set, not a log. */
export const REGISTRATION_TOMBSTONE_TTL_MS = 7 * 24 * 3_600_000;

/** How often the worker reconciles the table against jobs, runs and ingress. */
export const REGISTRATION_RECONCILE_INTERVAL_MS = 10_000;

/** The AppSetting key the settings screen's "re-register now" writes. */
export const WEBHOOK_RECONCILE_REQUEST_KEY = "webhook.reconcileRequestedAt";

/** The per-encoding Live Heartbeat hook also has legacy account tombstones. */
export const HEARTBEAT_WEBHOOK_KIND = "liveEncodingHeartbeat";
export const HEARTBEAT_WEBHOOK_DEFAULT_INTERVAL_S = 20;
export const HEARTBEAT_WEBHOOK_MIN_INTERVAL_S = 1;
export const HEARTBEAT_WEBHOOK_DEFAULT_IDLE_MINUTES = 60;

/** Heartbeat WebhookEvent rows outlive their run by this much (rev414 R4). */
export const HEARTBEAT_EVENT_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Rows pruned per registrar tick — bounded like every sweep. */
export const HEARTBEAT_EVENT_PRUNE_BATCH = 500;

/**
 * `HEARTBEAT_WEBHOOK_INTERVAL_S`: blank/garbage/<1 ⇒ the provider default;
 * `0` or `off` ⇒ 0, the OFF switch (no hook is registered; an existing one
 * retires as idle). rev414 O1.
 */
export function heartbeatWebhookIntervalS(raw: string | undefined): number {
	if (raw !== undefined && raw.trim().toLowerCase() === "off") {
		return 0;
	}
	const parsed = Number(raw);
	if (raw !== undefined && raw.trim() !== "" && parsed === 0) {
		return 0;
	}
	if (!Number.isFinite(parsed) || parsed < HEARTBEAT_WEBHOOK_MIN_INTERVAL_S) {
		return HEARTBEAT_WEBHOOK_DEFAULT_INTERVAL_S;
	}
	return Math.floor(parsed);
}

/** `HEARTBEAT_WEBHOOK_IDLE_MINUTES`: how long without a live run before the hook is retired. */
export function heartbeatWebhookIdleMs(raw: string | undefined): number {
	const parsed = Number(raw);
	const minutes =
		Number.isFinite(parsed) && parsed > 0
			? parsed
			: HEARTBEAT_WEBHOOK_DEFAULT_IDLE_MINUTES;
	return Math.round(minutes * 60_000);
}

/** The synthetic `encodingId` an account-level row carries (unique with its kind). */
export function heartbeatRegistrationKey(bitmovinAccountId: string): string {
	return `account:${bitmovinAccountId}`;
}
