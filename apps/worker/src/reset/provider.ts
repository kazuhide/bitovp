import {
	HEARTBEAT_WEBHOOK_KIND,
	isManagedWebhookKind,
	isWebhookRegistrationKind,
	parseHeartbeatRegistrationConfig,
	type SecretCipher,
} from "@bitovp/core";
import {
	type ResetCleanupAccount,
	revealResetCleanupAccount,
} from "@bitovp/db";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import {
	type EncodingHeartbeatHook,
	ownedEncodingHeartbeatIds,
} from "../webhooks/per-encoding-heartbeat";
import {
	findResourceNotifications,
	legacyRotation,
	recoveryConfiguration,
	registrationIntent,
	resourceNotification,
	scanWebhookPages,
} from "../webhooks/resource-notifications";
import {
	RESET_ENCODING_ABSENT,
	type ResetCleanupProvider,
	type ResetMutationWindow,
} from "./cleanup";

type HookPage = {
	items?: Partial<EncodingHeartbeatHook>[];
	offset?: number;
	totalCount?: number;
};
type Hooks = {
	listByEncodingId(
		id: string,
		query: { offset: number; limit: number },
	): Promise<HookPage>;
	list(query: { offset: number; limit: number }): Promise<HookPage>;
	deleteByEncodingIdAndWebhookId(id: string, hookId: string): Promise<unknown>;
	deleteByWebhookId(id: string): Promise<unknown>;
};
const is404 = (error: unknown) => {
	const candidate = error as {
		httpStatusCode?: number;
		errorCode?: number;
	} | null;
	return candidate?.httpStatusCode === 404 && candidate.errorCode === 1001;
};

export function resetCleanupProvider(
	cipher: SecretCipher,
	makeApi = (options: ConstructorParameters<typeof BitmovinApi>[0]) =>
		new BitmovinApi(options),
) {
	return async (
		account: ResetCleanupAccount,
	): Promise<ResetCleanupProvider> => {
		const auth = await revealResetCleanupAccount(cipher, account);
		const options = {
			apiKey: auth.apiKey,
			...(auth.tenantOrgId ? { tenantOrgId: auth.tenantOrgId } : {}),
		};
		const api = makeApi(options);
		const mutationApi = (window?: ResetMutationWindow) =>
			window
				? makeApi({
						...options,
						fetch: (url, init) => {
							window.signal.throwIfAborted();
							if (performance.now() >= window.deadline)
								throw new Error("Reset cleanup ownership window expired");
							return fetch(url, {
								...init,
								signal: window.signal,
								redirect: "error",
							});
						},
					})
				: api;
		const encodingAbsent = async (id: string) => {
			try {
				await api.encoding.encodings.get(id);
				return false;
			} catch (error) {
				if (!is404(error)) throw error;
				// A wrong tenant/denied account can mimic a missing resource.
				const page = await api.encoding.encodings.list({ limit: 1 });
				return (
					Array.isArray(page.items) &&
					page.items.every(
						(item) => typeof item.id === "string" && item.id !== id,
					)
				);
			}
		};
		return {
			async status(id) {
				try {
					return String(
						(await api.encoding.encodings.status(id)).status ?? "UNKNOWN",
					);
				} catch (error) {
					if (is404(error) && (await encodingAbsent(id)))
						return RESET_ENCODING_ABSENT;
					throw error;
				}
			},
			async stop(id, dispatch) {
				try {
					const encoding = await api.encoding.encodings.get(id);
					if (encoding.type !== "LIVE" && encoding.type !== "VOD")
						throw new Error("Reset cleanup encoding type unavailable");
					const send = (window?: ResetMutationWindow) =>
						encoding.type === "LIVE"
							? mutationApi(window).encoding.encodings.live.stop(id)
							: mutationApi(window).encoding.encodings.stop(id);
					if (dispatch) {
						if (!(await dispatch(send))) return false;
					} else await send();
				} catch (error) {
					if (!is404(error)) throw error;
				}
			},
			async releaseTemporaryKeys(encodingId, dispatch) {
				const ids: string[] = [];
				for (let offset = 0; ; offset += 100) {
					const page = await api.encoding.live.streamKeys.list({
						type: "TEMPORARY",
						offset,
						limit: 100,
					});
					for (const key of page.items ?? [])
						if (key.id && key.assignedEncodingId === encodingId)
							ids.push(key.id);
					if ((page.items?.length ?? 0) < 100) break;
				}
				for (const id of ids)
					try {
						const send = (window?: ResetMutationWindow) =>
							mutationApi(window).encoding.live.streamKeys.delete(id);
						if (dispatch) {
							if (!(await dispatch(send))) return false;
						} else await send();
					} catch (error) {
						if (!is404(error)) throw error;
					}
			},
			async removeWebhook(hook) {
				if (hook.accountId !== account.id) return false;
				const intent = registrationIntent(hook.configuration);
				const ownedIds = new Set<string>(hook.providerWebhookIds ?? []);
				if (hook.providerWebhookId && !legacyRotation(hook))
					ownedIds.add(hook.providerWebhookId);
				if (hook.scope === "j") {
					if (
						!ownedIds.size &&
						!hook.claimedUntil &&
						(intent.createAttempted === false ||
							(!hook.url &&
								hook.status === "SKIPPED" &&
								intent.createAttempted === undefined))
					)
						return true;
					if (
						intent.resourceScopeVersion &&
						intent.resourceScopeVersion !== account.resourceScopeVersion
					)
						return false;
				}
				// Per-encoding Heartbeat persists its URL and attempt together before
				// POST. A reset can outlive the parent and any account rotation.
				if (
					hook.scope === "hb" &&
					hook.kind === HEARTBEAT_WEBHOOK_KIND &&
					!hook.encodingId.startsWith("account:") &&
					(hook.status === "SKIPPED" || hook.status === "FAILED") &&
					!ownedIds.size &&
					!hook.claimedUntil &&
					hook.url === null &&
					parseHeartbeatRegistrationConfig(hook.configuration)
						?.createAttempted === false
				)
					return true;
				// Proven unsent intents need no provider call. Everything else must
				// match the account recorded by the original job or run.
				const stamp = hook.resourceAccount;
				if (
					stamp &&
					(stamp === "conflict" ||
						stamp.id !== account.id ||
						stamp.version !== account.resourceScopeVersion)
				)
					return false;
				if (
					isManagedWebhookKind(hook.kind) &&
					!isWebhookRegistrationKind(hook.kind)
				) {
					if (hook.scope !== "j") return false;
					if (!ownedIds.size) {
						if (!hook.url) return false;
						const found = await findResourceNotifications(
							(read) => makeApi({ ...options, fetch: read }),
							hook.encodingId,
							hook.kind,
							hook.url,
							undefined,
							hook.configuration,
						);
						if (!Array.isArray(found)) return found;
						// Absence does not prove a lost POST failed. A duplicate
						// match is not evidence of which provider ID was ours.
						if (found.length !== 1 || !found[0]) return false;
						return { discoveredWebhookId: found[0] };
					}
					const notification = resourceNotification(
						api,
						hook.kind,
						hook.encodingId,
					);
					for (const id of ownedIds) {
						if (notification.removeVerified) {
							await notification.removeVerified(id);
							continue;
						}
						try {
							await notification.remove(id);
						} catch (error) {
							if (!is404(error)) throw error;
						}
					}
					return true;
				}
				// A heartbeat replacement can survive a successful deletion of
				// the old ID. Check the saved receiver before acknowledging either.
				if (hook.scope === "hb" && hook.kind !== HEARTBEAT_WEBHOOK_KIND)
					return false;
				const reconcileHeartbeat = hook.scope === "hb" && !!hook.url;
				const registrationApi =
					ownedIds.size && !reconcileHeartbeat
						? api
						: makeApi({
								...options,
								fetch: (url, init) =>
									fetch(url, {
										...init,
										signal: AbortSignal.timeout(10_000),
										redirect: "error",
									}),
							});
				const groups = registrationApi.notifications.webhooks.encoding
					.encodings as unknown as Record<string, Hooks>;
				const hooks = groups[hook.kind];
				if (!hooks) return false;
				const accountLevel =
					hook.scope === "hb" && hook.encodingId.startsWith("account:");
				const remove = async (id: string) => {
					try {
						if (accountLevel) await hooks.deleteByWebhookId(id);
						else
							await hooks.deleteByEncodingIdAndWebhookId(hook.encodingId, id);
					} catch (error) {
						if (!is404(error)) throw error;
					}
				};
				if (ownedIds.size && !reconcileHeartbeat) {
					for (const id of ownedIds) await remove(id);
					return true;
				}
				// scanWebhookPages checks all pages for uniqueness and re-reads
				// a candidate from a previous sweep. Keep its current list metadata
				// only until the dedicated customData request proves ownership.
				const heartbeatEvidence: { candidate?: EncodingHeartbeatHook } = {};
				let empty = false;
				const load = async (offset: number) => {
					let page: HookPage;
					try {
						page = accountLevel
							? await hooks.list({ offset, limit: 100 })
							: await hooks.listByEncodingId(hook.encodingId, {
									offset,
									limit: 100,
								});
					} catch (error) {
						if (
							!accountLevel &&
							is404(error) &&
							(await encodingAbsent(hook.encodingId))
						)
							page = { items: [], offset: 0, totalCount: 0 };
						else throw error;
					}
					if (reconcileHeartbeat && !accountLevel) {
						const matching = page.items?.find((item) => item?.url === hook.url);
						if (matching?.id)
							heartbeatEvidence.candidate = { ...matching, id: matching.id };
					}
					empty =
						offset === 0 &&
						page.totalCount === 0 &&
						page.items?.length === 0 &&
						page.offset === 0;
					return page;
				};
				const found = await scanWebhookPages(
					reconcileHeartbeat ? "heartbeat" : "resource",
					load,
					hook.encodingId,
					hook.kind,
					hook.url,
					() => true,
					hook.configuration,
				).catch(() => null);
				if (!found) return false;
				if (!Array.isArray(found)) return found;
				if (found.length > 1) return false;
				if (found.length === 1 && found[0] && !ownedIds.has(found[0])) {
					if (reconcileHeartbeat && !accountLevel) {
						const config = parseHeartbeatRegistrationConfig(
							recoveryConfiguration(hook.configuration, null),
						);
						const candidate = heartbeatEvidence.candidate;
						if (config?.mode !== "PER_ENCODING" || candidate?.id !== found[0])
							return false;
						const heartbeat =
							registrationApi.notifications.webhooks.encoding.encodings
								.liveEncodingHeartbeat;
						const ids = await ownedEncodingHeartbeatIds(
							[candidate],
							hook.url,
							config,
							async (id) =>
								(
									await heartbeat.customdata.getCustomDataByEncodingIdAndWebhookId(
										hook.encodingId,
										id,
									)
								).customData,
						).catch(() => []);
						if (ids[0] !== found[0]) return false;
					}
					return { discoveredWebhookId: found[0] };
				}
				if (reconcileHeartbeat && ownedIds.size) {
					for (const id of ownedIds) await remove(id);
					return true;
				}
				if (
					!empty ||
					hook.claimedUntil ||
					accountLevel ||
					(hook.scope === "j" && intent.createAttempted === true)
				)
					return false;
				if (await encodingAbsent(hook.encodingId)) return true;
				const status = String(
					(await api.encoding.encodings.status(hook.encodingId)).status ??
						"UNKNOWN",
				);
				return ["FINISHED", "ERROR", "CANCELED"].includes(status);
			},
		};
	};
}
