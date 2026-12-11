import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import {
	findPushHeartbeatRegistration,
	parsePushHeartbeatReceipt,
	pushHeartbeatDeadline,
} from "./push-heartbeat";

const RUN = "c780615f-3412-4a15-9898-89e9a97a41ca";
const CHANNEL = "9a0f6da7-6908-4765-9297-5211114ac9ac";
const ENCODING = "0db8dc2c-fd5b-445c-b58b-ac90b0a7dc7e";
const HOOK = "641ab764-7782-47c6-94d1-1ca230a9aed0";
const ACCOUNT = "account";
const RECEIVED = new Date("2026-12-11T10:00:03.000Z");
const START = new Date("2026-12-11T09:59:00.000Z");
const SAMPLE = "2026-12-11T10:00:00.000Z";
const identity = {
	id: RUN,
	liveChannelId: CHANNEL,
	bitmovinEncodingId: ENCODING,
	bitmovinAccountId: ACCOUNT,
};
const registration = {
	id: "registration-row",
	encodingId: ENCODING,
	liveChannelRunId: RUN,
	bitmovinAccountId: ACCOUNT,
	status: "ACTIVE",
	providerWebhookId: HOOK,
	tokenHash: "hash",
	registeredAt: START,
	configuration: {
		v: 1,
		mode: "PER_ENCODING",
		registrationId: "1e97f35d-bb42-4272-9d78-14c74b1636cb",
		runId: RUN,
		channelId: CHANNEL,
		requestedEncoderVersion: null,
		resolvedEncoderVersion: "2.285.0",
		intervalS: 20,
		createAttempted: true,
	},
};

function receipt() {
	return {
		eventType: "LIVE_ENCODING_HEARTBEAT",
		liveChannelRunId: RUN,
		receiverTokenHash: "hash",
		receivedAt: RECEIVED,
		signatureValid: true,
		raw: {
			eventType: "LIVE_ENCODING_HEARTBEAT",
			webhookId: HOOK,
			encoding: { id: ENCODING },
			value: { timestamp: SAMPLE, ingest: { status: "CONNECTED" } },
		},
	};
}

describe("verified Live Heartbeat receipt", () => {
	it("uses the provider sample timestamp and provider encoding identity", () => {
		expect(parsePushHeartbeatReceipt(receipt())).toMatchObject({
			runId: RUN,
			encodingId: ENCODING,
			providerWebhookId: HOOK,
			at: new Date(SAMPLE),
			raw: { ingest: { status: "CONNECTED" } },
		});
	});

	it.each([
		{ ingest: {} },
		{ output: {} },
		{ ingest: { status: "UNKNOWN", streams: [null, {}] } },
		{ output: { manifests: { hls: [{ manifestUpdates: {} }] } } },
		{ events: [null, {}] },
	])("rejects a structurally nonempty receipt without usable evidence (%j)", (value) => {
		const valid = receipt();
		expect(
			parsePushHeartbeatReceipt({
				...valid,
				raw: { ...valid.raw, value: { timestamp: SAMPLE, ...value } },
			}),
		).toBeNull();
	});

	it("preserves partial observations while removing malformed nested optional fields", () => {
		const valid = receipt();
		const parsed = parsePushHeartbeatReceipt({
			...valid,
			raw: {
				...valid.raw,
				value: {
					timestamp: SAMPLE,
					ingest: {
						healthy: false,
						streams: [null, { mediaType: "VIDEO", rate: 30 }],
					},
					output: {
						manifests: { hls: [{ manifestUpdates: {} }] },
						segments: { totalProcessingStatsMs: { mean: 0 } },
					},
					events: [
						null,
						{
							time: SAMPLE,
							details: { eventType: "WARNING", message: "provider warning" },
						},
					],
				},
			},
		});
		expect(parsed?.raw).toMatchObject({
			ingest: { healthy: false, streams: [{ mediaType: "VIDEO", rate: 30 }] },
			output: { segments: { totalProcessingStatsMs: { mean: 0 } } },
			events: [
				{ details: { eventType: "WARNING", message: "provider warning" } },
			],
		});
		expect(parsed?.raw.output?.manifests?.hls).toBeUndefined();
	});

	it.each([
		{ output: { segments: { totalProcessingStatsMs: { max: 0 } } } },
		{
			output: {
				manifests: {
					hls: [{ manifestUpdates: [{ manifestUpdateWallClockTime: SAMPLE }] }],
				},
			},
		},
		{ events: [{ time: SAMPLE, details: { eventType: "DISCONNECT" } }] },
	])("accepts usable output-only and event-only receipts (%j)", (value) => {
		const valid = receipt();
		expect(
			parsePushHeartbeatReceipt({
				...valid,
				raw: { ...valid.raw, value: { timestamp: SAMPLE, ...value } },
			})?.raw,
		).toMatchObject(value);
	});

	it("cannot drive the live mirror with unverified, unbound or future samples", () => {
		const valid = receipt();
		expect(
			parsePushHeartbeatReceipt({ ...valid, signatureValid: false }),
		).toBeNull();
		expect(
			parsePushHeartbeatReceipt({ ...valid, liveChannelRunId: null }),
		).toBeNull();
		expect(
			parsePushHeartbeatReceipt({
				...valid,
				raw: {
					...valid.raw,
					value: { ...valid.raw.value, timestamp: "2026-12-12T10:00:00Z" },
				},
			}),
		).toBeNull();
		expect(
			parsePushHeartbeatReceipt({
				...valid,
				raw: { ...valid.raw, value: { timestamp: SAMPLE } },
			}),
		).toBeNull();
	});
});

describe("Heartbeat registration and deadline", () => {
	it("requires an ACTIVE hook belonging to the exact run and account", async () => {
		const findFirst = vi.fn().mockResolvedValue(registration);
		const prisma = {
			webhookRegistration: { findFirst },
		} as unknown as AppPrismaClient;
		await expect(
			findPushHeartbeatRegistration(prisma, identity),
		).resolves.toMatchObject({
			id: registration.id,
			providerWebhookId: HOOK,
			intervalS: 20,
		});
		findFirst.mockResolvedValue({ ...registration, status: "FAILED" });
		await expect(
			findPushHeartbeatRegistration(prisma, identity),
		).resolves.toBeNull();
		findFirst.mockResolvedValue({ ...registration, liveChannelRunId: "wrong" });
		await expect(
			findPushHeartbeatRegistration(prisma, identity),
		).resolves.toBeNull();
	});

	it("honors registration cadence and does not treat a replacement hook's old sample as fresh", () => {
		const selected = { ...registration, intervalS: 40 };
		const run = {
			createdAt: START,
			runningSince: null,
			lastHeartbeatPushAt: new Date(SAMPLE),
			lastHeartbeatPushWebhookId: HOOK,
		};
		expect(pushHeartbeatDeadline(run, selected)).toBe(
			Date.parse(SAMPLE) + 120_000,
		);
		expect(
			pushHeartbeatDeadline(run, {
				...selected,
				providerWebhookId: "replacement",
			}),
		).toBe(START.getTime() + 120_000);
	});
});
