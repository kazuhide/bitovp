import { shouldRefreshWebhooks } from "@bitovp/core";
import { Client } from "pg";
import type { AppPrismaClient } from "./client";

export type ActivityArea = "live" | "vod" | "qc" | "library" | "webhooks";
export type LiveActivityKind =
	| "channel"
	| "heartbeat"
	| "schedule"
	| "alerts"
	| "observation";
export type ActivityHint = {
	area: ActivityArea;
	kind?: LiveActivityKind;
	channelId?: string;
	runId?: string;
};

const uuidPattern =
	/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

function isUuid(value: unknown): value is string {
	return typeof value === "string" && uuidPattern.test(value);
}

function decodeObject(payload: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(payload);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function parseActivityNotification(
	payload: string,
): (ActivityHint & { organizationId: string }) | null {
	const message = decodeObject(payload);
	if (!message) return null;
	const { organizationId, area, kind, channelId, runId } = message;
	if (
		!isUuid(organizationId) ||
		(area !== "live" &&
			area !== "vod" &&
			area !== "qc" &&
			area !== "library" &&
			area !== "webhooks")
	)
		return null;
	if (area !== "live") return { organizationId, area };
	if (
		(kind !== undefined &&
			kind !== "channel" &&
			kind !== "heartbeat" &&
			kind !== "schedule" &&
			kind !== "alerts" &&
			kind !== "observation") ||
		(channelId !== undefined && !isUuid(channelId)) ||
		(runId !== undefined && !isUuid(runId))
	)
		return null;
	return {
		organizationId,
		area,
		...(kind === undefined ? {} : { kind }),
		...(channelId === undefined ? {} : { channelId }),
		...(runId === undefined ? {} : { runId }),
	};
}

/** Send only after the inbox write commits. The current tenant supplies the
 * audience, never the provider payload. Lost hints are covered by snapshots. */
export async function notifyWebhookActivity(
	prisma: AppPrismaClient,
	signatureValid: boolean,
	eventType: string | null,
	affectedRows: number,
): Promise<void> {
	if (!shouldRefreshWebhooks(signatureValid, eventType, affectedRows)) return;
	try {
		await prisma.$queryRaw`
			SELECT pg_notify('bitovp_activity', jsonb_build_object(
				'organizationId', current_setting('bitovp.organization_id', true),
				'area', 'webhooks'
			)::text)::text
			WHERE nullif(current_setting('bitovp.organization_id', true), '') IS NOT NULL
		`;
	} catch {
		// Never retry a committed receipt or delivery because its UI hint failed.
		console.warn("[webhooks] activity hint unavailable");
	}
}

export function parseInboundWebhookNotification(payload: string) {
	const event = decodeObject(payload);
	if (!event || !isUuid(event.organizationId) || !isUuid(event.eventId))
		return null;
	return { organizationId: event.organizationId, eventId: event.eventId };
}

const LISTEN_COMMAND = {
	bitovp_activity: "LISTEN bitovp_activity",
	bitovp_inbound_webhook: "LISTEN bitovp_inbound_webhook",
	bitovp_watch_folder: "LISTEN bitovp_watch_folder",
} as const;

/** LISTEN uses one dedicated session. Reconnect re-arms LISTEN before asking
 * consumers to reload authoritative state. Notifications themselves are hints. */
export function listenForDatabaseNotifications(deps: {
	databaseUrl: string;
	channel: keyof typeof LISTEN_COMMAND;
	ready(): void;
	message(payload: string): void;
	unavailable(): void;
}): () => Promise<void> {
	let current: Client | undefined;
	let reconnect: ReturnType<typeof setTimeout> | undefined;
	let retryMs = 1_000;

	function connect() {
		const client = new Client({
			connectionString: deps.databaseUrl,
			application_name: deps.channel,
			connectionTimeoutMillis: 5_000,
			query_timeout: 5_000,
			keepAlive: true,
		});
		current = client;
		let listening = false;
		const lost = () => {
			if (current !== client) return;
			current = undefined;
			void client.end().catch(() => {});
			reconnect = setTimeout(connect, retryMs);
			reconnect.unref();
			retryMs = Math.min(retryMs * 2, 30_000);
			if (listening) deps.unavailable();
		};
		client.on("error", lost);
		client.once("end", lost);
		client.on("notification", (notification) => {
			if (
				current === client &&
				notification.channel === deps.channel &&
				notification.payload !== undefined
			)
				deps.message(notification.payload);
		});
		void (async () => {
			await client.connect();
			if (current !== client) return;
			await client.query(LISTEN_COMMAND[deps.channel]);
			if (current !== client) return;
			listening = true;
			retryMs = 1_000;
			deps.ready();
		})().catch(lost);
	}
	connect();

	return async () => {
		clearTimeout(reconnect);
		const client = current;
		current = undefined;
		await client?.end();
	};
}
