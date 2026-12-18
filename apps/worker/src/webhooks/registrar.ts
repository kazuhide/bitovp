import {
	deriveWebhookKey,
	HEARTBEAT_EVENT_PRUNE_BATCH,
	HEARTBEAT_EVENT_RETENTION_MS,
	HEARTBEAT_WEBHOOK_KIND,
	hashWebhookToken,
	heartbeatRegistrationKey,
	isManagedWebhookKind,
	isManifestWebhookKind,
	isWebhookRegistrationKind,
	LIVE_RUN_LIVE_STATUSES,
	LIVE_WEBHOOK_KINDS,
	MANIFEST_WEBHOOK_KINDS,
	type ManagedWebhookKind,
	newWebhookToken,
	nextRegistrationAttemptAt,
	REGISTRATION_TOMBSTONE_TTL_MS,
	type SecretCipher,
	tokenFromReceiverUrl,
	VOD_WEBHOOK_KINDS,
	WEBHOOK_RECONCILE_REQUEST_KEY,
	webhookKeyId,
	webhookReceiverPath,
	webhookResourceAccount,
	webhookUrlMatchesBase,
} from "@bitovp/core";
import type {
	AppPrismaClient,
	EncodingJobStatus,
	LiveChannelStatus,
	Prisma,
} from "@bitovp/db";
import {
	DB_NULL,
	readIngressSnapshot,
	recordResetCleanupWebhookResult,
	resolveWebhookMasterSecret,
} from "@bitovp/db";
import {
	ProviderCreateRefusal,
	withProviderCreateRefusal,
} from "../orchestrator/provider-create-refusal";
import {
	type PerEncodingHeartbeatProvider,
	reconcilePerEncodingHeartbeats,
} from "./per-encoding-heartbeat";
import {
	type HistorySummary,
	recordHistory,
	unavailableHistory,
} from "./provider-history";
import {
	legacyRotation,
	type NotificationLookup,
	type RecoveryProgress,
	recoveryConfiguration,
	registrationIntent,
} from "./resource-notifications";
import { vodWebhookResources } from "./vod-resources";

/**
 * Register from durable ownership evidence before START and reconcile every
 * 10 s to recover from crashes, provider failures and ingress changes. A
 * single resource/kind claim covers both entry points. A manifest uses its
 * own resource ID in the existing (encodingId, kind) key; its owning job
 * stays in encodingJobId. A registration never supplies provider status.
 */

/** Job statuses whose encoding should receive webhooks. */
export const REGISTRABLE_JOB_STATUSES = [
	"QUEUED",
	"RUNNING",
	"AWAITING_QC",
] as const satisfies readonly EncodingJobStatus[];

/** Job statuses that retire a registration (the encoding is done). */
export const TERMINAL_JOB_STATUSES = [
	"FINISHED",
	"ERROR",
	"CANCELED",
	"QC_FAILED",
] as const satisfies readonly EncodingJobStatus[];

/** Run statuses that retire a registration. */
export const TERMINAL_RUN_STATUSES = [
	"STOPPED",
	"ERROR",
] as const satisfies readonly LiveChannelStatus[];

export type RegistrarProviderApi = PerEncodingHeartbeatProvider & {
	/** Version bound to the exact credentials read by providerFor(). */
	resourceScopeVersion: string;
	resourceScopeSince?: Date;
	/** Return only exact matches for a CREATE whose response may have been lost. */
	findOwned(
		resourceId: string,
		kind: ManagedWebhookKind,
		receiver: string,
		spendPage: () => boolean,
		configuration?: unknown,
	): Promise<NotificationLookup>;
	create(
		encodingId: string,
		kind: ManagedWebhookKind,
		payload: { url: string; signature: { type: "HMAC"; key: string } },
	): Promise<{ id: string }>;
	readNotificationHistory(
		resourceId: string,
		notificationId: string,
		allowConfirmation?: () => boolean,
	): Promise<HistorySummary>;
	/** Manifests use a separate ownership lookup before deletion. */
	remove(
		encodingId: string,
		kind: ManagedWebhookKind,
		webhookId: string,
		allowAdditionalCall?: () => boolean,
	): Promise<void>;
	/** Resolves on 404 too. */
	removeHeartbeat(webhookId: string): Promise<void>;
};

export type RegistrarDeps = {
	prisma: AppPrismaClient;
	cipher: SecretCipher;
	/** BITMOVIN_WEBHOOK_SECRET, already blank-stripped. */
	envSecret?: string;
	providerFor(bitmovinAccountId: string): Promise<RegistrarProviderApi>;
	now?: () => Date;
	log?: (message: string) => void;
	/** Provider operations per tick. Recovery pagination has a separate bounded allowance. */
	maxProviderCallsPerTick?: number;
	/** Per-encoding cadence; null disables and retires heartbeat hooks.
	 * idleMs and old mode aliases remain accepted for caller compatibility only.
	 */
	heartbeat?: () => Promise<{
		intervalS: number;
		idleMs: number;
		mode?: "PER_ENCODING" | "AUTO" | "LEGACY_ACCOUNT";
	} | null>;
	/** Current organization's creation time for an absent tenant rollout marker. */
	heartbeatRolloutEnabledAt?: () => Promise<Date | null>;
};

export type RegistrarTickStats = {
	registered: number;
	skipped: number;
	failed: number;
	retired: number;
	pruned: number;
	/** Heartbeat WebhookEvent rows past their 7-day retention, removed this tick (rev414 R4). */
	heartbeatEventsPruned: number;
	/** True when the budget ran out — more work waits for the next tick. */
	budgetExhausted: boolean;
};

/** How long a CAS claim on a row keeps other workers off it. */
const CLAIM_MS = 60_000;

type RetireReason =
	| "terminal"
	| "orphan"
	| "ingressChanged"
	| "keyRotated"
	| "encoderReplaced"
	| "accountScopeChanged";

type RegistrationTarget =
	| { encodingJobId: string }
	| { liveChannelRunId: string };

function uniqueWebhookId(matches: string[]): string {
	const id = matches[0];
	if (!id || matches.length !== 1)
		throw new Error("Webhook ownership unresolved");
	return id;
}

// Legacy TIMESTAMP defaults were written in the writer's session zone. The
// rotation trigger writes UTC, but older account defaults may themselves be
// local. Allow a full day either side, independent of the reader's session.
const LEGACY_CLOCK_MARGIN_MS = 24 * 60 * 60_000;

async function readHistoryEpoch(
	prisma: AppPrismaClient,
): Promise<string | null> {
	try {
		const reset = await prisma.appSetting.findUnique({
			where: { key: "webhooks.historyResetAt" },
			select: { value: true },
		});
		if (reset === null) return "initial";
		const value = reset.value;
		return typeof value === "string" &&
			value.length === 24 &&
			new Date(value).toISOString() === value
			? value
			: null;
	} catch {
		// Missing proof disables comparisons while registration continues.
		return null;
	}
}

const ownerSelect = {
	bitmovinAccountId: true,
	bitmovinAccount: { select: { resourceScopeVersion: true } },
} as const;

export function createWebhookRegistrar(deps: RegistrarDeps) {
	const now = deps.now ?? (() => new Date());
	const log = deps.log ?? ((message: string) => console.log(message));
	const maxCalls = deps.maxProviderCallsPerTick ?? 40;
	async function reconcile(
		target?: RegistrationTarget,
	): Promise<RegistrarTickStats> {
		const providers = new Map<string, Promise<RegistrarProviderApi>>();
		const providerFor = (accountId: string) => {
			let api = providers.get(accountId);
			if (!api) {
				api = deps.providerFor(accountId);
				providers.set(accountId, api);
			}
			return api;
		};

		const at = now();
		const stats: RegistrarTickStats = {
			registered: 0,
			skipped: 0,
			failed: 0,
			retired: 0,
			pruned: 0,
			heartbeatEventsPruned: 0,
			budgetExhausted: false,
		};
		let budget = maxCalls;
		let historyMs = 5_000;
		// A full account list may exceed the normal 40-call budget. Keep
		// pagination off the preflight path, and bound the extra pages per sweep.
		const extraPages = 99;
		let recoveryPages = target ? 0 : extraPages;
		const canBeginLookup = () => {
			// Never spend half a large second scan and back it off with the
			// first one. Leave the next intent due for the following sweep.
			if (!target && recoveryPages === extraPages) return true;
			stats.budgetExhausted = true;
			return false;
		};
		const spendPage = (until: Date) => {
			if (recoveryPages <= 0 || !canSend(until)) {
				stats.budgetExhausted = true;
				return false;
			}
			recoveryPages--;
			return true;
		};
		// The pre-start path must yield to normal processing on a slow provider.
		const deadline = target
			? performance.now() + 10_000
			: Number.POSITIVE_INFINITY;
		const spend = () => {
			if (budget <= 0 || performance.now() >= deadline) {
				stats.budgetExhausted = true;
				return false;
			}
			budget -= 1;
			return true;
		};

		async function pauseLookup(
			row: { id: string; configuration: Prisma.JsonValue; attempts: number },
			claimUntil: Date,
			progress: RecoveryProgress,
			scopeVersion: string,
		) {
			// Leave the following sweep free for another due registration.
			await completeRegistration(row.id, claimUntil, {
				configuration: recoveryConfiguration(
					row.configuration,
					progress.resume,
					scopeVersion,
				),
				status: "FAILED",
				claimedUntil: null,
				note: "provider: registration unresolved",
				...(progress.resume
					? { nextAttemptAt: new Date(now().getTime() + 20_000) }
					: {
							attempts: row.attempts + 1,
							nextAttemptAt: nextRegistrationAttemptAt(row.attempts + 1, now()),
						}),
			});
			if (progress.resume) stats.budgetExhausted = true;
			else stats.failed++;
		}

		// Leave room for one bounded SDK call. A slow list or credential
		// lookup must not release a fresh POST after another worker takes over.
		const canSend = (until: Date) => now().getTime() + 15_000 < until.getTime();
		const ingressBase =
			(await readIngressSnapshot(deps.prisma))?.current?.baseUrl ?? null;
		const master = await resolveWebhookMasterSecret({
			prisma: deps.prisma,
			cipher: deps.cipher,
			envSecret: deps.envSecret,
		});
		const keyId = webhookKeyId(master.secret);

		// A legacy rotation could die after POST with the previous DELETED
		// status and ID still on the replacement URL. Recover the intent first
		// on both entry points. Only the periodic pass can spend lookup calls.
		const interrupted = await deps.prisma.webhookRegistration.findMany({
			where: {
				...target,
				scope: "j",
				status: { in: ["DELETED", "SKIPPED"] },
				claimedUntil: { lte: at },
				url: { not: null },
			},
		});
		for (const row of interrupted) {
			if (!legacyRotation(row)) continue;
			await deps.prisma.webhookRegistration.updateMany({
				where: {
					...target,
					id: row.id,
					scope: "j",
					status: row.status,
					updatedAt: row.updatedAt,
					claimedUntil: row.claimedUntil,
				},
				data: {
					status: "FAILED",
					providerWebhookId: null,
					registeredAt: null,
					lastDeliveryAt: null,
					claimedUntil: null,
					deletedAt: null,
					note: "provider: registration unresolved",
				},
			});
		}

		if (target) {
			await register();
			return stats;
		}
		await honourReconcileRequest(at);

		// New heartbeat registrations are always scoped to a supported encoding.
		const heartbeat = deps.heartbeat ? await deps.heartbeat() : null;
		await reconcilePerEncodingHeartbeats({
			resetCleanupResult: (id, providerId, ownerToken) =>
				recordResetCleanupWebhookResult(
					deps.prisma,
					deps.cipher,
					id,
					providerId,
					ownerToken,
				),
			prisma: deps.prisma,
			at,
			heartbeat,
			rolloutEnabledAt: deps.heartbeatRolloutEnabledAt,
			ingressBase,
			masterSecret: master.secret,
			keyId,
			providerFor,
			spend,
			stats,
		});

		// ---- 1. retire -------------------------------------------------------
		const active = await deps.prisma.webhookRegistration.findMany({
			where: {
				OR: [
					{ status: "ACTIVE" },
					// Include both uncertain POSTs and rows skipped before
					// ingress existed. The latter need only local retirement.
					{
						scope: "j",
						status: { in: ["FAILED", "SKIPPED"] },
					},
					{
						scope: "hb",
						encodingId: { startsWith: "account:" },
						providerWebhookId: { not: null },
						status: { in: ["FAILED", "SKIPPED"] },
					},
				],
			},
			include: {
				encodingJob: {
					select: {
						status: true,
						createdAt: true,
						bitmovinEncodingId: true,
						stepLog: true,
						...ownerSelect,
					},
				},
				liveChannelRun: {
					select: {
						status: true,
						createdAt: true,
						bitmovinEncodingId: true,
						stepLog: true,
						liveChannel: { select: ownerSelect },
					},
				},
			},
			orderBy: { createdAt: "asc" },
		});
		for (const row of active) {
			if (row.scope !== "j" && row.scope !== "hb") continue;
			// Individual heartbeat cleanup (including ambiguous FAILED intents) is
			// handled above; never send an encoding hook to the account DELETE API.
			if (row.scope === "hb" && !row.encodingId.startsWith("account:"))
				continue;
			if (
				row.scope === "hb" &&
				(row.kind !== HEARTBEAT_WEBHOOK_KIND ||
					row.encodingId !== heartbeatRegistrationKey(row.bitmovinAccountId))
			)
				continue;
			const intent = registrationIntent(row.configuration);
			const staleId = legacyRotation(row);
			const neverInstalled =
				row.scope === "j" &&
				!row.providerWebhookId &&
				(intent.createAttempted === false ||
					(row.status === "SKIPPED" &&
						!row.url &&
						intent.createAttempted === undefined));
			if (
				row.scope === "j" &&
				(!isManagedWebhookKind(row.kind) ||
					(!neverInstalled &&
						row.status !== "ACTIVE" &&
						!intent.createAttempted &&
						!row.providerWebhookId))
			)
				continue;
			const reason =
				row.scope === "hb"
					? "perEncodingOnly"
					: retireReason(row, ingressBase, keyId);
			if (
				reason === null ||
				(neverInstalled &&
					(reason === "keyRotated" || reason === "ingressChanged"))
			) {
				continue;
			}
			if (row.nextAttemptAt && row.nextAttemptAt > at) {
				continue; // backing off
			}
			if (row.claimedUntil && row.claimedUntil > at) {
				continue; // claimed by another worker
			}
			if (!neverInstalled && reason !== "accountScopeChanged") {
				if ((!row.providerWebhookId || staleId) && !canBeginLookup()) continue;
				if (!spend()) continue;
			}
			const claimUntil = new Date(now().getTime() + CLAIM_MS);
			const claimed = await deps.prisma.webhookRegistration.updateMany({
				where: {
					id: row.id,
					status: row.status,
					updatedAt: row.updatedAt,
					AND: [
						{ OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: at } }] },
						{ OR: [{ claimedUntil: null }, { claimedUntil: { lte: at } }] },
					],
				},
				data: {
					claimedUntil: claimUntil,
					...(staleId
						? {
								providerWebhookId: null,
								registeredAt: null,
								lastDeliveryAt: null,
							}
						: {}),
				},
			});
			if (claimed.count === 0) {
				continue;
			}
			let providerWebhookId = staleId ? null : row.providerWebhookId;
			let staleScope = reason === "accountScopeChanged";
			try {
				if (!neverInstalled) {
					if (staleScope) throw new Error("Webhook credential scope changed");
					const api = await providerFor(row.bitmovinAccountId);
					const more = () => canSend(claimUntil) && spend();
					if (!canSend(claimUntil)) throw new Error("Deletion claim expired");
					if (row.scope === "hb") {
						if (providerWebhookId) await api.removeHeartbeat(providerWebhookId);
					} else {
						if (!isManagedWebhookKind(row.kind))
							throw new Error("Unknown webhook kind");
						const currentScope =
							row.liveChannelRun?.liveChannel.bitmovinAccount
								?.resourceScopeVersion ??
							row.encodingJob?.bitmovinAccount?.resourceScopeVersion;
						if (
							(currentScope && currentScope !== api.resourceScopeVersion) ||
							!matchesRegistrationScope(
								row,
								row.encodingJob ?? row.liveChannelRun,
								api,
								"existing",
							)
						) {
							staleScope = true;
							throw new Error("Webhook credential scope changed");
						}
						if (!providerWebhookId) {
							if (!row.url) throw new Error("Missing registration URL");
							const found = await api.findOwned(
								row.encodingId,
								row.kind,
								row.url,
								() => spendPage(claimUntil),
								row.configuration,
							);
							if (!Array.isArray(found)) {
								await pauseLookup(
									row,
									claimUntil,
									found,
									api.resourceScopeVersion,
								);
								continue;
							}
							providerWebhookId = uniqueWebhookId(found);
							// Persist positive evidence *before* DELETE. If the DELETE
							// response or the following DB commit is lost we can still
							// retry by this ID and bind delayed signed receipts.
							const recorded = await deps.prisma.webhookRegistration.updateMany(
								{
									where: {
										id: row.id,
										claimedUntil: claimUntil,
										providerWebhookId: null,
									},
									data: {
										providerWebhookId,
										// A terminal lookup proves identity only. The recovered
										// hook may have replaced one registered before this wait.
										registeredAt: null,
										configuration: adoptedConfiguration(
											row.configuration,
											api.resourceScopeVersion,
										),
									},
								},
							);
							if (!recorded.count) continue;
							if (!more()) throw new Error("Deletion budget exhausted");
						}
						// A job-scoped history becomes unavailable once its hook is removed.
						// Keep the DELETE slot and, for manifests, both follow-up slots
						// (DELETE plus a possible 404 confirmation) ahead of these reads.
						const hook: Parameters<typeof recordHistory>[1] = {
							id: row.id,
							kind: row.kind,
							bitmovinAccountId: row.bitmovinAccountId,
							encodingId: row.encodingId,
							encodingJobId: row.encodingJobId,
							liveChannelRunId: row.liveChannelRunId,
							scope: "j",
							claimedUntil: claimUntil,
							providerWebhookId,
						};
						const manifest = isManifestWebhookKind(row.kind);
						if (
							reason === "terminal" &&
							// Direct encoder deliveries have no comparable notification states.
							row.kind !== "liveManifestReady" &&
							historyMs > 0 &&
							budget > (manifest ? 2 : 0) &&
							now().getTime() + 20_000 < claimUntil.getTime() &&
							(row.liveChannelRun
								? row.liveChannelRun.bitmovinEncodingId === row.encodingId &&
									!row.encodingJob
								: row.encodingJob &&
									vodWebhookResources(row.encodingJob)[
										manifest ? "manifestIds" : "encodingIds"
									].includes(row.encodingId)) &&
							spend()
						) {
							const started = performance.now();
							try {
								const summary = await api
									.readNotificationHistory(
										row.encodingId,
										providerWebhookId,
										() =>
											budget > (manifest ? 2 : 0) &&
											performance.now() - started < historyMs &&
											now().getTime() + 20_000 < claimUntil.getTime() &&
											spend(),
									)
									.catch(() => unavailableHistory);
								if (!canSend(claimUntil))
									throw new Error("Deletion claim expired");
								await recordHistory(deps.prisma, hook, {
									...summary,
									capturedAt: now().toISOString(),
								});
							} finally {
								historyMs -= performance.now() - started;
							}
						}
						if (!canSend(claimUntil)) throw new Error("Deletion claim expired");
						await markRemovalAttempt(deps.prisma, hook, now());
						if (!canSend(claimUntil)) throw new Error("Deletion claim expired");
						await api.remove(row.encodingId, row.kind, providerWebhookId, more);
					}
				}
				await deps.prisma.webhookRegistration.updateMany({
					where: {
						id: row.id,
						claimedUntil: claimUntil,
					},
					data: {
						status: "DELETED",
						deletedAt: row.scope === "j" ? now() : at,
						note: reason,
						nextAttemptAt: null,
						claimedUntil: null,
						attempts: 0,
					},
				});
				stats.retired += 1;
			} catch {
				await deps.prisma.webhookRegistration.updateMany({
					where: {
						id: row.id,
						claimedUntil: claimUntil,
					},
					data: {
						...(staleScope ? { status: "FAILED" as const } : {}),
						note: staleScope
							? "provider: account scope changed"
							: !providerWebhookId
								? "provider: registration unresolved"
								: `delete failed (${reason})`,
						attempts: row.attempts + 1,
						nextAttemptAt: nextRegistrationAttemptAt(row.attempts + 1, at),
						claimedUntil: null,
					},
				});
				stats.failed += 1;
				log(
					`[webhook-registrar] delete failed for ${row.encodingId}/${row.kind} (${reason})`,
				);
			} finally {
				const remaining = await deps.prisma.webhookRegistration.findMany({
					where: { id: row.id },
					select: { id: true },
					take: 1,
				});
				if (!remaining.length)
					await recordResetCleanupWebhookResult(
						deps.prisma,
						deps.cipher,
						row.id,
						providerWebhookId,
						claimUntil.toISOString(),
					);
			}
		}

		// ---- 2. register -----------------------------------------------------
		await register();
		async function register() {
			let historyEpoch: string | null | undefined;
			const candidates = await liveEncodings(target);
			if (!candidates.length) return;
			const existing = await deps.prisma.webhookRegistration.findMany({
				where: { encodingId: { in: candidates.map((c) => c.encodingId) } },
			});
			const byEncoding = new Map<string, typeof existing>();
			for (const row of existing) {
				const rows = byEncoding.get(row.encodingId) ?? [];
				rows.push(row);
				byEncoding.set(row.encodingId, rows);
			}
			for (const candidate of candidates) {
				const rows = byEncoding.get(candidate.encodingId) ?? [];
				// Preserve the original shared endpoint for the four legacy
				// kinds. Each new kind has its own independently revocable token.
				const sibling = rows.find(
					(r) =>
						isWebhookRegistrationKind(r.kind) &&
						sameOwner(r, candidate) &&
						(r.status === "ACTIVE" || r.status === "FAILED") &&
						r.url &&
						r.keyId === keyId &&
						ingressBase &&
						webhookUrlMatchesBase(r.url, ingressBase),
				);
				const sharedToken =
					(sibling?.url ? tokenFromReceiverUrl(sibling.url) : null) ??
					newWebhookToken();
				for (const kind of candidate.kinds) {
					const row = rows.find((r) => r.kind === kind);
					if (
						row?.status === "ACTIVE" ||
						(row?.nextAttemptAt && row.nextAttemptAt > at) ||
						(row?.claimedUntil && row.claimedUntil > at) ||
						(row && !sameOwner(row, candidate))
					)
						continue;
					if (!ingressBase) {
						if (!row) {
							await ensureRow(candidate, kind, "ingressUnavailable");
							stats.skipped++;
						}
						continue;
					}
					const owner = await ensureRow(candidate, kind, "pending");
					if (
						!owner ||
						!sameOwner(owner, candidate) ||
						owner.status === "ACTIVE" ||
						// A legacy claim may have appeared after normalization.
						(owner.status === "DELETED" && owner.claimedUntil) ||
						(owner.claimedUntil && owner.claimedUntil > at) ||
						(owner.nextAttemptAt && owner.nextAttemptAt > at)
					)
						continue;
					const intent = registrationIntent(owner.configuration);
					const uncertain =
						owner.status !== "DELETED" && intent.createAttempted === true;
					if (
						owner.status !== "DELETED" &&
						owner.providerWebhookId &&
						!legacyRotation(owner)
					)
						continue;
					if (uncertain && !canBeginLookup()) continue;
					if (
						intent.resourceScopeVersion &&
						intent.resourceScopeVersion !== candidate.resourceScopeVersion
					)
						continue;
					// Preserve an unresolved receiver until retirement can reconcile
					// its exact URL. A stale snapshot cannot revoke someone else's hook.
					const saved =
						owner.url &&
						owner.status !== "DELETED" &&
						owner.keyId === keyId &&
						webhookUrlMatchesBase(owner.url, ingressBase)
							? tokenFromReceiverUrl(owner.url)
							: null;
					if (uncertain && !saved) continue;
					const token =
						saved ??
						(isWebhookRegistrationKind(kind) ? sharedToken : newWebhookToken());
					const url = `${ingressBase}${webhookReceiverPath("j", token)}`;
					if (uncertain && url !== owner.url) continue;
					if (!spend()) return;
					const tokenHash = hashWebhookToken(token);
					const claimUntil = new Date(now().getTime() + CLAIM_MS);
					// Validate the original resource before recording even a pending
					// CREATE. A skipped hook may first see ingress after a tenant change.
					const where: Prisma.WebhookRegistrationWhereInput = {
						id: owner.id,
						updatedAt: owner.updatedAt,
						scope: "j",
						bitmovinAccountId: candidate.bitmovinAccountId,
						encodingJobId: candidate.encodingJobId,
						liveChannelRunId: candidate.liveChannelRunId,
						encodingId: candidate.encodingId,
						kind,
						status: { in: ["SKIPPED", "FAILED", "DELETED"] },
						AND: [
							{
								OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: at } }],
							},
							{ OR: [{ claimedUntil: null }, { claimedUntil: { lte: at } }] },
						],
					};
					const api = await providerFor(candidate.bitmovinAccountId).catch(
						() => null,
					);
					if (
						!api ||
						api.resourceScopeVersion !== candidate.resourceScopeVersion ||
						!matchesRegistrationScope(
							owner,
							candidate,
							api,
							uncertain ? "existing" : "create",
						) ||
						!canSend(claimUntil)
					) {
						const attempts = owner.attempts + 1;
						const blocked = await deps.prisma.webhookRegistration.updateMany({
							where,
							data: {
								attempts,
								nextAttemptAt: nextRegistrationAttemptAt(attempts, at),
								note:
									api && canSend(claimUntil)
										? "provider: account scope changed"
										: "provider: registration failed",
							},
						});
						stats.failed += blocked.count;
						continue;
					}
					// Pin this tenant's history generation before fresh POSTs. Recovery
					// belongs to the original attempt, even if a purge occurred meanwhile.
					if (!uncertain && historyEpoch === undefined)
						historyEpoch = await readHistoryEpoch(deps.prisma);
					if (!canSend(claimUntil)) continue;
					const claimed = await deps.prisma.webhookRegistration.updateMany({
						where,
						data: {
							// If the previous token was retired, the new POST is an
							// unresolved intent until its provider ID is committed.
							status: "SKIPPED",
							deletedAt: null,
							claimedUntil: claimUntil,
							url,
							tokenHash,
							keyId,
							providerWebhookId: null,
							...(owner.tokenHash !== tokenHash || legacyRotation(owner)
								? { lastDeliveryAt: null, registeredAt: null }
								: {}),
							...(!uncertain
								? {
										configuration: {
											createAttempted: true,
											// A reused row's createdAt can predate this subscription
											// or carry the previous writer's local time.
											...(historyEpoch
												? {
														historyEpoch,
														historyStartedAt: now().toISOString(),
													}
												: {}),
											resourceScopeVersion: candidate.resourceScopeVersion,
										},
									}
								: {}),
						},
					});
					if (claimed.count === 0) continue;
					let mayHaveCommitted = uncertain;
					try {
						const more = () => spendPage(claimUntil);
						if (!canSend(claimUntil))
							throw new Error("Registration claim expired");
						let providerWebhookId: string;
						if (uncertain) {
							// A negative or non-unique listing does not disprove a lost
							// POST. It may still commit after this GET returns.
							const found = await api.findOwned(
								candidate.encodingId,
								kind,
								url,
								more,
								owner.configuration,
							);
							if (!Array.isArray(found)) {
								await pauseLookup(
									owner,
									claimUntil,
									found,
									api.resourceScopeVersion,
								);
								continue;
							}
							providerWebhookId = uniqueWebhookId(found);
						} else {
							const signature = {
								type: "HMAC" as const,
								key: deriveWebhookKey(master.secret, token),
							};
							mayHaveCommitted = true;
							try {
								const created = await withProviderCreateRefusal(() =>
									api.create(candidate.encodingId, kind, { url, signature }),
								);
								providerWebhookId = created.id;
							} catch (error) {
								// Only a refusal from CREATE itself authorizes a retry.
								if (error instanceof ProviderCreateRefusal)
									mayHaveCommitted = false;
								throw error;
							}
						}
						await completeRegistration(owner.id, claimUntil, {
							status: "ACTIVE",
							...(uncertain
								? {
										configuration: adoptedConfiguration(
											owner.configuration,
											api.resourceScopeVersion,
										),
									}
								: {}),
							providerWebhookId,
							url,
							tokenHash,
							keyId,
							note: null,
							attempts: 0,
							nextAttemptAt: null,
							claimedUntil: null,
							registeredAt: now(),
							deletedAt: null,
						});
						stats.registered += 1;
					} catch {
						// The provider exception can include the URL and HMAC key.
						const attempts = owner.attempts + 1;
						await completeRegistration(owner.id, claimUntil, {
							status: "FAILED",
							note: mayHaveCommitted
								? "provider: registration unresolved"
								: "provider: registration failed",
							...(!mayHaveCommitted
								? {
										configuration: {
											createAttempted: false,
											resourceScopeVersion: candidate.resourceScopeVersion,
										},
									}
								: {}),
							attempts,
							nextAttemptAt: nextRegistrationAttemptAt(attempts, at),
							claimedUntil: null,
						});
						stats.failed += 1;
						log(
							`[webhook-registrar] create failed for ${candidate.encodingId}/${kind}`,
						);
					}
				}
			}
		}

		// ---- 3. prune --------------------------------------------------------
		const pruned = await deps.prisma.webhookRegistration.deleteMany({
			where: {
				status: "DELETED",
				claimedUntil: null,
				deletedAt: {
					lt: new Date(at.getTime() - REGISTRATION_TOMBSTONE_TTL_MS),
				},
			},
		});
		stats.pruned = pruned.count;
		// Heartbeat pushes land in WebhookEvent (one row per interval per live
		// encoding: 4,320/day at 20 s, 86,400/day at 1 s) and had no retention
		// (rev414 R4). Bounded like the LiveHeartbeat prune: oldest first,
		// ≤ HEARTBEAT_EVENT_PRUNE_BATCH per tick, only rows past the TTL.
		const staleHeartbeats = await deps.prisma.webhookEvent.findMany({
			where: {
				eventType: "LIVE_ENCODING_HEARTBEAT",
				receivedAt: {
					lt: new Date(at.getTime() - HEARTBEAT_EVENT_RETENTION_MS),
				},
			},
			select: { id: true },
			orderBy: { receivedAt: "asc" },
			take: HEARTBEAT_EVENT_PRUNE_BATCH,
		});
		if (staleHeartbeats.length > 0) {
			const prunedEvents = await deps.prisma.webhookEvent.deleteMany({
				where: { id: { in: staleHeartbeats.map((row) => row.id) } },
			});
			stats.heartbeatEventsPruned = prunedEvents.count;
		}
		return stats;
	}

	type Candidate = {
		createdAt: Date;
		stepLog: unknown;
		resourceScopeVersion: string;
		kinds: readonly ManagedWebhookKind[];
		encodingId: string;
		bitmovinAccountId: string;
		encodingJobId: string | null;
		liveChannelRunId: string | null;
	};

	function sameOwner(
		row: {
			scope: string;
			bitmovinAccountId: string;
			encodingJobId: string | null;
			liveChannelRunId: string | null;
		},
		candidate: Candidate,
	) {
		return (
			row.scope === "j" &&
			row.bitmovinAccountId === candidate.bitmovinAccountId &&
			row.encodingJobId === candidate.encodingJobId &&
			row.liveChannelRunId === candidate.liveChannelRunId
		);
	}

	async function liveEncodings(
		target?: RegistrationTarget,
	): Promise<Candidate[]> {
		const jobs =
			target && "liveChannelRunId" in target
				? []
				: await deps.prisma.encodingJob.findMany({
						where: {
							...(target ? { id: target.encodingJobId } : {}),
							bitmovinAccountId: { not: null },
							status: { in: [...REGISTRABLE_JOB_STATUSES] },
						},
						select: {
							id: true,
							createdAt: true,
							bitmovinEncodingId: true,
							...ownerSelect,
							stepLog: true,
						},
					});
		const runs =
			target && "encodingJobId" in target
				? []
				: await deps.prisma.liveChannelRun.findMany({
						where: {
							...(target ? { id: target.liveChannelRunId } : {}),
							bitmovinEncodingId: { not: null },
							status: { in: [...LIVE_RUN_LIVE_STATUSES] },
							liveChannel: { bitmovinAccountId: { not: null } },
						},
						select: {
							id: true,
							createdAt: true,
							bitmovinEncodingId: true,
							stepLog: true,
							liveChannel: { select: ownerSelect },
						},
					});
		const out: Candidate[] = [];
		for (const job of jobs) {
			if (!job.bitmovinAccountId || !job.bitmovinAccount?.resourceScopeVersion)
				continue;
			const owner = {
				createdAt: job.createdAt,
				stepLog: job.stepLog,
				bitmovinAccountId: job.bitmovinAccountId,
				resourceScopeVersion: job.bitmovinAccount.resourceScopeVersion,
				encodingJobId: job.id,
				liveChannelRunId: null,
			};
			const { encodingIds, manifestIds } = vodWebhookResources(job);
			for (const encodingId of encodingIds)
				out.push({ ...owner, encodingId, kinds: VOD_WEBHOOK_KINDS });
			for (const encodingId of manifestIds)
				out.push({ ...owner, encodingId, kinds: MANIFEST_WEBHOOK_KINDS });
		}
		for (const run of runs) {
			if (
				run.bitmovinEncodingId &&
				run.liveChannel.bitmovinAccountId &&
				run.liveChannel.bitmovinAccount?.resourceScopeVersion &&
				liveOwnsRegistration(run, run.bitmovinEncodingId)
			) {
				out.push({
					createdAt: run.createdAt,
					stepLog: run.stepLog,
					resourceScopeVersion:
						run.liveChannel.bitmovinAccount.resourceScopeVersion,
					kinds: LIVE_WEBHOOK_KINDS,
					encodingId: run.bitmovinEncodingId,
					bitmovinAccountId: run.liveChannel.bitmovinAccountId,
					encodingJobId: null,
					liveChannelRunId: run.id,
				});
			}
		}
		return out;
	}

	async function completeRegistration(
		id: string,
		claimedUntil: Date,
		data: Prisma.WebhookRegistrationUpdateManyMutationInput,
	) {
		const result = await deps.prisma.webhookRegistration.updateMany({
			where: { id, claimedUntil },
			data,
		});
		if (!result.count)
			await recordResetCleanupWebhookResult(
				deps.prisma,
				deps.cipher,
				id,
				typeof data.providerWebhookId === "string"
					? data.providerWebhookId
					: null,
				claimedUntil.toISOString(),
			);
		return result;
	}

	async function ensureRow(
		candidate: Candidate,
		kind: ManagedWebhookKind,
		note: string,
	) {
		const where = {
			encodingId_kind: { encodingId: candidate.encodingId, kind },
		};
		try {
			return await deps.prisma.webhookRegistration.upsert({
				where,
				create: {
					createdAt: now(),
					scope: "j",
					encodingId: candidate.encodingId,
					kind,
					bitmovinAccountId: candidate.bitmovinAccountId,
					encodingJobId: candidate.encodingJobId,
					liveChannelRunId: candidate.liveChannelRunId,
					status: "SKIPPED",
					note,
				},
				// No mutable ownership transfer, including in a concurrent tick.
				update: {},
			});
		} catch (error) {
			// An empty UPDATE can make this a read-then-insert in Prisma.
			// A simultaneous preflight and sweep can therefore race on INSERT.
			if (
				error &&
				typeof error === "object" &&
				"code" in error &&
				error.code === "P2002"
			) {
				// A globally unique resource/kind pair can be outside the
				// tenant. Never assume ownership when no row is visible.
				return deps.prisma.webhookRegistration.findUnique({ where });
			}
			throw error;
		}
	}

	/**
	 * Settings → Webhooks "re-register now" writes an AppSetting timestamp;
	 * the next tick clears every backoff so SKIPPED/FAILED rows retry at once
	 * (ACTIVE rows under a moved ingress are retired by rule 1 regardless).
	 */
	async function honourReconcileRequest(at: Date): Promise<void> {
		const row = await deps.prisma.appSetting.findUnique({
			where: { key: WEBHOOK_RECONCILE_REQUEST_KEY },
			select: { value: true },
		});
		const requested =
			typeof row?.value === "object" &&
			row.value !== null &&
			typeof (row.value as { requestedAt?: unknown }).requestedAt === "string"
				? (row.value as { requestedAt: string; handledAt?: string })
				: null;
		if (!requested || requested.handledAt === requested.requestedAt) {
			return;
		}
		// Backoffs only. A live claim (`claimedUntil`) is another worker's
		// provider call in flight and stays untouched — releasing it here once
		// orphaned a hook at Bitmovin (rev412/rev413).
		await deps.prisma.webhookRegistration.updateMany({
			where: { status: { in: ["SKIPPED", "FAILED"] } },
			data: { nextAttemptAt: null },
		});
		await deps.prisma.appSetting.update({
			where: { key: WEBHOOK_RECONCILE_REQUEST_KEY },
			data: {
				value: {
					requestedAt: requested.requestedAt,
					handledAt: requested.requestedAt,
					handledOn: at.toISOString(),
				},
			},
		});
		log(
			"[webhook-registrar] re-register requested from Settings — backoffs cleared",
		);
	}

	return {
		tick: () => reconcile(),
		async registerFor(target: RegistrationTarget): Promise<void> {
			await reconcile(target);
		},
	};
}

function adoptedConfiguration(configuration: unknown, scopeVersion: string) {
	const next = recoveryConfiguration(configuration, null, scopeVersion);
	delete next.firstRemovalAttemptAt;
	return next;
}

// Bound the proven subscription lifetime before DELETE can commit remotely.
// deletedAt remains the confirmed retirement time for retention and legacy
// rotation detection. Retry if a signed receipt updates this same JSON.
async function markRemovalAttempt(
	prisma: AppPrismaClient,
	where: Parameters<typeof recordHistory>[1],
	at: Date,
) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const [row] = await prisma.webhookRegistration.findMany({
			where,
			select: { configuration: true },
			take: 1,
		});
		if (!row) throw new Error("Removal claim lost");
		const config = row.configuration;
		const object =
			config === null || (typeof config === "object" && !Array.isArray(config));
		if (object && config?.firstRemovalAttemptAt !== undefined) return;
		const result = await prisma.webhookRegistration.updateMany({
			where: { ...where, configuration: { equals: config ?? DB_NULL } },
			// Keep unknown legacy metadata intact, withholding lifetime coverage.
			data: object
				? {
						configuration: {
							...config,
							firstRemovalAttemptAt: at.toISOString(),
						},
					}
				: { registeredAt: null },
		});
		if (result.count) return;
	}
	throw new Error("Removal marker write conflicted");
}

// A linked account describes today's tenant. Only a registration or resource
// stamp, or continuity since before both the owner and the registration
// existed, proves the original scope.
function matchesRegistrationScope(
	row: {
		bitmovinAccountId: string;
		encodingId: string;
		configuration: unknown;
		createdAt: Date;
	},
	owner: { stepLog: unknown; createdAt: Date } | null,
	api: RegistrarProviderApi,
	operation: "existing" | "create",
): boolean {
	const intent = registrationIntent(row.configuration).resourceScopeVersion;
	if (intent && intent !== api.resourceScopeVersion) return false;
	const origin = webhookResourceAccount(owner?.stepLog, row.encodingId);
	if (origin)
		return (
			origin !== "conflict" &&
			origin.id === row.bitmovinAccountId &&
			origin.version === api.resourceScopeVersion
		);
	// An old worker could stamp an attempted CREATE before a refusal.
	// A fresh POST always requires independent proof for the resource.
	if (operation === "existing" && intent) return true;
	if (!api.resourceScopeSince) return false;
	const earliest = Math.min(
		+row.createdAt,
		owner ? +owner.createdAt : +row.createdAt,
	);
	return (
		+api.resourceScopeSince + LEGACY_CLOCK_MARGIN_MS <
		earliest - LEGACY_CLOCK_MARGIN_MS
	);
}

type ResourceOwner = {
	bitmovinAccountId: string | null;
	bitmovinAccount: { resourceScopeVersion: string } | null;
};

function liveOwnsRegistration(
	run: { stepLog: unknown; liveChannel: ResourceOwner },
	id: string,
) {
	return vodWebhookResources({
		stepLog: run.stepLog,
		bitmovinEncodingId: id,
		...run.liveChannel,
	}).encodingIds.includes(id);
}

function retireReason(
	row: {
		encodingJobId: string | null;
		liveChannelRunId: string | null;
		encodingId: string;
		kind: string;
		bitmovinAccountId: string;
		configuration: Prisma.JsonValue;
		encodingJob:
			| (ResourceOwner & {
					status: EncodingJobStatus;
					stepLog: unknown;
					bitmovinEncodingId: string | null;
			  })
			| null;
		liveChannelRun: {
			liveChannel: ResourceOwner;
			stepLog: unknown;
			status: LiveChannelStatus;
			bitmovinEncodingId: string | null;
		} | null;
		url: string | null;
		keyId: string | null;
	},
	ingressBase: string | null,
	keyId: string,
): RetireReason | null {
	const account = row.encodingJob ?? row.liveChannelRun?.liveChannel;
	const scope = registrationIntent(row.configuration).resourceScopeVersion;
	const origin = webhookResourceAccount(
		row.encodingJob?.stepLog,
		row.encodingId,
	);
	if (
		origin &&
		(origin === "conflict" ||
			origin.id !== row.bitmovinAccountId ||
			origin.version !== account?.bitmovinAccount?.resourceScopeVersion)
	)
		return "accountScopeChanged";
	if (
		row.liveChannelRun &&
		!liveOwnsRegistration(row.liveChannelRun, row.encodingId)
	)
		return "accountScopeChanged";
	if (
		account &&
		(account.bitmovinAccountId !== row.bitmovinAccountId ||
			(scope && scope !== account.bitmovinAccount?.resourceScopeVersion))
	)
		return "accountScopeChanged";
	if (row.encodingJobId === null && row.liveChannelRunId === null) {
		return "orphan";
	}
	if (
		row.encodingJob &&
		(TERMINAL_JOB_STATUSES as readonly EncodingJobStatus[]).includes(
			row.encodingJob.status,
		)
	) {
		return "terminal";
	}
	if (
		row.liveChannelRun &&
		(TERMINAL_RUN_STATUSES as readonly LiveChannelStatus[]).includes(
			row.liveChannelRun.status,
		)
	) {
		return "terminal";
	}
	// An RTMP rebuild can replace an encoder within the same run.
	// A ladder has no single active ID. Manifest IDs are separate resources.
	const current =
		row.liveChannelRun?.bitmovinEncodingId ??
		row.encodingJob?.bitmovinEncodingId;
	if (current && !isManifestWebhookKind(row.kind) && row.encodingId !== current)
		return "encoderReplaced";
	if (
		ingressBase !== null &&
		(row.url === null || !webhookUrlMatchesBase(row.url, ingressBase))
	) {
		return "ingressChanged";
	}
	if (row.keyId !== keyId) {
		return "keyRotated";
	}
	return null;
}
