import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import {
	createInboundConsumer,
	createInboundDispatcher,
	hasVodTerminalRegistrations,
	type InboundWebhookEvent,
	readInboundEncodingWake,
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
	const findRegistration = vi.fn().mockResolvedValue({ id: "registration" });
	const countRegistrations = vi.fn().mockResolvedValue(3);
	const updateMany = vi.fn().mockResolvedValue({ count: 1 });
	const enqueue = vi.fn().mockResolvedValue(undefined);
	const deliver = vi.fn().mockResolvedValue(undefined);
	const now = () => new Date("2026-08-13T00:00:01.000Z");
	const prisma = {
		webhookEvent: { findFirst, findMany, updateMany },
		encodingJob: { findFirst: findJob },
		liveChannelRun: { findFirst: findRun },
		webhookRegistration: {
			findFirst: findRegistration,
			count: countRegistrations,
		},
	} as unknown as AppPrismaClient;
	return {
		prisma,
		findFirst,
		findMany,
		findJob,
		findRun,
		findRegistration,
		countRegistrations,
		updateMany,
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
	});

	it("does not acknowledge failed processing or handle an unverified row", async () => {
		const deps = makeDeps();
		deps.deliver.mockRejectedValueOnce(new Error("consumer unavailable"));
		deps.findFirst.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
		const consume = createInboundConsumer(deps);
		await expect(consume("event-1")).rejects.toThrow("consumer unavailable");
		await consume("event-1");
		expect(deps.deliver).toHaveBeenCalledTimes(1);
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

it("requires all signed terminal registrations for the same VOD encoding and account", async () => {
	const deps = makeDeps();
	const confirmed = () =>
		hasVodTerminalRegistrations(deps.prisma, "job-1", ENC, "account-1");
	const stage = (age: number) => ({
		configuration: {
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
	deps.findRegistration.mockResolvedValueOnce(stage(500));
	expect(await confirmed()).toBe(true);
	expect(deps.findRegistration).toHaveBeenCalledWith({
		where: expect.objectContaining({
			scope: "j",
			status: "ACTIVE",
			kind: "encodingStatusChanged",
			encodingId: ENC,
			encodingJobId: "job-1",
			bitmovinAccountId: "account-1",
			lastDeliveryAt: { gte: expect.any(Date) },
		}),
		select: { configuration: true },
	});
	expect(deps.countRegistrations).toHaveBeenCalledExactlyOnceWith({
		where: {
			scope: "j",
			status: "ACTIVE",
			kind: { in: ["finished", "error", "transferError"] },
			encodingJobId: "job-1",
			encodingId: ENC,
			bitmovinAccountId: "account-1",
			providerWebhookId: { not: null },
			tokenHash: { not: null },
			keyId: { not: null },
		},
	});
	for (const unverified of [null, {}, stage(61_000), stage(-90_000)]) {
		deps.findRegistration.mockResolvedValueOnce(unverified);
		expect(await confirmed()).toBe(false);
	}
	deps.countRegistrations.mockResolvedValueOnce(2);
	expect(await confirmed()).toBe(false);
});
