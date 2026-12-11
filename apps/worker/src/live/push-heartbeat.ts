import {
	HEARTBEAT_WEBHOOK_DEFAULT_INTERVAL_S,
	HEARTBEAT_WEBHOOK_KIND,
	heartbeatRegistrationKey,
	parseHeartbeatEnvelope,
	parseHeartbeatRegistrationConfig,
} from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { HEARTBEAT_SWEEP_INTERVAL_MS } from "../heartbeat-cadence";
import type { LiveHeartbeatSample } from "../orchestrator/sdk-ops";

export type PushHeartbeatReceipt = {
	eventType: string | null;
	signatureValid: boolean;
	liveChannelRunId: string | null;
	receiverTokenHash: string | null;
	receivedAt: Date;
	raw: unknown;
};

export type PushSilenceCheck = {
	runId: string;
	encodingId: string;
	registrationId: string;
	providerWebhookId: string;
	deadlineAt: string;
};

export type PushHeartbeatRegistration = {
	id: string;
	providerWebhookId: string;
	tokenHash: string;
	registeredAt: Date;
	intervalS: number;
};

type HeartbeatRunIdentity = {
	id: string;
	liveChannelId: string;
	bitmovinEncodingId: string;
	bitmovinAccountId: string;
};

const registrationSelect = {
	id: true,
	encodingId: true,
	liveChannelRunId: true,
	bitmovinAccountId: true,
	status: true,
	providerWebhookId: true,
	tokenHash: true,
	registeredAt: true,
	configuration: true,
} as const;

export async function findPushHeartbeatRegistration(
	prisma: Pick<AppPrismaClient, "webhookRegistration">,
	run: HeartbeatRunIdentity,
): Promise<PushHeartbeatRegistration | null> {
	const where = {
		scope: "hb",
		kind: HEARTBEAT_WEBHOOK_KIND,
		bitmovinAccountId: run.bitmovinAccountId,
	};
	const own = await prisma.webhookRegistration.findFirst({
		where: { ...where, encodingId: run.bitmovinEncodingId },
		select: registrationSelect,
	});
	const config = parseHeartbeatRegistrationConfig(own?.configuration);
	const legacy = own === null || config?.mode === "LEGACY_ACCOUNT";
	const legacyEncodingId = heartbeatRegistrationKey(run.bitmovinAccountId);
	const registration = legacy
		? await prisma.webhookRegistration.findFirst({
				where: { ...where, encodingId: legacyEncodingId },
				select: registrationSelect,
			})
		: own;
	if (
		registration?.status !== "ACTIVE" ||
		!registration.registeredAt ||
		!registration.providerWebhookId ||
		!registration.tokenHash ||
		registration.bitmovinAccountId !== run.bitmovinAccountId
	) {
		return null;
	}
	if (
		legacy
			? registration.encodingId !== legacyEncodingId ||
				registration.liveChannelRunId !== null
			: config?.mode !== "PER_ENCODING" ||
				config.runId !== run.id ||
				config.channelId !== run.liveChannelId ||
				registration.encodingId !== run.bitmovinEncodingId ||
				registration.liveChannelRunId !== run.id
	) {
		return null;
	}
	return {
		id: registration.id,
		providerWebhookId: registration.providerWebhookId,
		tokenHash: registration.tokenHash,
		registeredAt: registration.registeredAt,
		intervalS: config?.intervalS ?? HEARTBEAT_WEBHOOK_DEFAULT_INTERVAL_S,
	};
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parsePushHeartbeatReceipt(event: PushHeartbeatReceipt) {
	if (
		event.eventType !== "LIVE_ENCODING_HEARTBEAT" ||
		!event.signatureValid ||
		!event.liveChannelRunId ||
		!event.receiverTokenHash
	) {
		return null;
	}
	const packet = parseHeartbeatEnvelope(event.raw);
	const timestamp = packet?.value.timestamp;
	const at = new Date(typeof timestamp === "string" ? timestamp : NaN);
	if (
		!packet ||
		!Number.isFinite(at.getTime()) ||
		at > event.receivedAt ||
		(!object(packet.value.ingest) &&
			!object(packet.value.output) &&
			(!Array.isArray(packet.value.events) || packet.value.events.length === 0))
	) {
		return null;
	}
	// The receiver has already redacted this signed observation. Readers still
	// treat absent data as absent, including when only ingest is available.
	return {
		runId: event.liveChannelRunId,
		tokenHash: event.receiverTokenHash,
		encodingId: packet.encodingId,
		providerWebhookId: packet.webhookId,
		at,
		raw: packet.value as LiveHeartbeatSample,
	};
}

type PushHeartbeatClock = {
	createdAt: Date;
	runningSince?: Date | null;
	lastHeartbeatPushAt?: Date | null;
	lastHeartbeatPushWebhookId?: string | null;
};

export function pushHeartbeatDeadline(
	run: PushHeartbeatClock,
	registration: Pick<
		PushHeartbeatRegistration,
		"providerWebhookId" | "registeredAt" | "intervalS"
	>,
): number {
	const sameHook =
		run.lastHeartbeatPushWebhookId === registration.providerWebhookId;
	const baseline = Math.max(
		run.createdAt.getTime(),
		run.runningSince?.getTime() ?? 0,
		registration.registeredAt.getTime(),
		sameHook ? (run.lastHeartbeatPushAt?.getTime() ?? 0) : 0,
	);
	const graceMs = Math.max(
		3 * registration.intervalS * 1_000,
		HEARTBEAT_SWEEP_INTERVAL_MS * 2,
	);
	return baseline + graceMs;
}

export type PushSample = NonNullable<
	ReturnType<typeof parsePushHeartbeatReceipt>
>;
