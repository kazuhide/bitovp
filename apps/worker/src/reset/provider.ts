import {
	isManagedWebhookKind,
	isWebhookRegistrationKind,
	type SecretCipher,
} from "@bitovp/core";
import {
	type ResetCleanupAccount,
	revealResetCleanupAccount,
} from "@bitovp/db";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import {
	findResourceNotifications,
	registrationIntent,
	resourceNotification,
} from "../webhooks/resource-notifications";
import {
	RESET_ENCODING_ABSENT,
	type ResetCleanupProvider,
	type ResetMutationWindow,
} from "./cleanup";

type Hooks = {
	listByEncodingId(
		id: string,
		query: { offset: number; limit: number },
	): Promise<{ items?: { id?: string; url?: string }[] }>;
	list(query: {
		offset: number;
		limit: number;
	}): Promise<{ items?: { id?: string; url?: string }[] }>;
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
				if (hook.providerWebhookId) ownedIds.add(hook.providerWebhookId);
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
						);
						// Absence does not prove a lost POST failed. A duplicate
						// match is not evidence of which provider ID was ours.
						if (found.length !== 1 || !found[0]) return false;
						ownedIds.add(found[0]);
					}
					const notification = resourceNotification(
						api,
						hook.kind,
						hook.encodingId,
					);
					for (const id of ownedIds) {
						try {
							await notification.remove(id);
						} catch (error) {
							if (!is404(error)) throw error;
						}
					}
					return true;
				}
				const groups = api.notifications.webhooks.encoding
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
				if (hook.scope === "j" && ownedIds.size) {
					for (const id of ownedIds) await remove(id);
					return true;
				}
				const matches = new Set<string>();
				let listed = 0;
				for (let offset = 0; offset < 10_000; offset += 100) {
					const page = await (async () => {
						try {
							return accountLevel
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
								return { items: [] };
							throw error;
						}
					})();
					listed += page.items?.length ?? 0;
					for (const item of page.items ?? []) {
						if (
							item.id &&
							item.url === hook.url &&
							typeof hook.url === "string" &&
							hook.url.length > 0
						) {
							matches.add(item.id);
						}
					}
					if ((page.items?.length ?? 0) < 100) {
						// Complete pagination before DELETE, which otherwise shifts offsets.
						if (hook.scope === "j" && matches.size > 1) return false;
						for (const id of matches) ownedIds.add(id);
						for (const id of ownedIds) await remove(id);
						if (ownedIds.size > 0) return true;
						if (
							listed !== 0 ||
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
					}
				}
				return false;
			},
		};
	};
}
