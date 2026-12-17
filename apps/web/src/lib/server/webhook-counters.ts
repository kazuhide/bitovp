import "server-only";
import {
	incrementWebhookCounter,
	type WebhookOutcome,
	webhookCounterWindow,
	webhookOutcomes,
} from "@bitovp/core";
import { Redis } from "ioredis";
import type { DeliveryOverview } from "@/lib/webhook-delivery";

// Keep analytics off the admission connection. A slow or unavailable counter
// must never change whether Bitmovin retries a delivery.
let connection: { client: Redis; ready: Promise<unknown> } | undefined;
let retryAfter = 0;
async function metrics() {
	if (!process.env.REDIS_URL || Date.now() < retryAfter) return null;
	if (!connection || connection.client.status === "end") {
		const client = new Redis(process.env.REDIS_URL, {
			lazyConnect: true,
			enableOfflineQueue: false,
			connectTimeout: 700,
			commandTimeout: 700,
			maxRetriesPerRequest: 0,
			retryStrategy: () => null,
			autoResendUnfulfilledCommands: false,
		});
		client.on("error", () => {});
		connection = { client, ready: client.connect() };
	}
	const active = connection;
	try {
		await active.ready;
		return active.client;
	} catch {
		if (active === connection) {
			retryAfter = Date.now() + 5000;
			connection = undefined;
			active.client.disconnect();
		}
		return null;
	}
}

// Unknown-token and pre-lookup refusals have no authenticated tenant. Log
// one bounded aggregate per burst, never a request record or tenant label.
let rejected: Partial<Record<WebhookOutcome, number>> = {};
let flush: ReturnType<typeof setTimeout> | undefined;
function unbound(outcome: WebhookOutcome) {
	rejected[outcome] = (rejected[outcome] ?? 0) + 1;
	if (flush) return;
	flush = setTimeout(() => {
		console.info(
			"[webhooks] unassigned receiver outcomes",
			JSON.stringify(rejected),
		);
		rejected = {};
		flush = undefined;
	}, 10_000);
	flush.unref?.();
}

export function recordReceiverOutcome(
	org: string | undefined,
	outcome: WebhookOutcome,
) {
	if (!org) {
		unbound(outcome);
		return;
	}
	const at = Date.now();
	void metrics()
		.then((client) =>
			client ? incrementWebhookCounter(client, org, outcome, at) : undefined,
		)
		.catch(() => {});
}

export async function readReceiverCounters(
	org: string | undefined,
	at: number,
): Promise<DeliveryOverview["counters"]> {
	if (!org) return null;
	try {
		const client = await metrics();
		if (!client) return null;
		const { key, since } = webhookCounterWindow(org, at);
		const values = await client.hgetall(key);
		if (!Object.keys(values).length) return null;
		const counts = {} as Record<WebhookOutcome, number>;
		for (const kind of webhookOutcomes) {
			const n = Number(values[kind] ?? 0);
			if (!Number.isSafeInteger(n) || n < 0) return null;
			counts[kind] = n;
		}
		return { since, ...counts };
	} catch {
		return null;
	}
}
