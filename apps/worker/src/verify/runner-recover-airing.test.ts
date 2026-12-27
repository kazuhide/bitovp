import { LIVE_VERIFICATION_PATH, verificationKeyLabel } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { liveCleanupSeal } from "./live-cleanup-seal";
import { resolveLiveVerificationIntent } from "./runner";
import type { LiveRunnerDeps } from "./runner-live";

const verificationKey = "verify:run:live:LIVE_CHANNEL";
const requestSha256 = "a".repeat(64);
const target = {
	channelId: "channel",
	runId: "first",
	encodingId: "A",
	generation: 4,
};
const marker = {
	jobId: "channel",
	step: "encoding",
	name: "original",
	label: verificationKeyLabel(verificationKey),
	verificationKey,
	requestSha256,
	encodingId: "A",
};

function setup(restart = true) {
	let now = 0;
	const stepLog = [
		{
			step: marker.step,
			kind: "CREATE_ENCODING",
			payload: { name: marker.name },
			status: "RUNNING",
		},
	];
	const events: { eventType: string; details: unknown }[] = [];
	const lease = restart
		? {
				recoveryOwner: "lease",
				recoveryLeaseUntil: new Date("2090-01-01"),
				recoveryGeneration: 2,
			}
		: { recoveryOwner: null, recoveryLeaseUntil: null, recoveryGeneration: 1 };
	const parent = {
		...lease,
		bitmovinAccountId: "account",
		organizationId: "org",
		id: "v",
		runId: "run",
		status: restart ? "INCOMPLETE" : "RUNNING",
	};
	const row = {
		...lease,
		id: "intent",
		organizationId: "org",
		scenario: "live",
		kind: "LIVE_CHANNEL",
		verificationRunId: parent.id,
		verificationKey,
		requestSha256,
		localId: restart ? null : "channel",
		state: restart ? "SUBMITTED" : "CONFIRMED",
		cleanupState: "PENDING",
		providerId: null,
		providerIds: [],
		eventSeq: 0,
		events,
	};
	const first = {
		id: "first",
		seq: 1,
		bitmovinEncodingId: "A" as string | null,
		stepLog,
	};
	const channel = {
		id: "channel",
		organizationId: "org",
		bitmovinAccountId: "account",
		verificationKey,
		verificationRequestSha256: requestSha256,
		bitmovinEncodingId: "A" as string | null,
		stepLog,
		liveEffectFenceVersion: 4,
		runs: [first],
	};
	let locked = false;
	const locks: string[] = [];
	const readIntent = vi.fn(async () => row);
	const begin = vi.fn(async () => {});
	const commit = vi.fn(async () => {});
	const prisma = {
		$transaction: async (run: (tx: unknown) => Promise<unknown>) => {
			await begin();
			locked = true;
			try {
				const result = await run(prisma);
				await commit();
				return result;
			} finally {
				locked = false;
			}
		},
		$queryRaw: async (sql: TemplateStringsArray) => {
			expect(locked).toBe(true);
			const query = sql.join("");
			expect(query).toContain("FOR UPDATE");
			const table = query.match(/FROM "([a-zA-Z]+)"/)?.[1] ?? "";
			locks.push(table);
			return [
				table === "VerificationRun"
					? parent
					: table === "LiveChannel"
						? channel
						: table === "LiveChannelRun"
							? channel.runs[0]
							: row,
			];
		},
		liveChannel: { findUnique: async () => channel },
		verificationResourceIntent: {
			findUnique: readIntent,
			updateMany: async ({ data }: { data: object }) => {
				Object.assign(row, data, { eventSeq: row.eventSeq + 1 });
				return { count: 1 };
			},
		},
		verificationResourceIntentEvent: {
			create: async ({ data }: { data: (typeof events)[number] }) => {
				expect(locked).toBe(true);
				events.push(data);
			},
		},
	};
	const stops: {
		at: number;
		id: string;
		locked: boolean;
		bound: (typeof events)[number] | undefined;
	}[] = [];
	const stop = vi.fn(async (id: string) => {
		stops.push({ at: now, id, locked, bound: events[0] });
	});
	const actions: unknown[] = [];
	let status = "RUNNING";
	const api: LiveRunnerDeps["api"] = async (path, init) => {
		if (init?.method === "POST") {
			expect(path).toBe(LIVE_VERIFICATION_PATH);
			actions.push(init.body);
			status = "STOPPED";
			return { status: 202, json: {} };
		}
		if (path.startsWith("/api/feeder-sessions?"))
			return { status: 200, json: { items: [], total: 0, generation: "g" } };
		return {
			status: 200,
			json: {
				id: "channel",
				status,
				error: null,
				bitmovinEncodingId: channel.bitmovinEncodingId,
				currentRun: { ...channel.runs[0], status, error: null },
			},
		};
	};
	const identity = { ...marker };
	const provider = {
		ids: ["A"],
		identities: [identity],
		identityComplete: true,
		identityConflict: false,
		providerProofUncertain: false,
		requireGoneIds: [],
		sdk: {
			stopLiveEncoding: stop,
			getEncodingStatus: async () => ({ status: "FINISHED" }),
		},
		row: {
			status: "RUNNING",
			bitmovinEncodingId: "A" as string | null,
			verificationKey,
			verificationRequestSha256: requestSha256,
			firstRunId: "first",
			bitmovinAccountId: "account",
		},
	};
	type Loader = NonNullable<
		Parameters<typeof resolveLiveVerificationIntent>[3]["loadProviderContext"]
	>;
	const load = vi.fn(async () => provider);
	const resolve = (liveChannelRunId = "first") =>
		resolveLiveVerificationIntent(
			{ prisma: prisma as unknown as AppPrismaClient },
			api,
			"channel",
			{
				verificationKey,
				...(restart
					? { claim: { recoveryOwner: "lease", recoveryGeneration: 2 } }
					: {
							product: {
								cleanup: liveCleanupSeal({
									liveChannelRunId,
									channelId: "channel",
									channelStatus: undefined,
									channelError: undefined,
									feederListRead: false,
									feeders: [],
								}),
								stopFailures: ["UNKNOWN: no owned airing for channel channel"],
							},
						}),
				loadProviderContext: load as unknown as Loader,
				now: () => now,
				sleep: async (ms: number) => {
					now += ms;
				},
			},
		);
	return {
		now: () => now,
		readIntent,
		begin,
		commit,
		resolve,
		load,
		identity,
		stops,
		channel,
		first,
		provider,
		row,
		parent,
		stop,
		events,
		actions,
		locks,
	};
}
describe("recovering the first airing before LIVE_BOUND", () => {
	it.each([
		true,
		false,
	])("waits for the original marker before stopping the exact first airing (restart %s)", async (restart) => {
		const h = setup(restart);
		h.load
			.mockRejectedValueOnce(new Error("still provisioning"))
			.mockRejectedValueOnce(new Error("provider index delayed"));
		const closure = await h.resolve();
		expect(h.events).toHaveLength(1);
		expect(h.stops[0]).toMatchObject({
			locked: false,
			id: "A",
			bound: { eventType: "LIVE_BOUND", details: target },
		});
		expect(h.locks.slice(0, 4)).toEqual([
			"VerificationRun",
			"VerificationResourceIntent",
			"LiveChannel",
			"LiveChannelRun",
		]);
		expect(h.stop).toHaveBeenCalledWith("A");
		expect(h.actions).toEqual([
			{ action: "stop", verificationId: "intent", target },
		]);
		expect(closure.terminal).toBe(true);
	});
	it.each([
		"journal",
		"existing binding",
		"transaction",
		"lost commit reply",
		"journal during binding",
	])("recovers from a transient %s failure and stops only the durable target", async (issue) => {
		const h = setup();
		if (issue === "journal" || issue === "existing binding")
			h.readIntent.mockRejectedValueOnce(new Error("read timeout"));
		if (issue === "existing binding")
			h.events.push({ eventType: "LIVE_BOUND", details: target });
		if (issue === "transaction")
			h.begin.mockRejectedValueOnce(new Error("database unavailable"));
		if (issue === "lost commit reply")
			h.commit.mockRejectedValueOnce(
				new Error("connection reset after COMMIT"),
			);
		if (issue === "journal during binding")
			h.readIntent
				.mockResolvedValueOnce(h.row)
				.mockRejectedValueOnce(new Error("timeout"));
		const result = await h.resolve();
		expect(h.stop).toHaveBeenCalledWith("A");
		expect(h.stops.every((entry) => !entry.locked && entry.id === "A")).toBe(
			true,
		);
		expect(h.events).toHaveLength(1);
		expect(h.stops[0]?.bound).toMatchObject({
			eventType: "LIVE_BOUND",
			details: target,
		});
		expect(h.actions).toEqual([
			{ action: "stop", verificationId: "intent", target },
		]);
		expect(result.terminal).toBe(true);
		if (issue === "lost commit reply") expect(h.begin).toHaveBeenCalledTimes(1);
	});
	it.each([
		"throw",
		"incomplete",
		"late bind retry",
		"partial",
		"second",
		"lease lost",
	])("reconciles delivery during stabilization after the first minute (%s)", async (issue) => {
		const h = setup();
		if (issue === "late bind retry")
			h.begin.mockRejectedValueOnce(new Error("transient failure"));
		h.load.mockImplementation(async () => {
			if (h.now() < 65_000) {
				if (issue === "incomplete" || issue === "partial")
					return {
						...h.provider,
						identities: [],
						identityComplete: false,
						providerProofUncertain: issue === "partial",
					};
				throw new Error("index not ready");
			}
			if (issue === "second")
				h.channel.runs = [
					{ ...h.first, seq: 2, id: "other", bitmovinEncodingId: "B" },
				];
			if (issue === "lease lost") h.row.recoveryGeneration = 3;
			return h.provider;
		});
		const result = await h.resolve();
		if (issue === "second" || issue === "lease lost") {
			expect(h.stop).not.toHaveBeenCalled();
			expect(h.events).toEqual([]);
			expect(h.actions).toEqual([]);
			expect(result.terminal).toBe(false);
			return;
		}
		expect(h.stops[0]).toMatchObject({
			id: "A",
			bound: { eventType: "LIVE_BOUND", details: target },
		});
		expect(h.stops[0]?.at).toBeGreaterThanOrEqual(65_000);
		expect(h.stops[0]?.at).toBeLessThanOrEqual(80_000);
		expect(h.events).toHaveLength(1);
		expect(h.actions).toEqual([
			{ action: "stop", verificationId: "intent", target },
		]);
		expect(result.terminal).toBe(issue !== "partial");
	});
	it.each([
		"persistent",
		"changed lease",
		"conflicting event",
		"different airing",
	])("does not use a failed transaction as authority after %s", async (issue) => {
		const h = setup();
		h.begin.mockImplementationOnce(async () => {
			if (issue === "changed lease") h.row.recoveryGeneration++;
			if (issue === "different airing")
				h.channel.runs = [
					{ ...h.first, seq: 2, id: "second", bitmovinEncodingId: "B" },
				];
			if (issue === "conflicting event")
				h.events.push({
					eventType: "LIVE_BOUND",
					details: { ...target, runId: "second", encodingId: "B" },
				});
			throw new Error("uncertain result");
		});
		if (issue === "persistent")
			h.begin.mockRejectedValue(new Error("database down"));
		const result = await h.resolve();
		expect(h.stop).not.toHaveBeenCalled();
		expect(h.actions).toEqual([]);
		expect(result.terminal).toBe(false);
		expect(h.now()).toBeLessThanOrEqual(120_000);
	});
	it.each([
		"journal",
		"transaction",
		"different event",
	])("rechecks a single complete discovery after an ambiguous %s result", async (issue) => {
		const h = setup();
		h.load
			.mockResolvedValueOnce(h.provider)
			.mockRejectedValue(new Error("marker unavailable"));
		if (issue === "transaction")
			h.begin.mockRejectedValueOnce(new Error("connection closed"));
		else
			h.readIntent.mockImplementationOnce(async () => {
				if (issue === "different event")
					h.events.push({
						eventType: "LIVE_BOUND",
						details: { ...target, runId: "second", encodingId: "B" },
					});
				throw new Error("timeout");
			});
		const result = await h.resolve();
		expect(result.terminal).toBe(false);
		if (issue === "different event") {
			expect(h.stop).not.toHaveBeenCalled();
			expect(h.actions).toEqual([]);
		} else {
			expect(h.stops[0]).toMatchObject({
				id: "A",
				locked: false,
				bound: { eventType: "LIVE_BOUND", details: target },
			});
			expect(h.actions).toEqual([
				{ action: "stop", verificationId: "intent", target },
			]);
			expect(h.events).toHaveLength(1);
		}
	});
	it("stops an airing first proven at the deadline without claiming stability", async () => {
		const h = setup();
		h.load.mockImplementation(async () => {
			if (h.now() < 120_000) throw new Error("index not ready");
			return h.provider;
		});
		const result = await h.resolve();
		expect(h.stops[0]).toMatchObject({
			id: "A",
			at: 120_000,
			bound: { eventType: "LIVE_BOUND", details: target },
		});
		expect(result.terminal).toBe(false);
	});
	it.each([
		"committed",
		"not committed",
		"unreadable",
		"other intent",
		"other organization",
		"other scenario",
		"other channel",
		"other airing",
		"other encoding",
		"lost lease",
	])("reconciles a lost LIVE_BOUND reply at the discovery deadline (%s)", async (issue) => {
		const h = setup();
		h.load.mockImplementation(async () => {
			if (h.now() < 120_000) throw new Error("index not ready");
			return h.provider;
		});
		if (issue === "committed" || issue === "unreadable") {
			h.commit.mockImplementationOnce(async () => {
				if (issue === "unreadable")
					h.readIntent.mockRejectedValue(new Error("read timeout"));
				throw new Error("connection reset after COMMIT");
			});
		} else if (issue === "lost lease") {
			h.row.recoveryGeneration++;
		} else {
			h.begin.mockImplementationOnce(async () => {
				if (issue === "other intent") h.row.id = "another intent";
				if (issue === "other organization") h.row.organizationId = "other";
				if (issue === "other scenario") h.row.scenario = "other";
				if (issue !== "not committed")
					h.events.push({
						eventType: "LIVE_BOUND",
						details: {
							...target,
							...(issue === "other channel" && { channelId: "another" }),
							...(issue === "other airing" && { runId: "second" }),
							...(issue === "other encoding" && { encodingId: "B" }),
						},
					});
				throw new Error("uncertain transaction result");
			});
		}
		const result = await h.resolve();
		expect(h.begin).toHaveBeenCalledTimes(1);
		expect(result.terminal).toBe(false);
		if (issue === "committed") {
			expect(h.events).toHaveLength(1);
			expect(h.stops[0]).toMatchObject({
				id: "A",
				at: 120_000,
				locked: false,
				bound: { eventType: "LIVE_BOUND", details: target },
			});
			expect(h.stops.every((entry) => entry.id === "A" && !entry.locked)).toBe(
				true,
			);
			expect(h.actions).toEqual([
				{ action: "stop", verificationId: "intent", target },
			]);
		} else {
			expect(h.stop).not.toHaveBeenCalled();
			expect(h.actions).toEqual([]);
			expect(h.now()).toBe(120_000);
		}
	});
	it("stops the proven provider even if the worker died before either pointer was committed, retaining an unresolved closure", async () => {
		const h = setup();
		h.channel.bitmovinEncodingId =
			h.first.bitmovinEncodingId =
			h.provider.row.bitmovinEncodingId =
				null;
		const result = await h.resolve();
		expect(h.stop).toHaveBeenCalledWith("A");
		expect(result.terminal).toBe(false);
	});
	it.each([
		"unresolved",
		"teardown",
	])("permits a claimed %s intent, preserving its first binding on replay", async (mode) => {
		const h = setup();
		h.row.state = "TERMINAL";
		h.row.cleanupState = "UNRESOLVED";
		if (mode === "teardown")
			Object.assign(h.parent, {
				status: "RUNNING",
				recoveryOwner: null,
				recoveryLeaseUntil: null,
			});
		expect((await h.resolve()).terminal).toBe(true);
		await h.resolve();
		expect(h.events).toHaveLength(1);
		expect(h.stops.every((entry) => entry.id === "A")).toBe(true);
	});
	it("retains uncertainty from a prior partial scan when the exact marker later authorizes a stop", async () => {
		const h = setup();
		h.load.mockResolvedValueOnce({
			...h.provider,
			providerProofUncertain: true,
			identityComplete: false,
		});
		const closure = await h.resolve();
		expect(h.stop).toHaveBeenCalledWith("A");
		expect(closure.terminal).toBe(false);
		expect(closure.readback).toMatchObject({ providerProofUncertain: true });
	});
	it("never replaces a previously observed original airing", async () => {
		const h = setup(false);
		expect((await h.resolve("other")).terminal).toBe(false);
		expect(h.events).toEqual([]);
		expect(h.stop).not.toHaveBeenCalled();
		expect(h.actions).toEqual([]);
	});
	it.each([
		"second",
		"different ID",
		"other marker",
		"other step",
		"conflict",
		"other account",
		"lease",
		"parent",
		"sha",
		"key",
		"unconfirmed",
		"marker job",
		"marker name",
		"expired lease",
		"expired reservation",
		"reservation account",
		"other ID observed earlier",
	])("leaves %s unbound, with no provider or product stop", async (issue) => {
		const h = setup();
		if (issue === "marker job") h.identity.jobId = "other";
		if (issue === "marker name") h.identity.name = "other";
		if (issue === "expired lease") h.row.recoveryLeaseUntil = new Date(0);
		if (issue === "expired reservation")
			h.parent.recoveryLeaseUntil = new Date(0);
		if (issue === "reservation account") h.parent.bitmovinAccountId = "other";
		if (issue === "other ID observed earlier")
			h.load.mockResolvedValueOnce({
				...h.provider,
				ids: ["B"],
				identities: [],
				identityComplete: false,
			});
		if (issue === "second")
			h.channel.runs = [
				{ ...h.first, seq: 2, id: "second", bitmovinEncodingId: "B" },
			];
		if (issue === "different ID") h.first.bitmovinEncodingId = "B";
		if (issue === "other marker") h.identity.label = "other";
		if (issue === "other step") h.identity.step = "changed";
		if (issue === "conflict") h.provider.ids.push("B");
		if (issue === "other account") h.channel.bitmovinAccountId = "other";
		if (issue === "lease") h.row.recoveryGeneration++;
		if (issue === "parent") h.parent.status = "SEALED";
		if (issue === "sha") h.channel.verificationRequestSha256 = "b".repeat(64);
		if (issue === "key") h.row.verificationKey = "other";
		if (issue === "unconfirmed") h.provider.identityComplete = false;
		const result = await h.resolve();
		expect(h.stop).not.toHaveBeenCalled();
		expect(h.actions).toEqual([]);
		expect(h.events).toEqual([]);
		expect(result.terminal).toBe(false);
	});
});
