import { createHash } from "node:crypto";
import {
	Condition,
	ConditionOperator,
	type Notification,
	SignatureType,
	WebhookHttpMethod,
} from "@bitmovin/api-sdk";
import {
	isWebhookRegistrationKind,
	type ManagedWebhookKind,
	type WebhookRegistrationKind,
	webhookKindForEvent,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import type { BitmovinApi } from "../bitmovin/sdk-ctor";

type ExtendedKind = Exclude<ManagedWebhookKind, WebhookRegistrationKind>;

type NotificationRequest = <T>(
	method: "GET" | "DELETE",
	path: string,
	send: () => Promise<T>,
) => Promise<T>;

// The per-kind manifest DELETE can return 404 while the registration is
// still active. The generic endpoint covers every subscription in the account,
// so check the saved ID against the manifest and event before deleting it.
async function removeManifestNotification(
	api: BitmovinApi,
	manifestId: string,
	eventType: "MANIFEST_FINISHED" | "MANIFEST_ERROR",
	hookId: string,
	request: NotificationRequest = (_method, _path, send) => send(),
) {
	const path = `/notifications/${hookId}`;
	const present = async () => {
		let entry: Notification;
		try {
			entry = await request("GET", path, () => api.notifications.get(hookId));
		} catch (error) {
			const failure = error as {
				httpStatusCode?: number;
				errorCode?: number;
			} | null;
			if (failure?.httpStatusCode === 404 && failure.errorCode === 1001)
				return false;
			throw new Error("Manifest notification lookup failed");
		}
		if (
			entry?.id !== hookId ||
			entry.type !== "WEBHOOK" ||
			entry.resourceId !== manifestId ||
			entry.eventType !== eventType
		)
			throw new Error("Manifest notification ownership mismatch");
		return true;
	};
	if (!(await present())) return;
	try {
		await request("DELETE", path, () => api.notifications.delete(hookId));
	} catch (error) {
		if (
			(error as { httpStatusCode?: number } | null)?.httpStatusCode === 404 &&
			!(await present())
		)
			return;
		throw new Error("Manifest notification deletion unconfirmed");
	}
}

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
				return group.encodings[kind].createByEncodingId(id, body);
			case "liveInputStreamChanged":
				// Match the transition itself in both directions, independently
				// of periodic heartbeat samples and their connection history.
				return group.encodings[kind].createByEncodingId(id, {
					...body,
					conditions: new Condition({
						attribute: "connection_status_just_changed",
						operator: ConditionOperator.EQUAL,
						value: "true",
					}),
				});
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
				removeVerified: (hookId: string, request?: NotificationRequest) =>
					removeManifestNotification(
						api,
						id,
						kind === "manifestFinished"
							? "MANIFEST_FINISHED"
							: "MANIFEST_ERROR",
						hookId,
						request,
					),
			};
		}
	}
}

/** Older rotations wrote the replacement URL before POST but retained the
 * previous, already deleted ID on failure. A crash before finalization also
 * left the old status and a lease. An unclaimed DELETED row is a tombstone.
 * New intents pin their account version before POST. */
export function legacyRotation(row: {
	status: string;
	claimedUntil: Date | string | null;
	deletedAt?: Date | string | null;
	scope: string;
	kind: string;
	url: string | null;
	providerWebhookId: string | null;
	providerWebhookIds?: string[];
	configuration: unknown;
}): boolean {
	const intent = registrationIntent(row.configuration);
	return (
		row.scope === "j" &&
		isWebhookRegistrationKind(row.kind) &&
		// The old rotation retained deletedAt. A FAILED row with a known
		// null deletion time can carry a confirmed ID saved before DELETE.
		// Older reset payloads omitted the field and still need reconciliation.
		((row.status === "FAILED" &&
			row.deletedAt !== null &&
			!!row.providerWebhookId) ||
			((row.status === "DELETED" || row.status === "SKIPPED") &&
				row.claimedUntil != null)) &&
		!!row.url &&
		(!row.providerWebhookId ||
			!row.providerWebhookIds?.includes(row.providerWebhookId)) &&
		intent.createAttempted === true &&
		intent.resourceScopeVersion === undefined
	);
}

type NotificationFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Never checkpoint another subscription's URL or ID. A match is only a
// candidate page until the entire list and that page have been verified.
type NotificationCursor = {
	binding: string;
	total: number;
	offset: number;
	boundary: string;
	candidate: number | null;
	candidateHash: string | null;
	// Old cursors without a page chain are decoded as a fresh search.
	listHash?: string;
	expectedHash?: string;
};
export type RecoveryProgress = { resume: NotificationCursor | null };
export type NotificationLookup = string[] | RecoveryProgress;

export function recoveryConfiguration(
	configuration: unknown,
	cursor: NotificationCursor | null,
	resourceScopeVersion?: string,
): Prisma.JsonObject {
	const next: Prisma.JsonObject = {
		...(configuration &&
		typeof configuration === "object" &&
		!Array.isArray(configuration)
			? (configuration as Prisma.JsonObject)
			: {}),
	};
	// Recovery adopts an ID. A previous registration's snapshot cannot follow it.
	delete next.providerHistory;
	delete next.notificationCursor;
	if (cursor) next.notificationCursor = cursor;
	if (resourceScopeVersion) next.resourceScopeVersion = resourceScopeVersion;
	return next;
}
const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

function resumeCursor(configuration: unknown, binding: string) {
	const state = (
		configuration as { notificationCursor?: NotificationCursor } | null
	)?.notificationCursor;
	if (
		!state ||
		state.binding !== binding ||
		!Number.isSafeInteger(state.total) ||
		!Number.isSafeInteger(state.offset) ||
		state.offset < 0 ||
		(state.offset === 0 && !state.expectedHash) ||
		typeof state.listHash !== "string" ||
		(state.expectedHash !== undefined &&
			typeof state.expectedHash !== "string") ||
		state.offset > state.total ||
		(state.offset !== state.total && state.offset % 100 !== 0) ||
		typeof state.boundary !== "string" ||
		!(
			(state.candidate === null && state.candidateHash === null) ||
			(state.candidate !== null &&
				Number.isSafeInteger(state.candidate) &&
				state.candidate >= 0 &&
				state.candidate % 100 === 0 &&
				state.candidate < state.offset &&
				typeof state.candidateHash === "string")
		)
	)
		return;
	return state;
}

/**
 * Recovery after an ambiguous POST. The SDK projects URLs out of the
 * account list and exposes only offset and limit, so validate the GET's
 * wire envelope. Bound each sweep, not the number of pages in the account.
 * The shared scanner verifies all pages before adopting a resumed match.
 */
export async function findResourceNotifications(
	client: (read: NotificationFetch) => BitmovinApi,
	resourceId: string,
	kind: ExtendedKind,
	receiver: string,
	spendPage: () => boolean = () => true,
	configuration?: unknown,
): Promise<NotificationLookup> {
	const capture: { items?: unknown[] } = {};
	const api = client(async (url, init) => {
		const response = await fetch(url, {
			...init,
			signal: AbortSignal.timeout(10_000),
			redirect: "error",
		});
		if (response.ok) {
			const json = (await response.clone().json()) as {
				data?: { result?: { items?: unknown[] } };
			};
			capture.items = json.data?.result?.items;
		}
		return response;
	});
	const wireItems = () => capture.items;
	return scanWebhookPages(
		"account",
		async (offset) => {
			delete capture.items;
			const page = await api.notifications.list({ offset, limit: 100 });
			const items = wireItems();
			if (!items || items.length !== page.items?.length)
				throw new Error("Notification list unavailable");
			return { items, offset: page.offset, totalCount: page.totalCount };
		},
		resourceId,
		kind,
		receiver,
		spendPage,
		configuration,
	);
}

/** Per-encoding endpoints already constrain kind and resource. The generic
 * account endpoint must prove both from the raw notification fields.
 * Both endpoints must prove completeness, uniqueness and exact receiver.
 * Heartbeat reset also distinguishes a proven zero from an inconclusive
 * lookup: only the former returns an empty array.
 *
 * The API has no snapshot token. For multi-sweep lookups we require two
 * independent identical ordered observations of the whole list. This
 * detects changes on interior pages, but cannot make provider reads atomic. */
export async function scanWebhookPages(
	source: "account" | "resource" | "heartbeat",
	load: (
		offset: number,
	) => Promise<{ items?: unknown[]; offset?: number; totalCount?: number }>,
	resourceId: string,
	kind: string,
	receiver: string | null,
	spendPage: () => boolean,
	configuration?: unknown,
): Promise<NotificationLookup> {
	const binding = digest([source, resourceId, kind, receiver]);
	const initial = resumeCursor(configuration, binding);
	let state = initial;
	const deadline = performance.now() + 40_000;
	let pages = 0;
	const readPage = async (offset: number) => {
		if (
			pages &&
			(pages >= 100 || performance.now() >= deadline || !spendPage())
		)
			return null;
		pages++;
		const page = await load(offset);
		const rows = page.items;
		const total = page.totalCount;
		if (state && state.total !== total) return "changed" as const;
		if (
			!Array.isArray(rows) ||
			page.offset !== offset ||
			typeof total !== "number" ||
			!Number.isSafeInteger(total) ||
			total < offset ||
			rows.length !== Math.min(100, total - offset)
		)
			throw new Error("Notification list incomplete");
		const matches: string[] = [];
		const ids = new Set<string>();
		const identity = rows.map((row) => {
			const entry = row as Record<string, unknown> | null;
			if (
				typeof entry?.id !== "string" ||
				!entry.id.trim() ||
				ids.has(entry.id)
			)
				throw new Error("Notification identity unavailable");
			ids.add(entry.id);
			if (
				source !== "account" ||
				(entry.type === "WEBHOOK" &&
					entry.resourceId === resourceId &&
					typeof entry.eventType === "string" &&
					webhookKindForEvent(entry.eventType) === kind)
			) {
				if (typeof entry.url !== "string" || !entry.url.trim())
					throw new Error("Notification ownership unknown");
				if (entry.url === receiver) {
					matches.push(entry.id);
				}
			}
			return [
				entry.id,
				entry.type,
				entry.resourceId,
				entry.eventType,
				entry.url,
			];
		});
		return {
			total,
			boundary: digest(identity),
			match: matches[0],
			ambiguous: matches.length > 1,
			ids,
			length: rows.length,
		};
	};

	let last: Awaited<ReturnType<typeof readPage>> = null;
	const seen = new Set<string>();
	const inconclusive = (): NotificationLookup =>
		initial || source === "heartbeat" ? { resume: null } : [];
	if (state && state.offset > 0) {
		last = await readPage(Math.floor((state.offset - 1) / 100) * 100);
		if (!last || last === "changed" || last.boundary !== state.boundary)
			return { resume: null };
		for (const id of last.ids) seen.add(id);
	}
	for (;;) {
		while (!state || state.offset < state.total) {
			const offset = state?.offset ?? 0;
			try {
				last = await readPage(offset);
			} catch (error) {
				// A transient read failure must not discard progress through an
				// otherwise stable large account. Retry this same page next sweep.
				if (state && state !== initial) return { resume: state };
				throw error;
			}
			if (!last) return { resume: state ?? null };
			if (last === "changed") return inconclusive();
			for (const id of last.ids) {
				if (seen.has(id)) return { resume: null };
				seen.add(id);
			}
			if (last.ambiguous || (last.match && state?.candidate != null))
				return inconclusive();
			state = {
				binding,
				total: last.total,
				offset: offset + last.length,
				boundary: last.boundary,
				listHash: digest([state?.listHash ?? binding, offset, last.boundary]),
				...(state?.expectedHash ? { expectedHash: state.expectedHash } : {}),
				candidate: last.match ? offset : (state?.candidate ?? null),
				candidateHash: last.match
					? last.boundary
					: (state?.candidateHash ?? null),
			};
		}
		if (state.candidate === null && source !== "heartbeat")
			return inconclusive();
		if (!initial) break;
		if (state.expectedHash) {
			if (state.listHash !== state.expectedHash) return { resume: null };
			break;
		}
		// A recheck is itself resumable. Only this transition rewinds offset;
		// a checkpoint during the second pass carries its own rolling hash.
		seen.clear();
		state = {
			binding,
			total: state.total,
			offset: 0,
			boundary: binding,
			candidate: null,
			candidateHash: null,
			listHash: binding,
			expectedHash: state.listHash,
		};
	}
	if (state.candidate === null) return [];
	if (state.candidate !== Math.floor((state.offset - 1) / 100) * 100) {
		last = await readPage(state.candidate);
		if (!last) return { resume: state };
	}
	if (
		last === "changed" ||
		!last?.match ||
		last.ambiguous ||
		last.total !== state.total ||
		last.boundary !== state.candidateHash
	)
		return { resume: null };
	return [last.match];
}
