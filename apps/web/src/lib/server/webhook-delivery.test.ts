import fc from "fast-check";
import { expect, it } from "vitest";
import {
	deliveryDifference,
	latencySummary,
	pollWithoutReceipt,
} from "@/lib/webhook-delivery";
import { projectDeliveries } from "./webhook-delivery";

const at = Date.UTC(2026, 11, 17, 8, 0, 0);
const resourceId = "a0000000-0000-4000-8000-000000000001";
const fields = {
	resourceId,
	webhookId: "owned",
	triggeredAt: new Date(at - 930).toISOString(),
};
const receipt = {
	id: "receipt",
	receivedAt: new Date(at - 30),
	processedAt: new Date(at - 10),
	encodingJobId: "job",
	liveChannelRunId: null,
	eventType: "ENCODING_FINISHED",
	receiverTokenHash: "receiver",
	fields,
};
const hook = {
	id: "example",
	kind: "finished",
	encodingId: resourceId,
	providerWebhookId: "owned",
	tokenHash: "receiver",
	createdAt: new Date(at - 2000),
	registeredAt: new Date(at - 1800),
	deletedAt: null,
	encodingJobId: "job",
	liveChannelRunId: null,
	configuration: {
		historyEpoch: "initial",
		historyStartedAt: new Date(at - 2000).toISOString(),
		providerHistory: {
			status: "complete",
			capturedAt: new Date(at).toISOString(),
			fired: 1,
			muted: 0,
			total: 1,
		},
	},
};
const wait = {
	jobId: "job",
	resource: resourceId,
	at: new Date(at - 20).toISOString(),
};
it("compares the three Live input alerts without dropping the two signed resolutions", () => {
	const run = { encodingJobId: null, liveChannelRunId: "run" };
	const input = {
		...hook,
		...run,
		kind: "liveInputStreamChanged",
		configuration: {
			...hook.configuration,
			providerHistory: {
				...hook.configuration.providerHistory,
				total: 5,
				fired: 3,
			},
		},
	};
	const rows = ["FIRED", "RESOLVED", "FIRED", "RESOLVED", "FIRED"].map(
		(state, i) => ({
			...receipt,
			...run,
			id: String(i),
			eventType: "LIVE_INPUT_STREAM_CHANGED",
			fields: {
				...fields,
				state,
				notificationId: fields.webhookId,
				encoding: { id: resourceId },
			},
		}),
	);
	const result = projectDeliveries(at, rows, [input], []);
	expect(result).toMatchObject({
		verified: 5,
		processed: 5,
		delivery: { n: 5 },
	});
	expect(result.recent).toHaveLength(5);
	const [comparison] = result.registrations;
	expect(comparison).toMatchObject({
		fired: 3,
		verified: 3,
		pollOnly: null,
	});
	expect(comparison && deliveryDifference(comparison)).toBe(0);
});
it("PBT keeps valid resolutions out of fired counts and the earliest completion receipt", () => {
	fc.assert(
		fc.property(
			fc.array(fc.constantFrom("FIRED", "RESOLVED"), { maxLength: 60 }),
			(states) => {
				const rows = states
					.map((state, i) => ({
						...receipt,
						id: String(i),
						fields: { ...fields, state },
						receivedAt: new Date(at - (state === "RESOLVED" ? 100 : 15)),
					}))
					.sort((a, b) => +b.receivedAt - +a.receivedAt);
				const r = projectDeliveries(at, rows, [hook], [wait]);
				expect(r.verified).toBe(states.length);
				expect(r.registrations[0]).toMatchObject({
					verified: states.filter((s) => s === "FIRED").length,
					pollOnly: true,
				});
			},
		),
		{ seed: 381004, numRuns: 250 },
	);
});
it("withholds conclusions for ambiguous resolutions or unknown states", () => {
	for (const patch of [
		{ state: "RESOLVED", encodingId: "contradictory" },
		{ state: "RESOLVED", notificationId: "contradictory" },
		{ state: "RESOLVED", webhookId: undefined },
		{ state: "RESOLVED", webhookId: " " },
		{ state: "RESOLVED", resourceId: "\t" },
		{ state: "FIRED", webhookId: "\t " },
		{ state: "UNRECOGNIZED" },
		{ state: null },
	]) {
		const row = { ...receipt, fields: { ...fields, ...patch } };
		expect(
			projectDeliveries(at, [receipt, row], [hook], [wait]).registrations[0],
		).toMatchObject({ verified: null, pollOnly: null });
	}
	expect(
		projectDeliveries(at, [], [{ ...hook, providerWebhookId: " " }], [wait])
			.registrations[0],
	).toMatchObject({ verified: null, pollOnly: null });
});
it("never counts a different resource, token, owner, event or provider hook on this subscription", () => {
	const foreign = [
		{ ...receipt, receiverTokenHash: "other" },
		{ ...receipt, encodingJobId: "other" },
		{ ...receipt, fields: { ...fields, webhookId: "someone else" } },
		{ ...receipt, fields: { ...fields, resourceId: "other" } },
		{ ...receipt, eventType: "ENCODING_ERROR" },
	];
	const project = (include: boolean) =>
		projectDeliveries(
			at,
			include ? [...foreign, receipt] : foreign,
			[hook],
			[wait],
		).registrations[0];
	expect(project(true)).toMatchObject({
		verified: 1,
		pollOnly: false,
		history: "complete",
	});
	expect(project(false)).toMatchObject({ verified: 0, pollOnly: true });
});
it("PBT discards cross-reset comparisons even after more receipts arrive", () => {
	fc.assert(
		fc.property(fc.nat(2000), (delta) => {
			const r = projectDeliveries(
				at,
				[receipt],
				[hook],
				[wait],
				+hook.createdAt + delta,
			).registrations[0];
			return r?.verified === null && r.pollOnly === null;
		}),
	);
	expect(
		projectDeliveries(
			at,
			[receipt],
			[
				{
					...hook,
					configuration: {
						...hook.configuration,
						historyEpoch: new Date(+hook.createdAt - 1).toISOString(),
					},
				},
			],
			[wait],
			+hook.createdAt - 1,
		).registrations[0]?.verified,
	).toBe(1);
});
it("withholds API-first for an untracked pre-upgrade removal, including after a retry succeeds", () => {
	for (const marker of [
		{},
		{ firstRemovalAttemptAt: new Date(at - 2).toISOString() },
	]) {
		const legacy = {
			...hook,
			note: "delete failed (ingressChanged)",
			configuration: marker,
		};
		expect(
			projectDeliveries(at, [], [legacy], [wait]).registrations[0],
		).toMatchObject({ verified: null, pollOnly: null });
	}
});
it("uses the fresh POST boundary for a reused row created in a legacy timezone", () => {
	const old = at - 25 * 3600_000;
	const inspect = (start: unknown, created: number, registered: number) => {
		const reused = {
			...hook,
			createdAt: new Date(created),
			registeredAt: new Date(registered),
			configuration: { ...hook.configuration, historyStartedAt: start },
		};
		return projectDeliveries(at, [], [reused], []).registrations[0]?.verified;
	};
	for (const value of [
		new Date(old).toISOString(),
		undefined,
		"bad",
		new Date(at + 1).toISOString(),
	])
		expect(inspect(value, old + 9 * 3600_000, old + 500)).toBeNull();
	expect(inspect(new Date(at - 1000).toISOString(), old, at - 500)).toBe(0);
});
it("requires the matching history epoch even if the registration clock is ahead", () => {
	const cutoff = +hook.createdAt - 2;
	for (const historyEpoch of [
		undefined,
		"initial",
		"invalid",
		new Date(cutoff - 1).toISOString(),
	]) {
		const retained = {
			...hook,
			configuration: { ...hook.configuration, historyEpoch },
		};
		expect(
			projectDeliveries(at, [], [retained], [wait], cutoff).registrations[0],
		).toMatchObject({ verified: null, pollOnly: null });
	}
});
it("bounds completion coverage at the first attempted removal even after a successful retry", () => {
	const inspect = (
		firstRemovalAttemptAt: unknown,
		deletedAt: Date | null = null,
	) =>
		projectDeliveries(
			at,
			[],
			[
				{
					...hook,
					deletedAt,
					configuration: { ...hook.configuration, firstRemovalAttemptAt },
				},
			],
			[wait],
		).registrations[0]?.pollOnly;
	for (const marker of [null, "bad", false, 42])
		expect(inspect(marker)).toBeNull();
	fc.assert(
		fc.property(fc.integer({ min: -200, max: 200 }), (delta) => {
			const marker = new Date(Date.parse(wait.at) + delta).toISOString();
			for (const deletion of [null, new Date(at - 1)]) {
				expect(inspect(marker, deletion)).toBe(delta > 0 ? true : null);
			}
			expect(inspect(marker, new Date(at - 100))).toBeNull();
		}),
	);
});
it("does not attribute an earlier completion to a replacement subscription", () => {
	for (const registeredAt of [null, new Date(at - 10), new Date(at + 1)]) {
		const rotated = { ...hook, registeredAt, tokenHash: "replacement" };
		expect(
			projectDeliveries(at, [receipt], [rotated], [wait]).registrations[0]
				?.pollOnly,
		).toBeNull();
	}
});
it("withholds counts for ambiguous identities, cut windows and incompatible waiting steps", () => {
	const inspect = (rows: Parameters<typeof projectDeliveries>[1]) =>
		projectDeliveries(at, rows, [hook], [wait]).registrations[0];
	expect(inspect([{ ...receipt, fields: { resourceId } }])).toMatchObject({
		verified: null,
		pollOnly: null,
	});
	expect(inspect(Array.from({ length: 501 }, () => receipt))).toMatchObject({
		verified: null,
		pollOnly: null,
	});
	expect(
		inspect([
			...Array.from({ length: 500 }, () => receipt),
			{ ...receipt, receivedAt: hook.createdAt },
		]),
	).toMatchObject({ verified: null, pollOnly: null });
	expect(
		projectDeliveries(
			at,
			[],
			[
				{
					...hook,
					configuration: {
						providerHistory: {
							...hook.configuration.providerHistory,
							muted: 2,
						},
					},
				},
			],
			[wait, wait],
		).registrations[0],
	).toMatchObject({
		history: "unavailable",
		fired: null,
		muted: null,
		pollOnly: null,
	});
	expect(
		projectDeliveries(
			at,
			[],
			[
				{
					...hook,
					configuration: {
						...hook.configuration,
						historyStartedAt: new Date(at - 86400001).toISOString(),
					},
				},
			],
			[],
		).registrations[0],
	).toMatchObject({ verified: null });
});
it("shows a partial page even when the provider omits totalCount", () => {
	const providerHistory = {
		...hook.configuration.providerHistory,
		status: "partial",
		total: null,
	};
	expect(
		projectDeliveries(
			at,
			[receipt],
			[
				{
					...hook,
					configuration: { ...hook.configuration, providerHistory },
				},
			],
			[wait],
		).registrations[0],
	).toMatchObject({ history: "partial", verified: 1, fired: 1 });
});
it("withholds contradictory provider counts on a lost deletion response", () => {
	const providerHistory = {
		...hook.configuration.providerHistory,
		conflicted: true,
	};
	const row = {
		...hook,
		configuration: { ...hook.configuration, providerHistory },
	};
	expect(
		projectDeliveries(at, [receipt], [row], [wait]).registrations[0],
	).toMatchObject({
		history: "unavailable",
		fired: null,
		muted: null,
		verified: 1,
	});
});
it("does not time a signed heartbeat until promotion and verified processing", () => {
	const early = {
		...receipt,
		eventType: "LIVE_ENCODING_HEARTBEAT",
		encodingJobId: null,
		processedAt: receipt.receivedAt,
	};
	const progress = [
		early,
		{ ...early, liveChannelRunId: "run" },
		{ ...early, liveChannelRunId: "run", processedAt: null },
		{ ...early, liveChannelRunId: "run", processedAt: receipt.processedAt },
	];
	const report = projectDeliveries(at, progress, [], []);
	expect(report).toMatchObject({
		verified: 4,
		processed: 1,
		processing: { n: 1, p50: 20 },
	});
	expect(report.recent.map((r) => r.processedAt)).toEqual([
		null,
		null,
		null,
		receipt.processedAt.toISOString(),
	]);
});
it("keeps partial samples out of success counts and invalid clocks out of percentiles", () => {
	const v = projectDeliveries(
		at,
		[
			receipt,
			{
				...receipt,
				fields: { triggeredAt: new Date(at + 1).toISOString() },
				eventType: "privileged_data",
				processedAt: new Date(at - 31),
			},
			{ ...receipt, fields: {}, processedAt: null },
		],
		[hook],
		[],
	);
	expect(v).toMatchObject({
		verified: 3,
		processed: 2,
		delivery: { n: 1, p50: 900, p99: 900 },
		processing: { n: 1, p95: 20 },
	});
	expect(v.recent[1]?.eventType).toBe("OTHER");
	expect(JSON.stringify(v)).not.toMatch(/receiver|privileged_data|owned/);
	expect(latencySummary([-1, Infinity, NaN])).toBeNull();
});
it("PBT nearest-rank percentiles are permutation-invariant and exclude inverted clocks", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: -1000, max: 20000 }), { maxLength: 120 }),
			(input) => {
				const sorted = input.filter((n) => n >= 0).sort((a, b) => a - b);
				const stats = latencySummary([...input].reverse());
				if (!sorted.length) return stats === null;
				return (
					stats?.n === sorted.length &&
					[50, 95, 99].every(
						(n, i) =>
							sorted[Math.floor((n * sorted.length - 1) / 100)] ===
							[stats.p50, stats.p95, stats.p99][i],
					)
				);
			},
		),
		{ numRuns: 500 },
	);
});
it("PBT a prior receipt never counts as an API-first observation", () => {
	fc.assert(
		fc.property(
			fc.nat(),
			fc.nat(),
			(ms, delta) =>
				pollWithoutReceipt(true, ms + delta, ms) === false &&
				pollWithoutReceipt(false, ms, null) === null &&
				pollWithoutReceipt(true, ms, ms + delta) === delta > 0,
		),
	);
});
