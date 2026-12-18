import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import {
	createInboundConsumer,
	createInboundDispatcher,
	type InboundWebhookEvent,
	readInboundEncodingWake,
	readVodStatusIntervalMs,
} from "./dispatcher";

const ENC = "bm-enc-123";
const VERIFIED_PENDING = {
	source: "bitmovin",
	signatureValid: true,
	processedAt: null,
};

function row(over: Partial<InboundWebhookEvent> = {}): InboundWebhookEvent {
	return {
		id: "event-1",
		source: "bitmovin",
		// Before the receiver normalized envelopes, the persisted type could be WEBHOOK.
		eventType: "WEBHOOK",
		raw: {
			type: "WEBHOOK",
			eventType: "ENCODING_FINISHED",
			encoding: { id: ENC },
		},
		signatureValid: true,
		processedAt: null,
		receivedAt: new Date("2026-08-13T00:00:00.000Z"),
		externalEventId: "external-1",
		encodingJobId: "job-1",
		liveChannelRunId: null,
		receiverTokenHash: null,
		organizationId: "org-1",
		...over,
	};
}

function makeDeps() {
	const findFirst = vi.fn().mockResolvedValue(row());
	const findMany = vi.fn().mockResolvedValue([{ id: "event-1" }]);
	const findJob = vi.fn().mockResolvedValue({ id: "job-1" });
	const findRun = vi.fn().mockResolvedValue(null);
	const registrations = vi.fn().mockResolvedValue([]);
	const updateMany = vi.fn().mockResolvedValue({ count: 1 });
	const activity = vi.fn().mockResolvedValue([]);
	const enqueue = vi.fn().mockResolvedValue(undefined);
	const deliver = vi.fn().mockResolvedValue(undefined);
	const now = () => new Date("2026-08-13T00:00:01.000Z");
	const prisma = {
		$queryRaw: activity,
		webhookEvent: { findFirst, findMany, updateMany },
		encodingJob: { findFirst: findJob },
		liveChannelRun: { findFirst: findRun },
		webhookRegistration: {
			findMany: registrations,
		},
	} as unknown as AppPrismaClient;
	return {
		prisma,
		findFirst,
		findMany,
		findJob,
		findRun,
		registrations,
		updateMany,
		activity,
		enqueue,
		deliver,
		now,
	};
}

describe("pending inbound webhook delivery", () => {
	it("enqueues only the notified verified, pending row", async () => {
		const deps = makeDeps();
		await createInboundDispatcher(deps)("event-1");
		expect(deps.enqueue).toHaveBeenCalledExactlyOnceWith("event-1");
		expect(deps.findMany).not.toHaveBeenCalled();
		expect(deps.findFirst).toHaveBeenCalledExactlyOnceWith({
			where: { ...VERIFIED_PENDING, id: "event-1" },
			select: { id: true },
		});
		expect(deps.updateMany).not.toHaveBeenCalled();
	});

	it("does not enqueue an unknown, processed or unverified row", async () => {
		const deps = makeDeps();
		deps.findFirst.mockResolvedValueOnce(null);
		await createInboundDispatcher(deps)("event-1");
		expect(deps.enqueue).not.toHaveBeenCalled();
	});

	it("leaves a failed handoff pending so the next signal can retry", async () => {
		const deps = makeDeps();
		deps.enqueue.mockRejectedValueOnce(new Error("queue unavailable"));
		const dispatch = createInboundDispatcher(deps);
		await expect(dispatch("event-1")).rejects.toThrow("queue unavailable");
		expect(deps.updateMany).not.toHaveBeenCalled();
		await dispatch("event-1");
		expect(deps.enqueue).toHaveBeenCalledTimes(2);
	});

	it("recovers across pages even when already enqueued rows are still pending", async () => {
		const deps = makeDeps();
		deps.findMany
			.mockResolvedValueOnce(
				Array.from({ length: 100 }, (_, n) => ({
					id: `event-${String(n).padStart(3, "0")}`,
				})),
			)
			.mockResolvedValueOnce([{ id: "event-100" }]);
		await createInboundDispatcher(deps)();
		expect(deps.enqueue).toHaveBeenCalledTimes(101);
		expect(deps.enqueue).toHaveBeenLastCalledWith("event-100");
		expect(deps.findMany).toHaveBeenNthCalledWith(2, {
			where: { ...VERIFIED_PENDING, id: { gt: "event-099" } },
			orderBy: { id: "asc" },
			select: { id: true },
			take: 100,
		});
	});

	it("acknowledges after delivery and safely skips a replay", async () => {
		const deps = makeDeps();
		deps.findFirst.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
		const consume = createInboundConsumer(deps);
		await consume("event-1");
		await consume("event-1");
		expect(deps.deliver).toHaveBeenCalledExactlyOnceWith(row());
		expect(deps.updateMany).toHaveBeenCalledExactlyOnceWith({
			where: { ...VERIFIED_PENDING, id: "event-1" },
			data: { processedAt: deps.now() },
		});
		expect(deps.deliver.mock.invocationCallOrder[0]).toBeLessThan(
			deps.updateMany.mock.invocationCallOrder[0] ?? 0,
		);
		expect(deps.activity).toHaveBeenCalledTimes(1);
		expect(deps.activity).toHaveBeenCalledAfter(deps.updateMany);
	});

	it("sends no redundant activity for a concurrent acknowledgement or a heartbeat", async () => {
		const deps = makeDeps();
		deps.updateMany.mockResolvedValueOnce({ count: 0 });
		const consume = createInboundConsumer(deps);
		await consume("event-1");
		deps.findFirst.mockResolvedValueOnce(
			row({ eventType: "LIVE_ENCODING_HEARTBEAT" }),
		);
		await consume("event-2");
		expect(deps.updateMany).toHaveBeenCalledTimes(2);
		expect(deps.activity).not.toHaveBeenCalled();
	});

	it("does not retry a committed acknowledgement on activity failure", async () => {
		const deps = makeDeps();
		deps.activity.mockRejectedValueOnce(new Error("unavailable"));
		await createInboundConsumer(deps)("event-1");
		expect(deps.activity).toHaveBeenCalledTimes(1);
		expect(deps.deliver).toHaveBeenCalledTimes(1);
		expect(deps.updateMany).toHaveBeenCalledTimes(1);
	});

	it("does not acknowledge failed processing or handle an unverified row", async () => {
		const deps = makeDeps();
		deps.deliver.mockRejectedValueOnce(new Error("consumer unavailable"));
		deps.findFirst.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
		const consume = createInboundConsumer(deps);
		await expect(consume("event-1")).rejects.toThrow("consumer unavailable");
		await consume("event-1");
		expect(deps.deliver).toHaveBeenCalledTimes(1);
		expect(deps.activity).not.toHaveBeenCalled();
		expect(deps.updateMany).not.toHaveBeenCalled();
		expect(deps.findFirst).toHaveBeenLastCalledWith({
			where: { ...VERIFIED_PENDING, id: "event-1" },
		});
	});
});

describe("readInboundEncodingWake", () => {
	it("accepts a signed VOD terminal notification about its bound job and encoding", async () => {
		const deps = makeDeps();
		expect(await readInboundEncodingWake(deps.prisma, row())).toEqual({
			encodingId: ENC,
			vodTerminal: true,
		});
		expect(deps.findJob).toHaveBeenCalledExactlyOnceWith({
			where: { id: "job-1", bitmovinEncodingId: ENC },
			select: { id: true },
		});
	});

	it("never routes an orphaned receiver through the account fallback", async () => {
		const deps = makeDeps();
		expect(
			await readInboundEncodingWake(
				deps.prisma,
				row({ encodingJobId: null, receiverTokenHash: "orphan" }),
			),
		).toBeNull();
		expect(deps.findJob).not.toHaveBeenCalled();
		expect(deps.findRun).not.toHaveBeenCalled();
	});
	it("ignores callbacks for an encoding replaced on the bound job", async () => {
		const deps = makeDeps();
		deps.findJob.mockResolvedValueOnce(null);
		expect(await readInboundEncodingWake(deps.prisma, row())).toBeNull();
	});

	it("does not route an ambiguous encoding identity", async () => {
		const deps = makeDeps();
		expect(
			await readInboundEncodingWake(
				deps.prisma,
				row({ raw: { encodingId: ENC, encoding: { id: "other-encoding" } } }),
			),
		).toBeNull();
		expect(deps.findJob).not.toHaveBeenCalled();
	});

	it("an account delivery only wakes an encoding with tenant-local ownership", async () => {
		const deps = makeDeps();
		const event = row({ encodingJobId: null, raw: { encodingId: ENC } });
		expect(await readInboundEncodingWake(deps.prisma, event)).toEqual({
			encodingId: ENC,
			vodTerminal: false,
		});
		expect(deps.findJob).toHaveBeenCalledExactlyOnceWith({
			where: { bitmovinEncodingId: ENC },
			select: { id: true },
		});
		deps.findJob.mockResolvedValueOnce(null);
		expect(await readInboundEncodingWake(deps.prisma, event)).toBeNull();
	});
});

it("wakes legacy Live probes without requesting a lifecycle transition", async () => {
	const deps = makeDeps();
	deps.findRun.mockResolvedValue({ id: "run-1" });
	const event = row({ encodingJobId: null, liveChannelRunId: "run-1" });
	expect(await readInboundEncodingWake(deps.prisma, event)).toEqual({
		encodingId: ENC,
		vodTerminal: false,
	});
	deps.findRun.mockResolvedValueOnce(null);
	expect(await readInboundEncodingWake(deps.prisma, event)).toBeNull();
});

it("requires all signed terminal registrations for the same VOD encoding and account", async ({
	onTestFinished,
}) => {
	const now = Date.UTC(2026, 1, 2);
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	onTestFinished(() => clock.mockRestore());
	const deps = makeDeps();
	const confirmed = () =>
		readVodStatusIntervalMs(deps.prisma, "job-1", ENC, "account-1", 10_000);
	const url = `https://example.test/api/webhooks/bitmovin/j/${"a".repeat(22)}`;
	const common = {
		url,
		keyId: "active-key",
		providerWebhookId: "hook",
		encodingJob: { bitmovinAccount: { resourceScopeVersion: "version" } },
		configuration: { resourceScopeVersion: "version" },
	};
	const arrivals = (triggerGap: number, receiptGap: number) => [
		{ id: "recent", webhookId: "hook", observedMs: now - 500, receivedMs: now },
		{
			id: "previous",
			webhookId: "hook",
			observedMs: now - 500 - triggerGap,
			receivedMs: now - receiptGap,
		},
	];
	const stage = (age: number) => ({
		...common,
		configuration: {
			...common.configuration,
			progressArrivals: arrivals(2_000, 2_000),
			stages: [
				{
					type: "Encoding",
					status: "RUNNING",
					progress: 8,
					observedAt: new Date(Date.now() - age).toISOString(),
				},
			],
		},
	});
	const signed = ["finished", "error", "transferError"].map((kind) => ({
		...common,
		providerWebhookId: `hook-${kind}`,
		kind,
		url: url.slice(0, -22) + "b".repeat(22),
	}));
	const fresh = {
		...stage(500),
		kind: "encodingStatusChanged",
		lastDeliveryAt: new Date(now),
	};
	deps.registrations.mockResolvedValueOnce([fresh, ...signed]);
	expect(await confirmed()).toBe(29_500);
	expect(deps.registrations).toHaveBeenCalledExactlyOnceWith({
		where: {
			scope: "j",
			status: "ACTIVE",
			kind: {
				in: ["finished", "error", "transferError", "encodingStatusChanged"],
			},
			encodingId: ENC,
			encodingJobId: "job-1",
			encodingJob: { bitmovinAccountId: "account-1", bitmovinEncodingId: ENC },
			liveChannelRunId: null,
			deletedAt: null,
			registeredAt: { not: null },
			claimedUntil: null,
			nextAttemptAt: null,
			bitmovinAccountId: "account-1",
			providerWebhookId: { not: null },
			tokenHash: { not: null },
			keyId: { not: null },
		},
		select: expect.objectContaining({
			providerWebhookId: true,
			kind: true,
			url: true,
			keyId: true,
			configuration: true,
			lastDeliveryAt: true,
			encodingJob: expect.any(Object),
		}),
	});
	for (const hooks of [
		signed,
		[...signed, { ...fresh, lastDeliveryAt: null }],
		[...signed, { ...fresh, lastDeliveryAt: new Date(now + 1) }],
		[...signed, { ...fresh, lastDeliveryAt: new Date(now - 61_000) }],
		[...signed, { ...fresh, providerWebhookId: " " }],
		[...signed, { ...fresh, encodingJob: null }],
		[
			...signed,
			{
				...fresh,
				configuration: {
					...fresh.configuration,
					firstRemovalAttemptAt: new Date(now - 100).toISOString(),
				},
			},
		],
		[
			...signed.slice(1),
			{
				...signed[0],
				configuration: { ...common.configuration, firstRemovalAttemptAt: null },
			},
			fresh,
		],
		[
			...signed,
			{
				...fresh,
				configuration: {
					...fresh.configuration,
					resourceScopeVersion: undefined,
				},
			},
		],
		[...signed, { ...fresh, ...stage(61_000) }],
		[...signed, { ...fresh, ...stage(-90_000) }],
		[...signed.slice(1), fresh],
		[...signed.slice(1), { ...signed[0], keyId: "previous-key" }, fresh],
		[
			...signed.slice(1),
			{ ...signed[0], url: url.replace("example.test", "retired.test") },
			fresh,
		],
		[...signed, { ...fresh, url: null }],
		[
			...signed,
			{
				...fresh,
				configuration: { ...fresh.configuration, resourceScopeVersion: "old" },
				encodingJob: { bitmovinAccount: { resourceScopeVersion: "new" } },
			},
		],
	]) {
		deps.registrations.mockResolvedValueOnce(hooks);
		expect(await confirmed()).toBeNull();
	}

	const timing = (progressArrivals: unknown) => {
		deps.registrations.mockResolvedValueOnce([
			...signed,
			{
				...fresh,
				configuration: { ...fresh.configuration, progressArrivals },
			},
		]);
		return confirmed();
	};
	expect(await timing(arrivals(6_000, 5_900))).toBe(19_500);
	const pair = arrivals(2_000, 2_000);
	for (const samples of [
		undefined,
		[],
		pair.slice(0, 1),
		[pair[0], null],
		[...pair, ...pair],
		[pair[0], pair[0]],
		[pair[0], { ...pair[1], id: "recent" }],
		[pair[0], { ...pair[1], webhookId: "previous-hook" }],
		[{ ...pair[0], observedMs: now - 499 }, pair[1]],
		[{ ...pair[0], receivedMs: now - 1 }, pair[1]],
		arrivals(500, 5_000),
		arrivals(5_000, 500),
		arrivals(0, 0),
		arrivals(-5_000, 5_000),
	])
		expect(await timing(samples)).toBe(10_000);
});
