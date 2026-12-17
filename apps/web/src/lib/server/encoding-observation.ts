import "server-only";
import {
	compareStage,
	type EncodingObservation,
	isManifestWebhookKind,
	storedEncodingStages,
	validPercent,
	verifiedWebhookDelivery,
	webhookResourceIds,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";

type Target = {
	id: string;
	bitmovinEncodingId: string | null;
	live?: boolean;
	stepLog?: unknown;
};
type Poll = {
	id: string;
	encodingId: string;
	observedAt: string;
	progress: unknown;
};

function empty(): EncodingObservation {
	return {
		stages: [],
		registered: false,
		lastWebhookAt: null,
		manifestReadyAt: null,
		inputChangedAt: null,
		manifests: [],
		lastPollAt: null,
		pollProgress: null,
	};
}

/** One page-scoped projection. Do not transfer plans, step logs or raw
 * receipts to the list endpoint. completed awaits are not current polls. */
async function vodPolls(
	prisma: AppPrismaClient,
	ids: string[],
): Promise<Poll[]> {
	if (!ids.length) return [];
	return prisma.$queryRaw<Poll[]>`
		SELECT j.id, j."bitmovinEncodingId" AS "encodingId",
			s #>> '{response,observedAt}' AS "observedAt",s #> '{response,progress}' AS progress
		FROM "EncodingJob" j
		CROSS JOIN LATERAL jsonb_array_elements(
			CASE WHEN jsonb_typeof(j."stepLog")='array' THEN j."stepLog" ELSE '[]'::jsonb END
		) s
		WHERE j.id=ANY(${ids}::uuid[]) AND j.status='RUNNING'
			AND s->>'kind'='AWAIT_ENCODING' AND s->>'status'='RUNNING'
			AND s #>> '{response,status}' IN ('RUNNING','QUEUED')
			AND s #>> '{response,encodingId}'=j."bitmovinEncodingId"
	`;
}

/** The caller passes only targets authorized for this particular response.
 * A stale registration must not follow a job ID into a subsequent attempt. */
export async function readEncodingObservations(
	prisma: AppPrismaClient,
	targets: Target[],
): Promise<Map<string, EncodingObservation>> {
	const result = new Map<string, EncodingObservation>();
	const byOwner = new Map<
		string,
		{ encodingIds: string[]; manifestIds: string[]; live: boolean }
	>();
	const jobs: string[] = [],
		runs: string[] = [];
	for (const target of targets) {
		const { encodingIds, manifestIds } = webhookResourceIds(target.stepLog);
		const ids = target.bitmovinEncodingId
			? [target.bitmovinEncodingId]
			: encodingIds;
		if (!ids.length && !manifestIds.length) continue;
		(target.live ? runs : jobs).push(target.id);
		byOwner.set(target.id, {
			encodingIds: ids,
			manifestIds,
			live: !!target.live,
		});
		result.set(target.id, empty());
	}
	if (!result.size) return result;
	try {
		const [hooks, polls, livePolls] = await Promise.all([
			prisma.webhookRegistration.findMany({
				where: {
					scope: "j",
					OR: [
						{ encodingJobId: { in: jobs } },
						{ liveChannelRunId: { in: runs } },
					],
				},
				select: {
					encodingJobId: true,
					liveChannelRunId: true,
					kind: true,
					encodingId: true,
					status: true,
					configuration: true,
					lastDeliveryAt: true,
				},
			}),
			vodPolls(prisma, jobs),
			runs.length
				? prisma.liveHeartbeat.groupBy({
						by: ["liveChannelRunId"],
						where: { source: "POLL", liveChannelRunId: { in: runs } },
						_max: { at: true },
					})
				: [],
		]);
		for (const hook of hooks) {
			const id = hook.encodingJobId ?? hook.liveChannelRunId;
			if (!id || (hook.encodingJobId && hook.liveChannelRunId)) continue;
			const owner = byOwner.get(id);
			const o = result.get(id);
			if (!owner || !o || owner.live !== Boolean(hook.liveChannelRunId))
				continue;
			const manifest = isManifestWebhookKind(hook.kind);
			if (
				!(manifest ? owner.manifestIds : owner.encodingIds).includes(
					hook.encodingId,
				)
			)
				continue;
			const at = verifiedWebhookDelivery(
				hook.kind,
				hook.configuration,
				hook.lastDeliveryAt,
			)?.toISOString();
			if (at && (!o.lastWebhookAt || at > o.lastWebhookAt))
				o.lastWebhookAt = at;
			if (hook.kind === "encodingStatusChanged" && !owner.live) {
				if (hook.status === "ACTIVE") o.registered = true;
				for (const stage of storedEncodingStages(hook.configuration)) {
					o.stages.push(
						owner.encodingIds.length > 1
							? { ...stage, encodingId: hook.encodingId }
							: stage,
					);
				}
			}
			if (
				owner.live &&
				(hook.kind === "liveManifestReady" ||
					hook.kind === "liveInputStreamChanged")
			) {
				if (hook.status === "ACTIVE") o.registered = true;
				if (at && hook.kind === "liveManifestReady") o.manifestReadyAt = at;
				if (at && hook.kind === "liveInputStreamChanged") o.inputChangedAt = at;
			}
			if (at && manifest && !owner.live) {
				o.manifests.push({
					manifestId: hook.encodingId,
					status: hook.kind === "manifestFinished" ? "FINISHED" : "ERROR",
					observedAt: at,
				});
			}
		}
		for (const poll of polls) {
			const o = result.get(poll.id);
			if (
				!o ||
				!byOwner.get(poll.id)?.encodingIds.includes(poll.encodingId) ||
				!poll.observedAt ||
				!Number.isFinite(Date.parse(poll.observedAt))
			)
				continue;
			o.lastPollAt = new Date(poll.observedAt).toISOString();
			o.pollProgress = validPercent(poll.progress);
		}
		for (const row of livePolls) {
			const o = row.liveChannelRunId ? result.get(row.liveChannelRunId) : null;
			if (o) o.lastPollAt = row._max.at?.toISOString() ?? null;
		}
		for (const o of result.values()) {
			o.stages.sort(compareStage);
			o.manifests.sort(
				(a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
			);
		}
		return result;
	} catch {
		// Optional telemetry may be unavailable. Never replace a job response
		// with a failure, or turn a failed read into a "no notifications" claim.
		console.warn("[webhooks] status observations unavailable");
		return new Map();
	}
}
