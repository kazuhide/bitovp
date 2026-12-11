import type { AppPrismaClient, WebhookEvent } from "@bitovp/db";
import {
	findProcessableWebhookEvents,
	pendingBitmovinWebhook,
	WEBHOOK_RECOVERY_BATCH_SIZE,
} from "@bitovp/db";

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
		await deps.prisma.webhookEvent.updateMany({
			where,
			data: { processedAt: deps.now() },
		});
	};
}

const terminalKinds = new Map([
	["ENCODING_FINISHED", "finished"],
	["ENCODING_ERROR", "error"],
	["ENCODING_TRANSFER_ERROR", "transferError"],
]);

/**
 * Only switch a running VOD to event-led waiting after all terminal kinds
 * are active for the exact job, account and encoding.
 */
export async function hasVodTerminalRegistrations(
	prisma: AppPrismaClient,
	encodingJobId: string,
	encodingId: string,
	bitmovinAccountId: string,
): Promise<boolean> {
	const kinds = [...terminalKinds.values()];
	const count = await prisma.webhookRegistration.count({
		where: {
			scope: "j",
			status: "ACTIVE",
			kind: { in: kinds },
			encodingJobId,
			encodingId,
			bitmovinAccountId,
			providerWebhookId: { not: null },
			tokenHash: { not: null },
			keyId: { not: null },
		},
	});
	return count === kinds.length;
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
): Promise<{
	encodingId: string;
	vodTerminal: boolean;
	liveTerminalRunId?: string;
} | null> {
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

	// A lifecycle reconciliation from the inbox is privileged to the signed
	// per-encoding registration. Account and old unstamped rows still wake a
	// running probe but do not independently request reconciliation.
	const registration =
		row.liveChannelRunId && row.receiverTokenHash && kind
			? await prisma.webhookRegistration.findFirst({
					where: {
						scope: "j",
						status: "ACTIVE",
						encodingId,
						liveChannelRunId: run.id,
						tokenHash: row.receiverTokenHash,
						kind,
						providerWebhookId:
							typeof body.webhookId === "string"
								? body.webhookId
								: { not: null },
					},
					select: { id: true },
				})
			: null;
	return {
		encodingId,
		vodTerminal: false,
		...(registration ? { liveTerminalRunId: run.id } : {}),
	};
}
