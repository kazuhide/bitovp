import {
	compareStage,
	type EncodingStage,
	historyReceiptDisposition,
	isManifestWebhookKind,
	isWebhookRegistrationKind,
	mergeStageEvidence,
	notificationResource,
	readEncodingStage,
	storedEncodingStages,
} from "@bitovp/core";
import type { AppPrismaClient, Prisma, WebhookEvent } from "@bitovp/db";

import { legacyRotation } from "../webhooks/resource-notifications";
import { vodWebhookResources } from "../webhooks/vod-resources";
import { recordProgressArrival } from "./progress-arrivals";

function sameStages(a: EncodingStage[], b: EncodingStage[]) {
	return (
		a.length === b.length &&
		a.every((s, i) => b[i] && compareStage(s, b[i]) === 0)
	);
}

export type ProviderWake = {
	encodingId: string;
	vodTerminal: boolean;
	liveTerminalRunId?: string;
	liveChangeRunId?: string;
};

/**
 * A signed delivery identifies one resource within a registration. The
 * durable inbox remains authoritative for receipts. Its compact projection
 * stays with the subscription for its lifetime, including the tombstone.
 * Polling still owns all job/run transitions.
 */
export async function observeRegisteredDelivery(
	prisma: AppPrismaClient,
	row: WebhookEvent,
): Promise<ProviderWake | null> {
	const {
		encodingJobId,
		liveChannelRunId,
		receiverTokenHash,
		organizationId,
		receivedAt,
	} = row;
	if (
		!row.signatureValid ||
		row.source !== "bitmovin" ||
		!receiverTokenHash ||
		Boolean(encodingJobId) === Boolean(liveChannelRunId) ||
		!row.raw ||
		typeof row.raw !== "object" ||
		Array.isArray(row.raw)
	)
		return null;
	const body = row.raw;
	const eventType =
		typeof body.eventType === "string" ? body.eventType : row.eventType;
	const event = notificationResource(body, eventType);
	if (!event) return null;
	const { kind, id, webhookId } = event;
	const manifest = isManifestWebhookKind(kind);
	const terminal =
		kind === "finished" || kind === "error" || kind === "transferError";
	const stage =
		kind === "encodingStatusChanged"
			? readEncodingStage(body, receivedAt)
			: null;
	if (kind === "encodingStatusChanged" && !stage) return null;
	if (
		encodingJobId &&
		(kind === "liveManifestReady" || kind === "liveInputStreamChanged")
	)
		return null;
	if (liveChannelRunId && (manifest || stage)) return null;
	return prisma.$transaction(async (tx) => {
		// Serialize stage updates, including two different stages arriving
		// together. A re-registration with a new token cannot inherit them.
		const [reg] = await tx.$queryRaw<
			Array<{
				id: string;
				providerWebhookId: string | null;
				url: string | null;
				claimedUntil: Date | null;
				deletedAt: Date | null;
				status: string;
				bitmovinAccountId: string;
				configuration: Prisma.JsonValue;
				lastDeliveryAt: Date | null;
			}>
		>`
			SELECT id,"providerWebhookId",url,"claimedUntil","deletedAt",status,"bitmovinAccountId",configuration,"lastDeliveryAt"
			FROM "WebhookRegistration"
			WHERE "organizationId"=${organizationId}::uuid AND scope='j'
				AND "tokenHash"=${receiverTokenHash} AND kind=${kind} AND "encodingId"=${id}
				AND "encodingJobId" IS NOT DISTINCT FROM ${encodingJobId}::uuid
				AND "liveChannelRunId" IS NOT DISTINCT FROM ${liveChannelRunId}::uuid
			FOR UPDATE
		`;
		if (!reg) return null;
		// The previous registrar could leave a retired ID beside the new URL.
		// Keep the verified delivery pending until list reconciliation resolves it.
		if (legacyRotation({ ...reg, scope: "j", kind }))
			throw new Error("Awaiting webhook registration confirmation");
		if (!reg.providerWebhookId) {
			// The first delivery can beat the registration POST's response.
			if (reg.status === "SKIPPED" || reg.status === "FAILED")
				throw new Error("Awaiting webhook registration confirmation");
			return null;
		}
		if (webhookId && webhookId !== reg.providerWebhookId) return null;
		const cfg =
			reg.configuration &&
			typeof reg.configuration === "object" &&
			!Array.isArray(reg.configuration)
				? reg.configuration
				: {};
		let channelId: string | undefined;
		if (encodingJobId) {
			const job = await tx.encodingJob.findFirst({
				where: { id: encodingJobId, bitmovinAccountId: reg.bitmovinAccountId },
				select: {
					bitmovinEncodingId: true,
					bitmovinAccountId: true,
					bitmovinAccount: { select: { resourceScopeVersion: true } },
					stepLog: true,
				},
			});
			if (
				!job?.bitmovinAccount ||
				(cfg.resourceScopeVersion != null &&
					cfg.resourceScopeVersion !== job.bitmovinAccount.resourceScopeVersion)
			)
				return null;
			const resources = vodWebhookResources(job);
			if (
				!(manifest ? resources.manifestIds : resources.encodingIds).includes(id)
			)
				return null;
		} else if (liveChannelRunId) {
			const run = await tx.liveChannelRun.findFirst({
				where: {
					id: liveChannelRunId,
					bitmovinEncodingId: id,
					liveChannel: {
						bitmovinAccountId: reg.bitmovinAccountId,
						...(typeof cfg.resourceScopeVersion === "string"
							? {
									bitmovinAccount: {
										resourceScopeVersion: cfg.resourceScopeVersion,
									},
								}
							: {}),
					},
				},
				select: {
					liveChannelId: true,
					bitmovinEncodingId: true,
					stepLog: true,
					liveChannel: {
						select: {
							bitmovinAccountId: true,
							bitmovinAccount: { select: { resourceScopeVersion: true } },
						},
					},
				},
			});
			if (
				!run ||
				!vodWebhookResources({
					stepLog: run.stepLog,
					bitmovinEncodingId: run.bitmovinEncodingId,
					...run.liveChannel,
				}).encodingIds.includes(id)
			)
				return null;
			channelId = run.liveChannelId;
		}

		const evidence = stage ? mergeStageEvidence(cfg, stage) : null;
		const changed =
			evidence && !sameStages(evidence.stages, storedEncodingStages(cfg));
		const saveEvidence =
			evidence &&
			(changed ||
				!sameStages(
					evidence.stageAlternates,
					storedEncodingStages({ stages: cfg.stageAlternates }),
				));
		const arrivals =
			stage &&
			reg.status === "ACTIVE" &&
			body.state === "FIRED" &&
			historyReceiptDisposition(body, eventType, id, reg.providerWebhookId) ===
				"count"
				? recordProgressArrival(cfg.progressArrivals, {
						id: row.id,
						webhookId: reg.providerWebhookId,
						observedMs: Date.parse(stage.observedAt),
						receivedMs: +receivedAt,
					})
				: null;
		const mark = isWebhookRegistrationKind(kind) && cfg.deliveredKind !== kind;
		// A legacy shared token stamped every sibling. Only use the previous
		// timestamp for ordering after the first exact-kind receipt is confirmed.
		const stamp =
			!reg.lastDeliveryAt ||
			reg.lastDeliveryAt < receivedAt ||
			(mark && reg.lastDeliveryAt > receivedAt);
		if (mark || saveEvidence || stamp || arrivals)
			await tx.webhookRegistration.update({
				where: { id: reg.id },
				data: {
					...(stamp ? { lastDeliveryAt: receivedAt } : {}),
					...(saveEvidence || mark || arrivals
						? {
								configuration: {
									...cfg,
									...(arrivals ? { progressArrivals: arrivals } : {}),
									...(mark ? { deliveredKind: kind } : {}),
									...(saveEvidence && evidence
										? {
												stages: evidence.stages,
												...(evidence.stageAlternates.length
													? { stageAlternates: evidence.stageAlternates }
													: {}),
											}
										: {}),
								} as Prisma.InputJsonObject,
							}
						: {}),
				},
			});
		const hint = channelId
			? {
					organizationId,
					area: "live",
					kind: "channel",
					channelId,
					runId: liveChannelRunId,
				}
			: { organizationId, area: "vod" };
		if (!stage || changed)
			await tx.$queryRaw`SELECT pg_notify('bitovp_activity', ${JSON.stringify(hint)})::text`;
		// A stage is an observation, not a request for a status GET on each
		// percentage point. Old deliveries cannot act on a new provider wait.
		if (stage || reg.status !== "ACTIVE") return null;
		return {
			encodingId: id,
			vodTerminal: Boolean(terminal && encodingJobId),
			...(liveChannelRunId && terminal
				? { liveTerminalRunId: liveChannelRunId }
				: {}),
			...(liveChannelRunId && kind === "liveInputStreamChanged"
				? { liveChangeRunId: liveChannelRunId }
				: {}),
		};
	});
}
