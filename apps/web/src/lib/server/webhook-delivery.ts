import "server-only";
import {
	historyReceiptDisposition,
	isManagedWebhookKind,
	webhookKindForEvent,
} from "@bitovp/core";
import { type AppPrismaClient, tenantOrganizationId } from "@bitovp/db";
import {
	coversCompletion,
	coversLiveWindow,
	coversRemoval,
	type DeliveryOverview,
	latencySummary,
	pollWithoutReceipt,
	WEBHOOK_HISTORY_RESET_KEY,
} from "@/lib/webhook-delivery";
import { readReceiverCounters } from "./webhook-counters";
import { directDeliveries, type LiveStep } from "./webhook-delivery-manifests";

const DAY = 86_400_000;
const SAMPLE_SIZE = 500;
const providerId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Receipt = {
	id: string;
	receivedAt: Date;
	processedAt: Date | null;
	eventType: string | null;
	encodingJobId: string | null;
	liveChannelRunId: string | null;
	receiverTokenHash: string | null;
	fields: Record<string, unknown>;
};
type Hook = {
	bitmovinAccountId?: string | null;
	id: string;
	kind: string;
	encodingId: string;
	encodingJobId: string | null;
	liveChannelRunId: string | null;
	tokenHash: string | null;
	providerWebhookId: string | null;
	registeredAt: Date | null;
	deletedAt: Date | null;
	configuration: unknown;
};
type Wait = { jobId: string; resource: string; at: string };
type Comparison = DeliveryOverview["registrations"][number];
const object = (x: unknown): Record<string, unknown> =>
	x && typeof x === "object" && !Array.isArray(x)
		? (x as Record<string, unknown>)
		: {};
const iso = (value: unknown) => {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(
			value,
		)
	)
		return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const count = (v: unknown): v is number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function history(
	value: unknown,
): Pick<Comparison, "fired" | "muted" | "history" | "capturedAt"> {
	const { status, capturedAt, fired, muted, total, conflicted } = object(
		object(value).providerHistory,
	);
	const at = iso(capturedAt);
	if (
		at &&
		conflicted === undefined &&
		(status === "complete" || status === "partial") &&
		count(fired) &&
		count(muted) &&
		muted <= fired &&
		((status === "partial" && total === null) ||
			(count(total) && total >= fired))
	)
		return { history: status, fired, muted, capturedAt: at };
	return { history: "unavailable", fired: null, muted: null, capturedAt: at };
}

export function projectDeliveries(
	at: number,
	rows: Receipt[],
	hooks: Hook[],
	waits: Wait[],
	purgedAt = 0,
	liveSteps: LiveStep[] = [],
): Omit<DeliveryOverview, "counters"> {
	const truncated = rows.length > SAMPLE_SIZE;
	const sample = rows.slice(0, SAMPLE_SIZE);
	const boundary = rows[SAMPLE_SIZE];
	const since = boundary ? boundary.receivedAt.getTime() + 1 : at - DAY;
	const delay: number[] = [],
		processTime: number[] = [];
	let processed = 0;
	const groups = new Map<string, Receipt[]>();
	const recent: DeliveryOverview["recent"] = [];
	for (const r of sample) {
		const triggeredAt = iso(r.fields.triggeredAt);
		if (triggeredAt) delay.push(+r.receivedAt - Date.parse(triggeredAt));
		// The receiver marks quarantined/legacy heartbeats with receivedAt to
		// keep them out of the queue. Equal timestamps do not prove processing.
		const processedAt =
			r.eventType === "LIVE_ENCODING_HEARTBEAT" &&
			(!r.liveChannelRunId || !r.processedAt || +r.processedAt <= +r.receivedAt)
				? null
				: r.processedAt;
		if (processedAt) {
			processed++;
			processTime.push(+processedAt - +r.receivedAt);
		}
		const eventType =
			r.eventType &&
			(webhookKindForEvent(r.eventType) ||
				r.eventType === "LIVE_ENCODING_HEARTBEAT")
				? r.eventType
				: "OTHER";
		if (recent.length < 50)
			recent.push({
				id: r.id,
				eventType,
				triggeredAt,
				receivedAt: r.receivedAt.toISOString(),
				processedAt: processedAt?.toISOString() ?? null,
			});
		if (!r.receiverTokenHash) continue;
		const list = groups.get(r.receiverTokenHash) ?? [];
		list.push(r);
		groups.set(r.receiverTokenHash, list);
	}
	// Join to the reset generation read before the registration POST.
	// A pre-upgrade timestamp can use a different database time zone.
	const expectedEpoch =
		purgedAt === 0
			? "initial"
			: Number.isFinite(purgedAt)
				? new Date(purgedAt).toISOString()
				: null;
	const registrations: Comparison[] = [];
	for (const h of hooks) {
		if (!isManagedWebhookKind(h.kind) || !providerId.test(h.encodingId))
			continue;
		const receipts = h.tokenHash ? (groups.get(h.tokenHash) ?? []) : [];
		const configuration = object(h.configuration);
		const tracked =
			expectedEpoch !== null && configuration.historyEpoch === expectedEpoch;
		// Reusing an older row says nothing about the lifetime of this
		// subscription. Bound coverage before CREATE can send a receipt.
		const started = Date.parse(iso(configuration.historyStartedAt) ?? "");
		let complete = Boolean(
			tracked &&
				started <= at &&
				(h.registeredAt === null || started <= +h.registeredAt) &&
				h.tokenHash &&
				h.providerWebhookId?.trim() &&
				started >= since &&
				started > purgedAt &&
				!!h.encodingJobId !== !!h.liveChannelRunId,
		);
		const direct = h.kind === "liveManifestReady";
		const matched: Receipt[] = [];
		let first: number | null = null;
		let verified = 0;
		for (const e of receipts) {
			if (
				e.encodingJobId !== h.encodingJobId ||
				e.liveChannelRunId !== h.liveChannelRunId ||
				webhookKindForEvent(e.eventType ?? "") !== h.kind
			)
				continue;
			const disposition = historyReceiptDisposition(
				e.fields,
				e.eventType,
				h.encodingId,
				h.providerWebhookId,
			);
			if (disposition === "unknown") complete = false;
			if (disposition !== "count") continue;
			if (direct) matched.push(e);
			verified++;
			first = first === null ? +e.receivedAt : Math.min(first, +e.receivedAt);
		}
		// A DELETE may have succeeded even if its response was lost.
		// Only a completion strictly before that attempt is covered.
		// Legacy subscriptions may have already attempted DELETE without
		// a recorded boundary. Later success cannot recover this evidence.
		const marker = configuration.firstRemovalAttemptAt;
		const removal = marker === undefined ? null : Date.parse(iso(marker) ?? "");
		if (direct) {
			if (!h.liveChannelRunId || h.encodingJobId) continue;
			// START spans preflight checks and the provider call. Recovery
			// records the retry time even when no new request went out.
			const steps = liveSteps.filter((s) => s.runId === h.liveChannelRunId);
			const attempt = steps.find((s) => s.kind === "START_LIVE_ENCODING");
			const start = Date.parse(iso(attempt?.startedAt) ?? "");
			const confirmed = Date.parse(iso(attempt?.finishedAt) ?? "");
			// Notifications may arrive after START returns. Require continuous
			// coverage until a confirmed provider stop or this snapshot.
			const through = attempt?.providerTerminalAt?.getTime() ?? at;
			const runCovered =
				complete &&
				coversLiveWindow({
					dispatched: attempt?.dispatched === true,
					start,
					confirmed,
					through,
					until: Math.min(at, h.deletedAt?.getTime() ?? at),
					retired: h.deletedAt !== null,
					removal,
				}) &&
				coversCompletion(
					started,
					purgedAt,
					h.registeredAt?.getTime() ?? null,
					start,
					through,
				);
			const observations = directDeliveries(
				steps,
				h.encodingId,
				h.bitmovinAccountId,
				configuration.resourceScopeVersion,
				matched,
				runCovered,
			);
			registrations.push({
				id: h.id,
				kind: h.kind,
				encodingId: h.encodingId,
				verified: complete ? verified : null,
				pollOnly: null,
				history: "unavailable",
				fired: null,
				muted: null,
				capturedAt: null,
				direct: observations,
			});
			continue;
		}
		const candidates =
			h.encodingJobId &&
			(h.kind === "finished" || h.kind === "manifestFinished")
				? waits.filter(
						(w) => w.jobId === h.encodingJobId && w.resource === h.encodingId,
					)
				: [];
		const finish = candidates.length === 1 ? iso(candidates[0]?.at) : null;
		const finished = finish ? Date.parse(finish) : null;
		const pollOnly = pollWithoutReceipt(
			complete &&
				coversRemoval(tracked, h.deletedAt !== null, finished, removal) &&
				coversCompletion(
					started,
					purgedAt,
					h.registeredAt?.getTime() ?? null,
					finished,
					Math.min(at, h.deletedAt?.getTime() ?? at),
				),
			finished,
			first,
		);
		registrations.push({
			id: h.id,
			kind: h.kind,
			encodingId: h.encodingId,
			verified: complete ? verified : null,
			pollOnly,
			...history(h.configuration),
		});
	}
	return {
		asOf: new Date(at).toISOString(),
		truncated,
		verified: sample.length,
		processed,
		delivery: latencySummary(delay),
		processing: latencySummary(processTime),
		recent,
		registrations,
	};
}

/** Do not load payloads or step logs into the response builder. The bounded
 * views share one tenant snapshot, including a tie-safe truncation boundary. */
export async function readDeliveryOverview(
	prisma: AppPrismaClient,
	at = Date.now(),
): Promise<DeliveryOverview> {
	const from = new Date(at - DAY),
		until = new Date(at);
	const [overview, counters] = await Promise.all([
		prisma.$transaction(
			async (tx) => {
				const rows = await tx.$queryRaw<Receipt[]>`
 SELECT id,"eventType","receivedAt","processedAt","encodingJobId","liveChannelRunId","receiverTokenHash",
 jsonb_strip_nulls(jsonb_build_object(
 'triggeredAt',raw->'triggeredAt',
 'encodingId',raw->'encodingId','encoding',jsonb_build_object('id',raw#>'{encoding,id}'),
 'manifestId',raw->'manifestId','manifest',jsonb_build_object('id',raw#>'{manifest,id}','type',raw#>'{manifest,type}'),
 'triggeredForResourceId',raw->'triggeredForResourceId','resourceId',raw->'resourceId',
 'notificationId',raw->'notificationId','webhookId',raw->'webhookId'))
 -- Legacy notifications can omit state. An explicit null is inconclusive.
 || CASE WHEN raw ? 'state' THEN jsonb_build_object('state', raw->'state') ELSE '{}'::jsonb END AS fields
 FROM "WebhookEvent" WHERE source='bitmovin' AND "signatureValid" AND "receivedAt" BETWEEN ${from} AND ${until}
 ORDER BY "receivedAt" DESC,id DESC LIMIT ${SAMPLE_SIZE + 1}`;
				const hooks = await tx.webhookRegistration.findMany({
					where: { scope: "j", updatedAt: { gte: from, lte: until } },
					orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
					take: 50,
					select: {
						id: true,
						kind: true,
						bitmovinAccountId: true,
						encodingId: true,
						providerWebhookId: true,
						tokenHash: true,
						configuration: true,
						encodingJobId: true,
						liveChannelRunId: true,
						registeredAt: true,
						deletedAt: true,
					},
				});
				const runIds = hooks.flatMap((h) =>
					h.kind === "liveManifestReady" && h.liveChannelRunId
						? [h.liveChannelRunId]
						: [],
				);
				// Project only the committed resource identities and resolved start
				// references for the same snapshot. Never fetch stream keys or URLs.
				const liveSteps = runIds.length
					? await tx.$queryRaw<LiveStep[]>`
 SELECT r.id AS "runId", r."bitmovinEncodingId" AS "currentEncoding",r."providerTerminalAt",
 s->>'kind' AS kind, s->>'resourceId' AS "resourceId",
 s->>'startedAt' AS "startedAt", s->>'finishedAt' AS "finishedAt",
 (s#>'{response,started}' = 'true'::jsonb AND s#>'{response,resumed}' IS NULL) AS "dispatched",
 s#>>'{resourceAccount,id}' AS account, s#>>'{resourceAccount,version}' AS version,
 s#>>'{request,refs,encodingId}' AS encoding,
 s#>'{request,refs,liveHlsManifestIds}' AS hls, s#>'{request,refs,liveDashManifestIds}' AS dash
 FROM "LiveChannelRun" r CROSS JOIN LATERAL jsonb_array_elements(
 CASE WHEN jsonb_typeof(r."stepLog")='array' THEN r."stepLog" ELSE '[]'::jsonb END) s
 WHERE r.id=ANY(${runIds}::uuid[]) AND s->>'status'='DONE'
 AND s->>'kind' IN ('START_LIVE_ENCODING','CREATE_ENCODING','CREATE_MANIFEST_HLS','CREATE_MANIFEST_DASH')
 `
					: [];
				const jobIds = Array.from(
					new Set(
						hooks.flatMap((h) => (h.encodingJobId ? [h.encodingJobId] : [])),
					),
				);
				const waits = jobIds.length
					? await tx.$queryRaw<Wait[]>`
 WITH steps AS MATERIALIZED (
 SELECT j.id AS "jobId",s->>'kind' AS kind,s->>'step' AS label,s->>'resourceId' AS resource,
 s->>'finishedAt' AS at,s#>>'{refs,encodingId}' AS encoding,s#>>'{refs,manifestId}' AS manifest
 FROM "EncodingJob" j CROSS JOIN LATERAL jsonb_array_elements(
 CASE WHEN jsonb_typeof(j."stepLog")='array' THEN j."stepLog" ELSE '[]'::jsonb END) s
 WHERE j.id=ANY(${jobIds}::uuid[]) AND s->>'status'='DONE' AND (s->>'kind' LIKE 'CREATE_%' OR s#>>'{response,status}'='FINISHED')
 AND s->>'kind' IN ('CREATE_ENCODING','CREATE_MANIFEST_HLS','CREATE_MANIFEST_DASH','CREATE_MANIFEST_SMOOTH',
 'AWAIT_ENCODING','AWAIT_MANIFEST_HLS','AWAIT_MANIFEST_DASH','AWAIT_MANIFEST_SMOOTH')
 )
 SELECT c."jobId", c.resource, a.at FROM steps c JOIN steps a ON c."jobId"=a."jobId"
 AND c.kind=replace(a.kind,'AWAIT_','CREATE_')
 AND c.label=CASE WHEN a.kind='AWAIT_ENCODING' THEN a.encoding ELSE a.manifest END
 WHERE a.kind LIKE 'AWAIT%' AND a.at IS NOT NULL
 `
					: [];
				const boundary = await tx.appSetting.findUnique({
					where: { key: WEBHOOK_HISTORY_RESET_KEY },
					select: { value: true },
				});
				return projectDeliveries(
					at,
					rows,
					hooks,
					waits,
					boundary ? Date.parse(iso(boundary.value) ?? "") : 0,
					liveSteps,
				);
			},
			{ isolationLevel: "RepeatableRead" },
		),
		readReceiverCounters(tenantOrganizationId(prisma), at),
	]);
	return { ...overview, counters };
}
