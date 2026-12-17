import { SignatureType, WebhookHttpMethod } from "@bitmovin/api-sdk";
import {
	isWebhookRegistrationKind,
	type WebhookRegistrationKind,
} from "@bitovp/core";
import { type AppPrismaClient, writeAuditLog } from "@bitovp/db";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import { createRetryingFetch } from "../orchestrator/retrying-fetch";
import { classifyHistoryProbe } from "./history-counts";
import { HISTORY_LIMIT, summarizeHistory } from "./provider-history";
import type { RegistrarProviderApi } from "./registrar";
import {
	findResourceNotifications,
	resourceNotification,
	scanWebhookPages,
} from "./resource-notifications";

/**
 * The registrar's provider boundary (WP-G G-2): encoding and manifest
 * webhook registrations behind the same audit trail every
 * other worker-side Bitmovin call leaves (C7). The signature KEY is in the
 * request Bitmovin receives and is redacted from the audit snapshot: an
 * audit row is readable by every ADMIN and a key in a log is a key.
 *
 * For manifests, only the verified notification lookup can establish absence.
 * Other removal paths accept 404. Failures propagate for registrar backoff.
 */
export const WEBHOOK_REGISTRAR_ACTOR = "worker:webhook-registrar";

/** Every method the registrar calls — the structural probe pins these. */
export const REQUIRED_PER_ENCODING_METHODS = [
	"createByEncodingId",
	"listByEncodingId",
	"deleteByEncodingIdAndWebhookId",
] as const;

type PerEncodingApi = {
	listByEncodingId(
		encodingId: string,
		params: { offset: number; limit: number },
	): Promise<{
		items?: { id?: string; url?: string }[];
		offset?: number;
		totalCount?: number;
	}>;
	createByEncodingId(
		encodingId: string,
		webhook: {
			url: string;
			signature: { type: "HMAC"; key: string };
			method: WebhookHttpMethod.POST;
			insecureSsl: false;
		},
	): Promise<{ id?: string }>;
	deleteByEncodingIdAndWebhookId(
		encodingId: string,
		webhookId: string,
	): Promise<unknown>;
};

function encodingNotificationPath(id: string, kind: WebhookRegistrationKind) {
	const suffix = {
		finished: "finished",
		error: "error",
		transferError: "transfer-error",
		liveManifestReady: "live-manifest-ready",
	}[kind];
	return `/notifications/webhooks/encoding/encodings/${id}/${suffix}`;
}

/** Only retirement of previously owned account-level hooks remains. */
type HeartbeatApi = { deleteByWebhookId(webhookId: string): Promise<unknown> };

export const REQUIRED_HEARTBEAT_METHODS = [
	"deleteByWebhookId",
	"createByEncodingId",
	"listByEncodingId",
	"getByEncodingIdAndWebhookId",
	"deleteByEncodingIdAndWebhookId",
] as const;

export function heartbeatApi(api: BitmovinApi): HeartbeatApi {
	return api.notifications.webhooks.encoding.encodings
		.liveEncodingHeartbeat as unknown as HeartbeatApi;
}

export function perEncodingApi(
	api: BitmovinApi,
	kind: WebhookRegistrationKind,
): PerEncodingApi {
	const group = api.notifications.webhooks.encoding
		.encodings as unknown as Record<WebhookRegistrationKind, PerEncodingApi>;
	return group[kind];
}

/** The SDK's BitmovinError carries `httpStatusCode` (see ops/shared.ts). */
function httpStatusOf(err: unknown): number | undefined {
	const status =
		typeof err === "object" && err !== null
			? (err as { httpStatusCode?: unknown }).httpStatusCode
			: undefined;
	return typeof status === "number" ? status : undefined;
}

function isNotFound(err: unknown): boolean {
	return httpStatusOf(err) === 404;
}

export function createRegistrarProvider(deps: {
	prisma: AppPrismaClient;
	revealBitmovinAccount(accountId: string): Promise<{
		apiKey: string;
		tenantOrgId: string | null;
		resourceScopeVersion: string;
		resourceScopeSince?: Date;
	}>;
	/** Test seam: the SDK constructor. */
	makeApi?: (args: ConstructorParameters<typeof BitmovinApi>[0]) => BitmovinApi;
}): (bitmovinAccountId: string) => Promise<RegistrarProviderApi> {
	const makeApi =
		deps.makeApi ??
		((args) =>
			new BitmovinApi({
				apiKey: args.apiKey,
				...(args.tenantOrgId ? { tenantOrgId: args.tenantOrgId } : {}),
				fetch: args.fetch ?? registrarFetch(),
			}));
	return async (bitmovinAccountId) => {
		const account = await deps.revealBitmovinAccount(bitmovinAccountId);
		const binding = {
			apiKey: account.apiKey,
			...(account.tenantOrgId ? { tenantOrgId: account.tenantOrgId } : {}),
		};
		const api = makeApi(binding);
		// writeAuditLog never throws (an audit failure must not fail the call
		// it documents) — the same contract sdk-ops relies on.
		const audited = async <T>(
			method: string,
			path: string,
			request: unknown,
			call: () => Promise<T>,
			response: (result: T) => unknown,
		): Promise<T> => {
			const startedAt = Date.now();
			try {
				const result = await call();
				await writeAuditLog(deps.prisma, {
					actor: WEBHOOK_REGISTRAR_ACTOR,
					method,
					path,
					bitmovinAccountId,
					statusCode: 200,
					durationMs: Date.now() - startedAt,
					request,
					response: response(result),
				});
				return result;
			} catch (err) {
				await writeAuditLog(deps.prisma, {
					actor: WEBHOOK_REGISTRAR_ACTOR,
					method,
					path,
					bitmovinAccountId,
					statusCode: httpStatusOf(err),
					durationMs: Date.now() - startedAt,
					request,
					// SDK messages may include nested stringified request bodies.
					// Keep the typed status and operation path, never exception text.
					error: "Webhook provider operation failed",
				});
				throw err;
			}
		};
		return {
			resourceScopeVersion: account.resourceScopeVersion,
			resourceScopeSince: account.resourceScopeSince,
			async getHeartbeatEncodingVersion(encodingId) {
				return audited(
					"GET",
					`/encoding/encodings/${encodingId}`,
					undefined,
					() => api.encoding.encodings.get(encodingId),
					(result) => ({
						requested: result.encoderVersion,
						resolved: result.selectedEncoderVersion,
					}),
				).then((result) => ({
					requested: result.encoderVersion ?? null,
					resolved: result.selectedEncoderVersion ?? null,
				}));
			},
			async listEncodingHeartbeats(encodingId) {
				const result: {
					id: string;
					name?: string;
					url?: string;
					interval?: number;
				}[] = [];
				for (let offset = 0; ; offset += 100) {
					const page = await audited(
						"GET",
						`/notifications/webhooks/encoding/encodings/${encodingId}/live-encoding-heartbeat`,
						{ offset, limit: 100 },
						() =>
							api.notifications.webhooks.encoding.encodings.liveEncodingHeartbeat.listByEncodingId(
								encodingId,
								{ offset, limit: 100 },
							),
						(page) => ({ count: page.items?.length ?? 0 }),
					);
					for (const hook of page.items ?? [])
						if (hook.id)
							result.push({
								id: hook.id,
								name: hook.name,
								url: hook.url,
								interval: hook.interval,
							});
					if ((page.items?.length ?? 0) < 100) return result;
				}
			},
			async getEncodingHeartbeatCustomData(encodingId, webhookId) {
				return audited(
					"GET",
					`/notifications/webhooks/encoding/encodings/${encodingId}/live-encoding-heartbeat/${webhookId}/customData`,
					undefined,
					() =>
						api.notifications.webhooks.encoding.encodings.liveEncodingHeartbeat.customdata.getCustomDataByEncodingIdAndWebhookId(
							encodingId,
							webhookId,
						),
					() => ({ present: true }),
				).then((result) => result.customData);
			},
			async createEncodingHeartbeat(encodingId, payload) {
				const result = await audited(
					"POST",
					`/notifications/webhooks/encoding/encodings/${encodingId}/live-encoding-heartbeat`,
					{
						name: payload.name,
						interval: payload.interval,
						url: "[redacted]",
						signature: { type: "HMAC", key: "[redacted]" },
						customData: "[correlation]",
					},
					() =>
						api.notifications.webhooks.encoding.encodings.liveEncodingHeartbeat.createByEncodingId(
							encodingId,
							{
								...payload,
								signature: { ...payload.signature, type: SignatureType.HMAC },
								method: WebhookHttpMethod.POST,
								insecureSsl: false,
							},
						),
					(result) => ({ id: result.id }),
				);
				if (!result.id) throw new Error("provider returned no webhook id");
				return { id: result.id };
			},
			async removeEncodingHeartbeat(encodingId, webhookId) {
				try {
					await audited(
						"DELETE",
						`/notifications/webhooks/encoding/encodings/${encodingId}/live-encoding-heartbeat/${webhookId}`,
						undefined,
						() =>
							api.notifications.webhooks.encoding.encodings.liveEncodingHeartbeat.deleteByEncodingIdAndWebhookId(
								encodingId,
								webhookId,
							),
						() => ({ id: webhookId }),
					);
				} catch (error) {
					if (!isNotFound(error)) throw error;
				}
			},
			async findOwned(resourceId, kind, receiver, spendPage, configuration) {
				if (!isWebhookRegistrationKind(kind))
					return audited(
						"GET",
						"/notifications",
						{ resourceId, kind },
						() =>
							findResourceNotifications(
								(read) => makeApi({ ...binding, fetch: read }),
								resourceId,
								kind,
								receiver,
								spendPage,
								configuration,
							),
						(ids) =>
							Array.isArray(ids) ? { matched: ids.length } : { partial: true },
					);
				return scanWebhookPages(
					"resource",
					(offset) =>
						audited(
							"GET",
							encodingNotificationPath(resourceId, kind),
							{ offset, limit: 100 },
							() =>
								perEncodingApi(api, kind).listByEncodingId(resourceId, {
									offset,
									limit: 100,
								}),
							(result) => ({ count: result.items?.length ?? 0 }),
						),
					resourceId,
					kind,
					receiver,
					spendPage,
					configuration,
				);
			},
			async create(encodingId, kind, payload) {
				const adapter = isWebhookRegistrationKind(kind)
					? {
							path: encodingNotificationPath(encodingId, kind),
							create: () =>
								perEncodingApi(api, kind).createByEncodingId(encodingId, {
									...payload,
									method: WebhookHttpMethod.POST,
									insecureSsl: false,
								}),
						}
					: resourceNotification(api, kind, encodingId);
				const created = await audited<{ id?: string }>(
					"POST",
					adapter.path,
					{ url: "[redacted]", signature: { type: "HMAC", key: "[redacted]" } },
					() => adapter.create(payload),
					(result) => ({ id: result.id }),
				);
				if (!created.id) {
					throw new Error("provider returned no webhook id");
				}
				return { id: created.id };
			},
			async readNotificationHistory(
				resourceId,
				notificationId,
				allowConfirmation,
			) {
				if (
					![resourceId, notificationId].every((id) =>
						/^[A-Za-z0-9_-]{1,128}$/.test(id),
					)
				) {
					throw new Error("Invalid notification history path");
				}
				const path = `/notifications/${notificationId}/states/${resourceId}`;
				const first = { offset: 0, limit: HISTORY_LIMIT };
				const summarize = (page: Parameters<typeof summarizeHistory>[2]) =>
					summarizeHistory(resourceId, notificationId, page);
				const page = await audited(
					"GET",
					path,
					first,
					() =>
						api.notifications.states.list(notificationId, resourceId, first),
					summarize,
				);
				const summary = summarize(page);
				// Bitmovin can supply a next link even for 0 of 0. Only probe a
				// fully accounted first page. Never follow an arbitrary link or
				// trade a DELETE slot for optional history.
				if (
					summary.status !== "partial" ||
					typeof page.next !== "string" ||
					!page.next ||
					summary.total === null ||
					summary.total !== page.items?.length ||
					!allowConfirmation?.()
				)
					return summary;
				const firstTotal = summary.total;
				const probe = {
					offset: Math.max(1, firstTotal),
					limit: HISTORY_LIMIT,
				};
				return audited(
					"GET",
					path,
					probe,
					async () => {
						const tail = await api.notifications.states.list(
							notificationId,
							resourceId,
							probe,
						);
						const total = tail.totalCount;
						if (
							typeof total !== "number" ||
							!Number.isSafeInteger(total) ||
							total < 0 ||
							(tail.offset !== undefined && tail.offset !== probe.offset) ||
							!Array.isArray(tail.items) ||
							tail.items.length > HISTORY_LIMIT ||
							(tail.limit !== undefined &&
								(!Number.isSafeInteger(tail.limit) ||
									tail.limit < Math.max(1, tail.items.length)))
						)
							return summary;
						// A state may arrive between reads. Keep the new lower bound
						// so a retry cannot restore a stale complete denominator.
						// The second page is never added to the first page's counts.
						switch (
							classifyHistoryProbe(firstTotal, total, tail.items.length)
						) {
							case "complete":
								return summarize({ ...page, next: undefined });
							case "grew":
								return { ...summary, firstPageTotal: firstTotal, total };
							case "conflict":
								return { ...summary, conflicted: true as const };
						}
					},
					(result) => result,
				).catch(() => summary);
			},
			async remove(encodingId, kind, webhookId, allowAdditionalCall) {
				const adapter = isWebhookRegistrationKind(kind)
					? {
							deletePath: encodingNotificationPath(encodingId, kind),
							remove: (id: string) =>
								perEncodingApi(api, kind).deleteByEncodingIdAndWebhookId(
									encodingId,
									id,
								),
						}
					: resourceNotification(api, kind, encodingId);
				if ("removeVerified" in adapter && adapter.removeVerified) {
					// The registrar reserved the first GET. Recheck the lease and
					// charge the DELETE and any subsequent confirmation separately.
					let first = true;
					return adapter.removeVerified(webhookId, (method, path, send) => {
						if (!first && allowAdditionalCall && !allowAdditionalCall())
							throw new Error("Manifest notification call deferred");
						first = false;
						return audited(method, path, undefined, send, () => ({
							id: webhookId,
						}));
					});
				}
				try {
					await audited(
						"DELETE",
						`${adapter.deletePath}/${webhookId}`,
						undefined,
						() => adapter.remove(webhookId),
						() => ({ id: webhookId }),
					);
				} catch (err) {
					if (isNotFound(err)) return;
					throw err;
				}
			},
			async removeHeartbeat(webhookId) {
				try {
					await audited(
						"DELETE",
						`/notifications/webhooks/encoding/encodings/live-encoding-heartbeat/${webhookId}`,
						undefined,
						() => heartbeatApi(api).deleteByWebhookId(webhookId),
						() => ({ id: webhookId }),
					);
				} catch (err) {
					if (isNotFound(err)) {
						return;
					}
					throw err;
				}
			},
		};
	};
}

/** Let the next sweep reconcile lost creates and recheck ownership on individual notifications. */
export function registrarFetch(fetchImpl: typeof fetch = fetch) {
	const retrying = createRetryingFetch({
		fetchImpl: (url, init) => fetchImpl(url, init as RequestInit),
		withholdProviderDetails: true,
	});
	return (url: string, init?: unknown): Promise<Response> => {
		const request = init as RequestInit | undefined;
		const path = new URL(url).pathname;
		const history = /\/notifications\/[^/]+\/states\/[^/]+\/?$/.test(path);
		const guarded = {
			...request,
			redirect: "error" as const,
			signal: request?.signal ?? AbortSignal.timeout(history ? 2_500 : 10_000),
		};
		// Each call against an individual notification consumes a separate
		// slot. Retrying a lost DELETE here would skip the next ownership GET.
		const method = request?.method?.toUpperCase() ?? "GET";
		const individual =
			(method === "GET" || method === "DELETE") &&
			/\/notifications\/[^/]+\/?$/.test(path);
		if (history) {
			// The pinned SDK maps missing or null items to []. Do not let an
			// invalid successful response certify that a page was empty.
			return fetchImpl(url, guarded).then(async (response) => {
				if (response.ok) {
					const wire = (await response
						.clone()
						.json()
						.catch(() => null)) as {
						data?: { result?: { items?: unknown } };
					} | null;
					if (!Array.isArray(wire?.data?.result?.items)) {
						throw new Error("Invalid notification history page");
					}
				}
				return response;
			});
		}
		return method === "POST" || individual
			? fetchImpl(url, guarded)
			: retrying(url, guarded);
	};
}
