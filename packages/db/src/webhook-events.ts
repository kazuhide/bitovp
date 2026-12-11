import type { AppPrismaClient } from "./client";

/** Unverified deliveries are diagnostic records and never drive state. */
export const pendingBitmovinWebhook = {
	source: "bitmovin",
	signatureValid: true,
	processedAt: null,
} as const;

export const WEBHOOK_RECOVERY_BATCH_SIZE = 100;

/**
 * Walk persisted pending deliveries after the listener reconnects. The keyset
 * advances even while the queue is holding the earlier rows for consumption.
 */
export function findProcessableWebhookEvents(
	prisma: AppPrismaClient,
	afterId?: string,
) {
	return prisma.webhookEvent.findMany({
		where: {
			...pendingBitmovinWebhook,
			...(afterId ? { id: { gt: afterId } } : {}),
		},
		orderBy: { id: "asc" },
		select: { id: true },
		take: WEBHOOK_RECOVERY_BATCH_SIZE,
	});
}
