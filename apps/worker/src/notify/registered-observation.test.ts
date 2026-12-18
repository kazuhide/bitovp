import type { AppPrismaClient, WebhookEvent } from "@bitovp/db";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { recordProgressArrival } from "./progress-arrivals";
import { observeRegisteredDelivery } from "./registered-observation";

const receivedAt = new Date("2026-12-17T11:00:00Z");
function setup() {
	const reg = {
		id: "reg",
		status: "ACTIVE",
		providerWebhookId: "hook" as string | null,
		url: "https://receiver/current",
		deletedAt: new Date(0),
		claimedUntil: null as Date | null,
		bitmovinAccountId: "account",
		configuration: {} as Record<string, unknown>,
		lastDeliveryAt: receivedAt,
	};
	const query = vi.fn().mockResolvedValue([reg]);
	const update = vi.fn();
	const findFirst = vi.fn().mockResolvedValue({
		bitmovinEncodingId: "current",
		bitmovinAccountId: "account",
		stepLog: [],
		bitmovinAccount: { resourceScopeVersion: "version" },
	});
	const run = {
		liveChannelId: "channel",
		bitmovinEncodingId: "current",
		liveChannel: {
			bitmovinAccountId: "account",
			bitmovinAccount: { resourceScopeVersion: "version" },
		},
		stepLog: [] as unknown[],
	};
	const findRun = vi.fn().mockResolvedValue(run);
	const prisma = {
		$transaction: vi.fn((fn) =>
			fn({
				$queryRaw: query,
				webhookRegistration: { update },
				encodingJob: { findFirst },
				liveChannelRun: { findFirst: findRun },
			}),
		),
	} as unknown as AppPrismaClient;
	const act = (
		raw: Record<string, unknown> = {},
		over: Partial<WebhookEvent> = {},
	) =>
		observeRegisteredDelivery(prisma, {
			signatureValid: true,
			source: "bitmovin",
			organizationId: "organization",
			encodingJobId: "job",
			liveChannelRunId: null,
			receiverTokenHash: "token",
			receivedAt,
			raw: {
				eventType: "ENCODING_FINISHED",
				webhookId: "hook",
				resourceId: "current",
				...raw,
			},
			...over,
		} as WebhookEvent);
	return { reg, query, update, findFirst, act, run };
}

it("ignores unverified, inconsistent and orphan receipts before projecting a state", async () => {
	const { act, query, findFirst, update } = setup();
	for (const hints of [
		{ signatureValid: false },
		{ encodingJobId: null },
		{ liveChannelRunId: "other" },
		{ receiverTokenHash: null },
		{ source: "other" },
	])
		expect(await act({}, hints)).toBeNull();
	for (const invalid of [
		{ encodingId: "other" },
		{ state: "NOT_FIRED" },
		{ eventType: "LIVE_INPUT_STREAM_CHANGED" },
		{
			eventType: "ENCODING_STATUS_CHANGED",
			encodingStatus: { type: "Encoding", status: "RUNNING", progress: 67 },
		},
	])
		expect(await act(invalid)).toBeNull();
	expect(query).not.toHaveBeenCalled();
	expect(await act({ webhookId: "other" })).toBeNull();
	query.mockResolvedValueOnce([]);
	expect(await act()).toBeNull();
	expect(findFirst).not.toHaveBeenCalled();
	findFirst.mockResolvedValueOnce(null);
	expect(await act()).toBeNull();
	expect(update).not.toHaveBeenCalled();
});
it("retries a valid first delivery during registration, then accepts only the provider's matching ID", async () => {
	const { act, reg, update } = setup();
	reg.status = "SKIPPED";
	reg.providerWebhookId = null;
	await expect(act()).rejects.toThrow(
		"Awaiting webhook registration confirmation",
	);
	reg.status = "ACTIVE";
	reg.providerWebhookId = "hook";
	expect(await act()).toEqual({ encodingId: "current", vodTerminal: true });
	expect(update).toHaveBeenCalledExactlyOnceWith({
		where: { id: "reg" },
		data: { configuration: { deliveredKind: "finished" } },
	});
});
it.each([
	"FAILED",
	"DELETED",
])("retries the first receipt for an unresolved %s legacy rotation", async (status) => {
	const { reg, act, update } = setup();
	Object.assign(reg, {
		status,
		configuration: { createAttempted: true },
		providerWebhookId: "retired",
		claimedUntil: status === "DELETED" ? new Date(0) : null,
	});
	await expect(act()).rejects.toThrow(
		"Awaiting webhook registration confirmation",
	);
	expect(update).not.toHaveBeenCalled();
	Object.assign(reg, {
		status: "ACTIVE",
		providerWebhookId: "hook",
		claimedUntil: null,
	});
	expect(await act()).toEqual({ encodingId: "current", vodTerminal: true });
	expect(update).toHaveBeenCalledOnce();
});
it("replaces an unconfirmed legacy sibling timestamp when processing a delayed manifest receipt", async () => {
	const { reg, act, update } = setup();
	const newer = new Date(receivedAt.getTime() + 8000);
	reg.lastDeliveryAt = newer;
	const owner = { encodingJobId: null, liveChannelRunId: "run" };
	const manifest = { eventType: "LIVE_MANIFEST_READY" };
	await act(manifest, owner);
	expect(update).toHaveBeenCalledWith({
		where: { id: "reg" },
		data: {
			configuration: { deliveredKind: "liveManifestReady" },
			lastDeliveryAt: receivedAt,
		},
	});
	reg.configuration = { deliveredKind: "liveManifestReady" };
	update.mockClear();
	await act(manifest, owner);
	expect(update).not.toHaveBeenCalled();
});
it.each([
	"CREATE_ENCODING",
	"RESOLVE_AISA_LIVE_ENCODING",
])("ignores a Live subscription claimed under credentials newer than %s", async (kind) => {
	const { reg, act, run, update } = setup();
	reg.configuration = { resourceScopeVersion: "version" };
	run.stepLog.push({
		kind,
		status: "DONE",
		resourceId: "current",
		resourceAccount: { id: "account", version: "prior" },
	});
	expect(
		await act(
			{ eventType: "LIVE_INPUT_STREAM_CHANGED" },
			{ encodingJobId: null, liveChannelRunId: "run" },
		),
	).toBeNull();
	expect(update).not.toHaveBeenCalled();
});
it("retains the registration intent, ignores exact projections and sends only a minimal change hint", async () => {
	const { act, reg, query, update } = setup();
	const stage = {
		type: "Encoding",
		status: "RUNNING",
		progress: 68,
		observedAt: receivedAt.toISOString(),
	};
	reg.configuration = { createAttempted: true, stages: [stage] };
	const observed = {
		eventType: "ENCODING_STATUS_CHANGED",
		triggeredAt: stage.observedAt,
		encodingStatus: stage,
	};
	expect(await act(observed)).toBeNull();
	expect(update).not.toHaveBeenCalled();
	expect(query).toHaveBeenCalledTimes(1);
	expect(
		await act({ ...observed, encodingStatus: { ...stage, progress: 69 } }),
	).toBeNull();
	expect(update).toHaveBeenCalledExactlyOnceWith({
		where: { id: "reg" },
		data: {
			configuration: {
				createAttempted: true,
				stages: [{ ...stage, progress: 69 }],
			},
		},
	});
	expect(JSON.parse(query.mock.calls.at(-1)?.[1])).toEqual({
		organizationId: "organization",
		area: "vod",
	});
});

it("keeps completion over a trailing 100% sample and restores it as progress on a reordered restart", async () => {
	const { act, reg, update, query } = setup();
	update.mockImplementation(({ data }) =>
		Object.assign(reg, structuredClone(data)),
	);
	const submit = (type: string, status: string, progress: number, ns: string) =>
		act({
			eventType: "ENCODING_STATUS_CHANGED",
			triggeredAt: `2026-12-17T00:00:01.${ns}Z`,
			encodingStatus: { type, status, progress },
		});
	await submit("Analysis", "FINISHED", 100, "045");
	await submit("Encoding", "FINISHED", 100, "001");
	query.mockClear();
	await submit("Encoding", "RUNNING", 100, "018");
	expect(query).toHaveBeenCalledTimes(1);
	expect(reg.configuration.stages).toMatchObject([
		{ type: "Analysis", status: "FINISHED" },
		{ type: "Encoding", status: "FINISHED" },
	]);
	expect(reg.configuration.stageAlternates).toMatchObject([
		{ type: "Encoding", status: "RUNNING", progress: 100 },
	]);
	update.mockClear();
	await submit("Encoding", "RUNNING", 100, "018");
	expect(update).not.toHaveBeenCalled();
	query.mockClear();
	await submit("Encoding", "RUNNING", 0, "010");
	expect(query).toHaveBeenCalledTimes(2);
	expect(reg.configuration.stages).toMatchObject([
		{ type: "Analysis", status: "FINISHED" },
		{
			type: "Encoding",
			status: "RUNNING",
			progress: 100,
			observedAt: "2026-12-17T00:00:01.018Z",
		},
	]);
	await submit("Encoding", "RUNNING", 0, "022");
	expect(reg.configuration.stages).toMatchObject([
		{ type: "Analysis", status: "FINISHED" },
		{ type: "Encoding", status: "RUNNING", progress: 0 },
	]);
});

it("keeps the two most recent signed arrivals even across a retry or reordered consumption", async () => {
	const { act, reg, update } = setup();
	reg.configuration = { resourceScopeVersion: "version" };
	update.mockImplementation(({ data }) =>
		Object.assign(reg, structuredClone(data)),
	);
	const event = (
		id: string,
		offset: number,
		body: Record<string, unknown> = {},
	) =>
		act(
			{
				eventType: "ENCODING_STATUS_CHANGED",
				encodingStatus: { type: "Encoding", status: "RUNNING", progress: 42 },
				triggeredAt: new Date(+receivedAt + offset - 200).toISOString(),
				state: "FIRED",
				...body,
			},
			{ id, receivedAt: new Date(+receivedAt + offset) },
		);

	await event("newest", 5_000);
	await event("oldest", 1_000);
	await event("middle", 3_000);
	expect(reg.configuration.progressArrivals).toEqual([
		{
			id: "newest",
			observedMs: +receivedAt + 4_800,
			receivedMs: +receivedAt + 5_000,
			webhookId: "hook",
		},
		{
			id: "middle",
			observedMs: +receivedAt + 2_800,
			receivedMs: +receivedAt + 3_000,
			webhookId: "hook",
		},
	]);
	update.mockClear();
	await event("newest", 5_000);
	await event("oldest", 1_000);
	expect(update).not.toHaveBeenCalled();
	const previous = reg.configuration.progressArrivals;
	await event("wrong", 6_000, { webhookId: "other" });
	await event("ambiguous", 7_000, { notificationId: "other" });
	await event("unbound", 8_000, { webhookId: null });
	expect(reg.configuration.progressArrivals).toEqual(previous);
	reg.providerWebhookId = "replacement";
	await event("next", 9_000, { webhookId: "replacement" });
	expect(reg.configuration.progressArrivals).toEqual([
		{
			id: "next",
			observedMs: +receivedAt + 8_800,
			receivedMs: +receivedAt + 9_000,
			webhookId: "replacement",
		},
	]);
	await event("same-time", 9_000, { webhookId: "replacement" });
	expect(reg.configuration.progressArrivals).toHaveLength(2);
});

it("keeps exactly the two latest receipts across reordering, ties and redelivery", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 1, maxLength: 32 }),
			(times) => {
				const events = times.map((receivedMs, index) => ({
					id: String(index).padStart(2, "0"),
					webhookId: "hook",
					observedMs: index,
					receivedMs,
				}));
				let pair: unknown = null;
				for (const arrival of [...events, ...events.toReversed()]) {
					pair = recordProgressArrival(pair, arrival) ?? pair;
				}
				// Stable sorting retains the smallest IDs for equal timestamps.
				expect(pair).toEqual(
					events.toSorted((a, b) => b.receivedMs - a.receivedMs).slice(0, 2),
				);
			},
		),
		{ seed: 19987, numRuns: 400 },
	);
});
