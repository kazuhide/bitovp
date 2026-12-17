import { SignatureType, WebhookHttpMethod } from "@bitmovin/api-sdk";
import {
	type ManagedWebhookKind,
	type WebhookRegistrationKind,
	webhookKindForEvent,
} from "@bitovp/core";
import type { BitmovinApi } from "../bitmovin/sdk-ctor";

type ExtendedKind = Exclude<ManagedWebhookKind, WebhookRegistrationKind>;

/** One explicit no-send/refusal is retryable. An attempted CREATE with
 * no ID is unresolved until a unique remote registration is observed. */
export function registrationIntent(configuration: unknown) {
	const record =
		configuration &&
		typeof configuration === "object" &&
		!Array.isArray(configuration)
			? (configuration as Record<string, unknown>)
			: {};
	return {
		createAttempted:
			typeof record.createAttempted === "boolean"
				? record.createAttempted
				: undefined,
		resourceScopeVersion:
			typeof record.resourceScopeVersion === "string"
				? record.resourceScopeVersion
				: undefined,
	};
}

/**
 * These four subscriptions have per-resource CREATE but no
 * deleteByEncodingIdAndWebhookId. The generic DELETE takes a notification
 * ID, never an encoding or manifest ID.
 */
export function resourceNotification(
	api: BitmovinApi,
	kind: ExtendedKind,
	id: string,
) {
	const group = api.notifications.webhooks.encoding;
	const base = "/notifications/webhooks/encoding";
	const create = (payload: {
		url: string;
		signature: { type: "HMAC"; key: string };
	}) => {
		const body = {
			...payload,
			signature: { ...payload.signature, type: SignatureType.HMAC },
			method: WebhookHttpMethod.POST,
			insecureSsl: false,
		};
		switch (kind) {
			case "encodingStatusChanged":
			case "liveInputStreamChanged":
				return group.encodings[kind].createByEncodingId(id, body);
			case "manifestFinished":
				return group.manifest.finished.createByManifestId(id, body);
			case "manifestError":
				return group.manifest.error.createByManifestId(id, body);
		}
	};
	switch (kind) {
		case "encodingStatusChanged":
			return {
				create,
				path: `${base}/encodings/${id}/encoding-status-changed`,
				deletePath: `${base}/encodings/encoding-status-changed`,
				remove: (hookId: string) =>
					group.encodings.encodingStatusChanged.deleteByWebhookId(hookId),
			};
		case "liveInputStreamChanged":
			return {
				create,
				path: `${base}/encodings/${id}/live-input-stream-changed`,
				deletePath: "/notifications",
				remove: (hookId: string) => api.notifications.delete(hookId),
			};
		case "manifestFinished":
		case "manifestError": {
			const label = kind === "manifestFinished" ? "finished" : "error";
			return {
				create,
				path: `${base}/manifest/${id}/${label}`,
				deletePath: `${base}/manifest/${label}`,
				remove: (hookId: string) => group.manifest[label].delete(hookId),
			};
		}
	}
}

type NotificationFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Recovery after an ambiguous POST. In 1.292.0 notifications.list drops
 * the URL, which is required to distinguish two registrations on the same
 * resource. Inspect only this GET's wire envelope before SDK projection.
 * No URLs or request data are returned, logged or stored here.
 */
export async function findResourceNotifications(
	client: (read: NotificationFetch) => BitmovinApi,
	resourceId: string,
	kind: ExtendedKind,
	receiver: string,
	spendPage: () => boolean = () => true,
): Promise<string[]> {
	const matches = new Set<string>();
	const signal = AbortSignal.timeout(40_000);
	let observed = false;
	const api = client(async (url, init) => {
		const response = await fetch(url, { ...init, signal, redirect: "error" });
		if (response.ok) {
			const json = (await response.clone().json()) as {
				data?: { result?: { items?: unknown[] } };
			};
			const rows = json.data?.result?.items;
			if (!Array.isArray(rows))
				throw new Error("Notification list unavailable");
			for (const row of rows) {
				if (!row || typeof row !== "object")
					throw new Error("Notification entry unavailable");
				const entry = row as Record<string, unknown>;
				if (
					entry.type !== "WEBHOOK" ||
					entry.resourceId !== resourceId ||
					typeof entry.eventType !== "string" ||
					webhookKindForEvent(entry.eventType) !== kind
				)
					continue;
				if (
					typeof entry.url !== "string" ||
					!entry.url ||
					typeof entry.id !== "string" ||
					!entry.id
				)
					throw new Error("Notification ownership unknown");
				if (entry.url === receiver) matches.add(entry.id);
			}
			observed = true;
		}
		return response;
	});
	for (let offset = 0; offset < 10_000; offset += 100) {
		if (offset > 0 && !spendPage())
			throw new Error("Notification recovery budget exhausted");
		observed = false;
		const page = await api.notifications.list({ offset, limit: 100 });
		if (
			!observed ||
			!page.items ||
			(page.offset !== undefined && page.offset !== offset)
		)
			throw new Error("Notification list incomplete");
		if (page.totalCount === offset + page.items.length) return [...matches];
		if (page.items.length < 100) {
			if (
				page.totalCount !== undefined &&
				offset + page.items.length < page.totalCount
			)
				throw new Error("Notification list incomplete");
			return [...matches];
		}
	}
	throw new Error("Notification list exceeds recovery limit");
}
