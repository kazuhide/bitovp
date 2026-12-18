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

const dash = "b0000000-0000-4000-8000-000000000001";
const hls = "b0000000-0000-4000-8000-000000000002";
const liveOwner = { encodingJobId: null, liveChannelRunId: "run" };
const liveHook = {
	...hook,
	...liveOwner,
	kind: "liveManifestReady",
	bitmovinAccountId: "account",
	configuration: { ...hook.configuration, resourceScopeVersion: "v1" },
};
const liveReceipt = {
	...receipt,
	...liveOwner,
	eventType: "LIVE_MANIFEST_READY",
	fields: { ...fields, state: "FIRED", manifest: { type: "DASH", id: dash } },
};
const liveSteps = [
	{
		kind: "START_LIVE_ENCODING",
		startedAt: new Date(at - 1000).toISOString(),
		finishedAt: new Date(at - 950).toISOString(),
		dispatched: true,
		encoding: resourceId,
		hls: [hls],
		dash: [dash],
	},
	{ kind: "CREATE_ENCODING", resourceId },
	{ kind: "CREATE_MANIFEST_DASH", resourceId: dash },
	{ kind: "CREATE_MANIFEST_HLS", resourceId: hls },
].map((s) => ({
	...s,
	runId: "run",
	account: "account",
	version: "v1",
	currentEncoding: resourceId,
}));

it("never compares direct Live receipts to state history, including old snapshots", () => {
	expect(
		deliveryDifference({
			kind: "liveManifestReady",
			history: "complete",
			capturedAt: new Date(at).toISOString(),
			fired: 0,
			muted: 0,
			verified: 2,
		}),
	).toBeNull();
	const data = projectDeliveries(
		at,
		[liveReceipt],
		[liveHook],
		[],
		0,
		liveSteps,
	);
	expect(data.registrations[0]).toMatchObject({
		history: "unavailable",
		fired: null,
		muted: null,
		pollOnly: null,
		verified: 1,
		direct: {
			complete: true,
			manifests: expect.arrayContaining([
				{
					id: dash,
					format: "DASH",
					expected: true,
					receivedAt: receipt.receivedAt.toISOString(),
					processedAt: receipt.processedAt.toISOString(),
				},
				{
					id: hls,
					format: "HLS",
					expected: true,
					receivedAt: null,
					processedAt: null,
				},
			]),
		},
	});
	expect(JSON.stringify(data)).not.toMatch(/receiver|owned|account|version/);
});
it("does not attribute a direct delivery to another resource, run, subscription or format", () => {
	for (const fieldsPatch of [
		{ manifestId: hls },
		{ manifest: { type: "HLS", id: dash } },
		{ manifest: { id: "untrusted" } },
		{ state: null },
		{ notificationId: "foreign" },
	]) {
		const e = {
			...liveReceipt,
			fields: { ...liveReceipt.fields, ...fieldsPatch },
		};
		const result = projectDeliveries(at, [e], [liveHook], [], 0, liveSteps)
			.registrations[0];
		expect(result?.direct?.complete).toBe(false);
		expect(result?.direct?.manifests.every((m) => !m.receivedAt)).toBe(true);
	}
	const rows = [
		{ ...liveReceipt, receiverTokenHash: "foreign" },
		{ ...liveReceipt, liveChannelRunId: "foreign" },
		...[
			{ resourceId: "foreign" },
			{ webhookId: "foreign" },
			{ state: "RESOLVED" },
		].map((p) => ({ ...liveReceipt, fields: { ...liveReceipt.fields, ...p } })),
	];
	expect(
		projectDeliveries(at, rows, [liveHook], [], 0, liveSteps).registrations[0],
	).toMatchObject({ verified: 0, direct: { complete: true } });
});
it("keeps positive receipts without inferring missing manifests after truncation, reset or a mismatched run plan", () => {
	for (const plan of [
		[],
		liveSteps.map((s) => ({ ...s, version: "other" })),
		liveSteps.map((s) => ({ ...s, currentEncoding: "other" })),
		liveSteps.map((s) => ({ ...s, account: "other" })),
		liveSteps.map((s) => ({ ...s, encoding: "other" })),
		liveSteps.map((s) => ({ ...s, hls: [dash] })),
		[...liveSteps, ...liveSteps],
	]) {
		expect(
			projectDeliveries(at, [liveReceipt], [liveHook], [], 0, plan)
				.registrations[0]?.direct,
		).toMatchObject({
			complete: false,
			manifests: [
				{
					id: dash,
					expected: false,
					receivedAt: receipt.receivedAt.toISOString(),
				},
			],
		});
	}
	for (const r of [
		projectDeliveries(at, [liveReceipt], [liveHook], [], at - 1500, liveSteps),
		projectDeliveries(
			at,
			[liveReceipt, ...Array(500).fill(receipt)],
			[liveHook],
			[],
			0,
			liveSteps,
		),
	]) {
		expect(r.registrations[0]).toMatchObject({
			verified: null,
			direct: {
				complete: false,
				manifests: expect.arrayContaining([
					expect.objectContaining({
						id: dash,
						receivedAt: receipt.receivedAt.toISOString(),
					}),
				]),
			},
		});
	}
});
it("PBT counts each direct manifest once independent of receipt order or multiplicity", () => {
	fc.assert(
		fc.property(
			fc.array(fc.boolean(), { minLength: 1, maxLength: 32 }),
			(kinds) => {
				const rows = kinds.map((isHls, i) => ({
					...liveReceipt,
					id: String(i),
					receivedAt: new Date(at - 40 + i),
					processedAt: null,
					fields: {
						...fields,
						manifest: { id: isHls ? hls : dash, type: isHls ? "HLS" : "DASH" },
					},
				}));
				const project = () =>
					projectDeliveries(at, rows, [liveHook], [], 0, liveSteps)
						.registrations[0];
				const first = project();
				expect(first?.direct?.complete).toBe(true);
				expect(first?.direct?.manifests).toHaveLength(2);
				expect(
					first?.direct?.manifests.filter((m) => m.receivedAt),
				).toHaveLength(new Set(kinds).size);
				rows.reverse();
				expect(project()).toEqual(first);
			},
		),
		{ seed: 30214, numRuns: 150 },
	);
});

it("never infers absence across a subscription rotation or an unknown Live start", () => {
	const previous = {
		...liveReceipt,
		receiverTokenHash: "retired",
		fields: { ...liveReceipt.fields, webhookId: "prior" },
	};
	const current = {
		...liveHook,
		registeredAt: new Date(at - 800),
		configuration: {
			...liveHook.configuration,
			historyStartedAt: new Date(at - 900).toISOString(),
		},
	};
	const projected = (
		h: Parameters<typeof projectDeliveries>[2][number],
		plan: Parameters<typeof projectDeliveries>[5] = liveSteps,
	) =>
		projectDeliveries(at, [previous], [h], [], 0, plan).registrations[0]
			?.direct;
	expect(projected(current)).toMatchObject({
		complete: false,
		manifests: expect.arrayContaining([
			expect.objectContaining({ id: dash, expected: true, receivedAt: null }),
		]),
	});
	for (const startedAt of [
		undefined,
		"not-a-date",
		new Date(at + 1).toISOString(),
		new Date(at - 1900).toISOString(),
	]) {
		expect(
			projected(
				liveHook,
				liveSteps.map((s) => ({ ...s, startedAt })),
			)?.complete,
		).toBe(false);
	}
	expect(
		projected({
			...liveHook,
			configuration: {
				...liveHook.configuration,
				firstRemovalAttemptAt: new Date(at - 1200).toISOString(),
			},
		})?.complete,
	).toBe(false);
	// Recovery writes the later retry time even if the original START
	// already succeeded under the retired subscription.
	for (const dispatched of [null, false, undefined]) {
		const retry = liveSteps.map((s) => ({
			...s,
			startedAt: new Date(at - 400).toISOString(),
			finishedAt: new Date(at - 350).toISOString(),
			dispatched,
		}));
		expect(projected(current, retry)?.complete).toBe(false);
	}
	// The Worker records startedAt before it calls the SDK. A lost
	// DELETE response can leave the old subscription in the database.
	for (const deleted of [978, 950, 920, 10]) {
		const removing = {
			...liveHook,
			configuration: {
				...liveHook.configuration,
				firstRemovalAttemptAt: new Date(at - deleted).toISOString(),
			},
		};
		expect(projected(removing)?.complete).toBe(false);
	}
	for (const finishedAt of [
		undefined,
		"not-a-date",
		new Date(at - 1100).toISOString(),
		new Date(at + 1000).toISOString(),
	]) {
		expect(
			projected(
				liveHook,
				liveSteps.map((s) => ({ ...s, finishedAt })),
			)?.complete,
		).toBe(false);
	}
	expect(projected(liveHook)?.complete).toBe(true);
});

it("PBT requires a continuously covered Live run including the actual START request", () => {
	const age = fc.integer({ min: 40, max: 1950 });
	fc.assert(
		fc.property(
			age,
			age,
			age,
			age,
			fc.boolean(),
			(registration, start, terminal, removal, dispatched) => {
				const h = {
					...liveHook,
					registeredAt: new Date(at - registration),
					configuration: {
						...liveHook.configuration,
						firstRemovalAttemptAt: new Date(at - removal).toISOString(),
					},
				};
				const plan = liveSteps.map((s) => ({
					...s,
					startedAt: new Date(at - start).toISOString(),
					finishedAt: new Date(at - start + 20).toISOString(),
					providerTerminalAt: new Date(at - terminal),
					dispatched,
				}));
				const direct = projectDeliveries(at, [liveReceipt], [h], [], 0, plan)
					.registrations[0]?.direct;
				expect(direct?.complete).toBe(
					dispatched &&
						registration >= start &&
						start - 20 >= terminal &&
						terminal > removal,
				);
				expect(direct?.manifests.find((m) => m.id === dash)?.receivedAt).toBe(
					liveReceipt.receivedAt.toISOString(),
				);
			},
		),
		{ seed: 30215, numRuns: 1000 },
	);
});
