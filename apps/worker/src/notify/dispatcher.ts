import {
	canWaitForVodWebhooks,
	storedEncodingStages,
	webhookRouteIdentity,
} from "@bitovp/core";
import type { AppPrismaClient, WebhookEvent } from "@bitovp/db";
import {
	findProcessableWebhookEvents,
	pendingBitmovinWebhook,
	WEBHOOK_RECOVERY_BATCH_SIZE,
} from "@bitovp/db";
import { notifyWebhookActivity } from "@bitovp/db/notifications";

import { vodCadenceMs } from "../orchestrator/vod-cadence";
import { progressArrivals } from "./progress-arrivals";
import {
	observeRegisteredDelivery,
	type ProviderWake,
} from "./registered-observation";

export type InboundWebhookEvent = WebhookEvent;

/**
 * The database is the durable inbox. A committed notification targets a single
 * row; the post-LISTEN recovery path walks pending rows in bounded batches.
 * Consumers, including retried jobs, acknowledge only after handling a row.
 */
export function createInboundDispatcher(deps: {
	prisma: AppPrismaClient;
	/** Enqueue by stable delivery ID so targeted and recovery wakes can overlap. */
	enqueue(eventId: string): Promise<void>;
}) {
	return async function dispatch(eventId?: string): Promise<void> {
		if (eventId !== undefined) {
			const row = await deps.prisma.webhookEvent.findFirst({
				where: { ...pendingBitmovinWebhook, id: eventId },
				select: { id: true },
			});
			if (row) await deps.enqueue(row.id);
			return;
		}

		let afterId: string | undefined;
		for (;;) {
			const rows = await findProcessableWebhookEvents(deps.prisma, afterId);
			for (const row of rows) await deps.enqueue(row.id);
			if (rows.length < WEBHOOK_RECOVERY_BATCH_SIZE) return;
			afterId = rows.at(-1)?.id;
		}
	};
}

export function createInboundConsumer(deps: {
	prisma: AppPrismaClient;
	/** Handle one verified delivery. A retry may replay successfully sent work. */
	deliver(row: InboundWebhookEvent): Promise<void>;
	now(): Date;
}) {
	return async function consume(eventId: string): Promise<void> {
		const where = { ...pendingBitmovinWebhook, id: eventId };
		const row = await deps.prisma.webhookEvent.findFirst({ where });
		if (!row) return;
		await deps.deliver(row);
		const { count } = await deps.prisma.webhookEvent.updateMany({
			where,
			data: { processedAt: deps.now() },
		});
		await notifyWebhookActivity(
			deps.prisma,
			row.signatureValid,
			row.eventType,
			count,
		);
	};
}

const terminalKinds = new Map([
	["ENCODING_FINISHED", "finished"],
	["ENCODING_ERROR", "error"],
	["ENCODING_TRANSFER_ERROR", "transferError"],
]);

/**
 * Only switch a running VOD to event-led waiting after all terminal kinds
 * are active and a recent stage reached this job through the public route.
 * A successful registration alone gives no evidence of reachability.
 */
export async function readVodStatusIntervalMs(
	prisma: AppPrismaClient,
	encodingJobId: string,
	encodingId: string,
	bitmovinAccountId: string,
	intervalMs: number,
): Promise<number | null> {
	const kinds = [...terminalKinds.values()];
	// Read the four registrations together. A partial rotation can leave
	// a previously signed terminal hook ACTIVE until its DELETE succeeds.
	const hooks = await prisma.webhookRegistration.findMany({
		where: {
			scope: "j",
			status: "ACTIVE",
			encodingJobId,
			encodingJob: { bitmovinAccountId, bitmovinEncodingId: encodingId },
			liveChannelRunId: null,
			deletedAt: null,
			registeredAt: { not: null },
			claimedUntil: null,
			nextAttemptAt: null,
			encodingId,
			bitmovinAccountId,
			providerWebhookId: { not: null },
			tokenHash: { not: null },
			keyId: { not: null },
			kind: { in: [...kinds, "encodingStatusChanged"] },
		},
		select: {
			kind: true,
			providerWebhookId: true,
			url: true,
			keyId: true,
			lastDeliveryAt: true,
			configuration: true,
			encodingJob: {
				select: { bitmovinAccount: { select: { resourceScopeVersion: true } } },
			},
		},
	});
	const current = new Map<string, string | null>();
	let sampleAt: number | undefined;
	let receivedAt: number | undefined;
	let pair: ReturnType<typeof progressArrivals> = [];
	for (const hook of hooks) {
		const configuration = object(hook.configuration);
		const expected = configuration.resourceScopeVersion;
		if (
			// An ambiguous DELETE can leave an ACTIVE row.
			configuration.firstRemovalAttemptAt !== undefined ||
			!hook.providerWebhookId?.trim() ||
			!hook.keyId?.trim() ||
			!expected ||
			expected !== hook.encodingJob?.bitmovinAccount?.resourceScopeVersion
		)
			continue;
		current.set(hook.kind, webhookRouteIdentity(hook.keyId, hook.url));
		if (hook.kind === "encodingStatusChanged" && hook.lastDeliveryAt) {
			const latest = storedEncodingStages(hook.configuration)[0];
			if (latest) sampleAt = Date.parse(latest.observedAt);
			receivedAt = +hook.lastDeliveryAt;
			pair = progressArrivals(
				configuration.progressArrivals,
				hook.providerWebhookId,
			);
		}
	}
	const now = Date.now();
	if (
		sampleAt === undefined ||
		receivedAt === undefined ||
		receivedAt > now ||
		sampleAt > now ||
		!canWaitForVodWebhooks(
			now - Math.min(sampleAt, receivedAt),
			current.get("encodingStatusChanged") ?? null,
			kinds.map((k) => current.get(k) ?? null),
		)
	)
		return null;
	// Keep terminal wakeups for an isolated or batched observation, but
	// wait longer only when these same receipts cover both watermarks.
	const [latest, previous] = pair;
	if (
		!previous ||
		latest?.observedMs !== sampleAt ||
		latest.receivedMs !== receivedAt
	)
		return intervalMs;
	return vodCadenceMs(
		intervalMs,
		now - sampleAt,
		now - receivedAt,
		sampleAt - previous.observedMs,
		receivedAt - previous.receivedMs,
	);
}

function object(raw: unknown): Record<string, unknown> {
	return raw !== null && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

/**
 * Match the webhook to a current resource in this organization. A wake asks
 * the owner to read Bitmovin status; the payload never supplies that status.
 */
export async function readInboundEncodingWake(
	prisma: AppPrismaClient,
	row: InboundWebhookEvent,
): Promise<ProviderWake | null> {
	if (!row.signatureValid || row.source !== "bitmovin") return null;
	if (row.receiverTokenHash) return observeRegisteredDelivery(prisma, row);
	const body = object(row.raw);
	const flat = body.encodingId;
	const nested = object(body.encoding).id;
	if (
		(flat !== undefined && nested !== undefined && flat !== nested) ||
		(row.encodingJobId && row.liveChannelRunId)
	)
		return null;
	const encodingId = flat ?? nested;
	if (typeof encodingId !== "string" || !encodingId) return null;

	const eventType =
		typeof body.eventType === "string" ? body.eventType : row.eventType;
	const kind =
		body.state === undefined || body.state === "FIRED"
			? terminalKinds.get(eventType ?? "")
			: undefined;
	const ownership = { bitmovinEncodingId: encodingId };

	if (!row.liveChannelRunId) {
		const job = await prisma.encodingJob.findFirst({
			where: {
				...ownership,
				...(row.encodingJobId ? { id: row.encodingJobId } : {}),
			},
			select: { id: true },
		});
		if (job) {
			return { encodingId, vodTerminal: Boolean(row.encodingJobId && kind) };
		}
		if (row.encodingJobId) return null;
	}

	const run = await prisma.liveChannelRun.findFirst({
		where: {
			...ownership,
			...(row.liveChannelRunId ? { id: row.liveChannelRunId } : {}),
		},
		select: { id: true },
	});
	if (!run) return null;

	// The signed, registration-bound path above is the sole source of
	// independent live lifecycle reads. Legacy contexts just shorten a wait.
	return { encodingId, vodTerminal: false };
}
