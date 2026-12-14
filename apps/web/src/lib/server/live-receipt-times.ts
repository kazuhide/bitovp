import "server-only";
import type { AppPrismaClient } from "@bitovp/db";

/**
 * Only receipt clocks cross the monitoring boundary. Match the retained
 * Push/Poll sources in deploy/observability/sql/views.sql, scoped by the
 * tenant client and the bounded history page. A sampled time can predate
 * a delayed write or a redelivery by minutes.
 */
export async function latestRunReceipts(
	prisma: AppPrismaClient,
	channelId: string,
	runIds: string[],
) {
	if (runIds.length === 0) return new Map<string, Date>();
	const times = await prisma.$queryRaw<{ id: string; lastReceiptAt: Date }[]>`
			WITH selected AS (
				SELECT r.id, r."liveChannelId", r."organizationId", r."createdAt", r."bitmovinEncodingId"
				FROM "LiveChannelRun" r JOIN "LiveChannel" c
					ON c.id = r."liveChannelId" AND c."organizationId" = r."organizationId"
				WHERE r."liveChannelId" = ${channelId}::uuid AND r.id = ANY(${runIds}::uuid[])
			), receipts AS (
				SELECT r.id, h."createdAt" AS received_at
				FROM selected r JOIN "LiveHeartbeat" h ON h."liveChannelRunId" = r.id
					AND h."liveChannelId" = r."liveChannelId" AND h."organizationId" = r."organizationId"
				WHERE h."createdAt" >= r."createdAt"
				UNION ALL
				SELECT r.id, e."receivedAt"
				FROM selected r JOIN "WebhookEvent" e ON e."liveChannelRunId" = r.id
					AND e."organizationId" = r."organizationId"
				WHERE e.source = 'bitmovin' AND e."signatureValid" AND e."eventType" = 'LIVE_ENCODING_HEARTBEAT'
					AND e."receiverTokenHash" IS NOT NULL
					AND e.raw->>'eventType' = 'LIVE_ENCODING_HEARTBEAT'
					AND jsonb_typeof(e.raw->'value') = 'object'
					AND e.raw->>'webhookId' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
					AND e.raw #>> '{encoding,id}' = r."bitmovinEncodingId"
					AND e."receivedAt" >= r."createdAt"
			)
			SELECT id, max(received_at) AS "lastReceiptAt" FROM receipts GROUP BY id
		`;
	return new Map(times.map((row) => [row.id, row.lastReceiptAt]));
}
