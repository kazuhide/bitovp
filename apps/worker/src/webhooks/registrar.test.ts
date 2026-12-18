import { randomBytes } from "node:crypto";
import {
	AesGcmCipher,
	deriveWebhookKey,
	HEARTBEAT_EVENT_RETENTION_MS,
	HEARTBEAT_WEBHOOK_KIND,
	hashWebhookToken,
	heartbeatRegistrationKey,
	INGRESS_SETTING_KEY,
	REGISTRATION_TOMBSTONE_TTL_MS,
	tokenFromReceiverUrl,
	WEBHOOK_RECONCILE_REQUEST_KEY,
	WEBHOOK_REGISTRATION_KINDS,
	webhookKeyId,
} from "@bitovp/core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { readPrismaSchema } from "../../../../packages/db/scripts/prisma-schema";
import { unavailableHistory } from "./provider-history";
import {
	createWebhookRegistrar,
	REGISTRABLE_JOB_STATUSES,
	type RegistrarProviderApi,
	TERMINAL_JOB_STATUSES,
} from "./registrar";
import { fakeDb } from "./registrar-test-db";

const resetResult = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	recordResetCleanupWebhookResult: resetResult,
}));

/**
 * WP-G G-2 registrar — the reconciler's contract, driven over an in-memory
 * Prisma double that honours the exact query shapes the registrar uses
 * (equality, `in`, `not: null`, `lte`/`lt`, `OR`, one nested relation
 * filter, the `encodingId_kind` upsert and the CAS updateMany). A fake that
 * ignored `where` would pass a registrar that double-registers; this one
 * does not.
 */

type Row = Record<string, unknown>;
const VOD_KINDS = [
	"finished",
	"error",
	"transferError",
	"encodingStatusChanged",
];

const T0 = new Date("2026-09-02T09:00:00.000Z");
const MASTER = "registrar-test-master";
const RESET_KEY = "webhooks.historyResetAt";
const AMBIGUOUS_ZONE_WINDOW = 48 * 60 * 60_000;
const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNT_B = "00000000-0000-4000-8000-0000000000b2";

function ingress(base: string | null) {
	return {
		v: 1,
		mode: "quick-tunnel",
		current: base
			? {
					baseUrl: base,
					source: "cloudflared-quicktunnel",
					observedAt: T0.toISOString(),
				}
			: null,
		checkedAt: T0.toISOString(),
		...(base ? {} : { reason: "sidecar down" }),
	};
}

function fakeProvider() {
	const created: {
		encodingId: string;
		kind: string;
		url: string;
		key: string;
	}[] = [];
	const removed: { encodingId: string; kind: string; webhookId: string }[] = [];
	let nextId = 0;
	const failCreate = new Set<string>();
	const lostCreate = new Set<string>();
	const failRemove = new Set<string>();
	const createHeartbeat = vi.fn(async () => ({
		id: "forbidden-account-create",
	}));
	const api: RegistrarProviderApi & {
		createHeartbeat: typeof createHeartbeat;
	} = {
		resourceScopeVersion: "one",
		resourceScopeSince: new Date(0),
		findOwned: vi.fn(async () => []),
		readNotificationHistory: vi.fn(async () => unavailableHistory),
		getHeartbeatEncodingVersion: vi.fn(async () => ({
			requested: null,
			resolved: null,
		})),
		listEncodingHeartbeats: vi.fn(async () => []),
		getEncodingHeartbeatCustomData: vi.fn(async () => ({})),
		createEncodingHeartbeat: vi.fn(async () => ({ id: "per-hb" })),
		removeEncodingHeartbeat: vi.fn(async () => {}),
		async create(encodingId, kind, payload) {
			if (failCreate.has(`${encodingId}/${kind}`)) {
				throw Object.assign(new Error("provider refused"), {
					httpStatusCode: 429,
				});
			}
			if (lostCreate.has(`${encodingId}/${kind}`))
				throw new Error("response lost");
			created.push({
				encodingId,
				kind,
				url: payload.url,
				key: payload.signature.key,
			});
			nextId += 1;
			return { id: `wh-${nextId}` };
		},
		async remove(encodingId, kind, webhookId) {
			if (failRemove.has(webhookId)) {
				throw new Error("provider 500");
			}
			removed.push({ encodingId, kind, webhookId });
		},
		createHeartbeat,
		async removeHeartbeat(webhookId) {
			if (failRemove.has(webhookId)) throw new Error("provider 500");
			removedHeartbeats.push(webhookId);
		},
	};
	const heartbeats = createHeartbeat.mock.calls;
	const removedHeartbeats: string[] = [];
	return {
		api,
		created,
		removed,
		failCreate,
		lostCreate,
		failRemove,
		heartbeats,
		removedHeartbeats,
	};
}

function harness(
	base: string | null = "https://a.trycloudflare.com",
	heartbeat?: { intervalS: number; idleMs: number },
) {
	const db = fakeDb();
	db.settings.set(INGRESS_SETTING_KEY, ingress(base));
	const provider = fakeProvider();
	const providerFor = vi.fn(async (_accountId: string) => provider.api);
	let clock = T0.getTime();
	const log = vi.fn();
	let hb: { intervalS: number; idleMs: number } | null = heartbeat ?? null;
	const registrar = createWebhookRegistrar({
		prisma: db.prisma,
		cipher: new AesGcmCipher(randomBytes(32)),
		envSecret: MASTER,
		providerFor,
		now: () => new Date(clock),
		log,
		heartbeat: async () => hb,
	});
	const advance = (ms: number) => {
		clock += ms;
	};
	const setIngress = (b: string | null) =>
		db.settings.set(INGRESS_SETTING_KEY, ingress(b));
	const setHeartbeat = (cfg: { intervalS: number; idleMs: number } | null) => {
		hb = cfg;
	};
	return {
		db,
		provider,
		providerFor,
		registrar,
		advance,
		setIngress,
		setHeartbeat,
		log,
	};
}

function job(
	db: ReturnType<typeof fakeDb>,
	id: string,
	encodingId: string | null,
	status: string,
	account = ACCOUNT,
) {
	db.jobs.push({
		createdAt: T0,
		id,
		bitmovinEncodingId: encodingId,
		bitmovinAccountId: account,
		bitmovinAccount: { resourceScopeVersion: "one" },
		status,
	});
}

describe("tenant history epoch at subscription creation", () => {
	it.each([
		{ reason: "unset", value: undefined, expected: "initial" },
		{ reason: "reset", value: T0.toISOString(), expected: T0.toISOString() },
		{ reason: "reserved", value: "initial", expected: undefined },
		{ reason: "null", value: null, expected: undefined },
		{
			reason: "timezone-less",
			value: "2026-09-02T09:00:00",
			expected: undefined,
		},
		{
			reason: "invalid date",
			value: "2026-02-30T09:00:00.000Z",
			expected: undefined,
		},
		{ reason: "error", value: undefined, expected: undefined },
	])("reads once per fresh sweep and never blocks registration ($reason)", async ({
		reason,
		value,
		expected,
	}) => {
		const h = harness(null);
		job(h.db, "job", "enc", "RUNNING");
		if (value !== undefined) h.db.settings.set(RESET_KEY, value);
		const settings = h.db.prisma.appSetting as unknown as {
			findUnique(args: { where: { key: string } }): Promise<unknown>;
		};
		const find = settings.findUnique;
		let reads = 0;
		settings.findUnique = async (args) => {
			if (args.where.key === RESET_KEY) {
				reads++;
				if (reason === "error") throw new Error("fixture unavailable");
			}
			return find(args);
		};
		await h.registrar.tick();
		expect(reads).toBe(0);
		h.setIngress("https://a.trycloudflare.com");
		const create = h.provider.api.create;
		const before: unknown[] = [];
		h.provider.api.create = async (...args) => {
			const row = h.db.registrations.find((r) => r.kind === args[1]);
			before.push((row?.configuration as Row).historyEpoch);
			h.db.settings.set(RESET_KEY, new Date(+T0 + 3_000).toISOString());
			return create(...args);
		};
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(before).toEqual(VOD_KINDS.map(() => expected));
		expect(h.provider.created).toHaveLength(4);
		expect(reads).toBe(1);
		await h.registrar.tick();
		expect(reads).toBe(1);
		for (const row of h.db.registrations) {
			expect(row.createdAt).toEqual(T0);
			expect((row.configuration as Row).historyEpoch).toBe(expected);
			if (expected === undefined) {
				expect(row.configuration).not.toHaveProperty("historyEpoch");
				expect(row.configuration).not.toHaveProperty("historyStartedAt");
			}
		}
	});
	it("starts coverage before each fresh POST on a skipped row with a Tokyo-local creation time", async () => {
		const h = harness(null);
		job(h.db, "job", "enc", "RUNNING");
		await h.registrar.tick();
		const legacyTime = new Date(+T0 + 9 * 60 * 60_000);
		for (const row of h.db.registrations) row.createdAt = legacyTime;
		h.advance(3_000);
		h.setIngress("https://a.trycloudflare.com");
		const before: unknown[] = [];
		const create = h.provider.api.create;
		h.provider.api.create = async (...args) => {
			const row = h.db.registrations.find((r) => r.kind === args[1]);
			before.push((row?.configuration as Row).historyStartedAt);
			h.advance(500);
			return create(...args);
		};
		await h.registrar.tick();
		expect(before).toEqual(
			VOD_KINDS.map((_, i) => new Date(+T0 + 3_000 + i * 500).toISOString()),
		);
		for (const [i, row] of h.db.registrations.entries()) {
			expect(row).toMatchObject({
				createdAt: legacyTime,
				configuration: { historyEpoch: "initial", historyStartedAt: before[i] },
				registeredAt: new Date(+T0 + 3_500 + i * 500),
			});
		}
	});
	it.each([
		true,
		false,
	])("retains the original epoch through recovery and never stamps a legacy intent (terminal=%s)", async (terminal) => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		h.provider.lostCreate.add("enc/finished");
		h.provider.lostCreate.add("enc/error");
		h.db.settings.set(RESET_KEY, T0.toISOString());
		await h.registrar.tick();
		const legacy = h.db.registrations.find((r) => r.kind === "error") as Row;
		const pending = h.db.registrations.find(
			(r) => r.kind === "finished",
		) as Row;
		legacy.configuration = {
			createAttempted: true,
			resourceScopeVersion: "one",
		};
		h.advance(61_000);
		h.db.settings.set(RESET_KEY, new Date(+T0 + 50_000).toISOString());
		if (terminal) (h.db.jobs[0] as Row).status = "FINISHED";
		vi.mocked(h.provider.api.findOwned).mockImplementation(
			async (_id, kind) => [`restored-${kind}`],
		);
		await h.registrar.tick();
		expect(legacy.providerWebhookId).toBe("restored-error");
		expect(legacy.configuration).not.toHaveProperty("historyEpoch");
		expect(legacy.configuration).not.toHaveProperty("historyStartedAt");
		expect(pending).toMatchObject({
			providerWebhookId: "restored-finished",
			configuration: {
				historyEpoch: T0.toISOString(),
				historyStartedAt: T0.toISOString(),
			},
		});
	});
	it("reads the current epoch again only for a new POST after a refusal", async () => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		h.provider.failCreate.add("enc/error");
		await h.registrar.tick();
		h.provider.failCreate.clear();
		h.db.settings.set(RESET_KEY, T0.toISOString());
		h.advance(61_000);
		await h.registrar.tick();
		for (const row of h.db.registrations)
			expect(row.configuration).toMatchObject({
				historyEpoch: row.kind === "error" ? T0.toISOString() : "initial",
			});
	});
});

describe("webhook registrar — register on start", () => {
	it.each([
		-AMBIGUOUS_ZONE_WINDOW - 1,
		-AMBIGUOUS_ZONE_WINDOW,
		-9 * 60 * 60_000,
		-1,
		0,
		1,
		null,
	])("only retires an unstamped orphan under a continuous provider scope (since=%s)", async (delta) => {
		const h = harness();
		job(h.db, "job", "enc-old", "RUNNING");
		await h.registrar.tick();
		for (const row of h.db.registrations) {
			Object.assign(row, {
				createdAt: T0,
				encodingJobId: null,
				configuration: { createAttempted: true },
			});
		}
		h.provider.api.resourceScopeSince =
			delta === null ? undefined : new Date(T0.getTime() + delta);
		await h.registrar.tick();
		expect(h.provider.removed).toHaveLength(
			delta === -AMBIGUOUS_ZONE_WINDOW - 1 ? 4 : 0,
		);
		expect(
			h.db.registrations.every(
				(r) =>
					r.note ===
					(delta === -AMBIGUOUS_ZONE_WINDOW - 1
						? "orphan"
						: "provider: account scope changed"),
			),
		).toBe(true);
	});
	describe.each(["VOD", "Live"])("legacy %s owner", (type) => {
		it.each([
			"new",
			"skipped",
			"refused",
			"deleted",
		])("does not create or stamp a %s hook for an unstamped resource under a replacement tenant", async (state) => {
			const h = harness(null);
			const live = type === "Live";
			const origin = T0;
			if (live) {
				h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
				h.db.runs.push({
					id: "run",
					createdAt: origin,
					liveChannelId: "channel",
					bitmovinEncodingId: "enc",
					status: "RUNNING",
				});
			} else {
				job(h.db, "job", "enc", "RUNNING");
				(h.db.jobs[0] as Row).createdAt = origin;
			}
			if (state !== "new") {
				await h.registrar.tick();
				for (const r of h.db.registrations) {
					r.createdAt = new Date(+origin + 2_000);
					if (state === "refused" || state === "deleted") {
						r.status = state === "refused" ? "FAILED" : "DELETED";
						r.configuration = {
							createAttempted: false,
							resourceScopeVersion: "one",
						};
					}
				}
			}
			h.setIngress("https://a.trycloudflare.com");
			const account = (live ? h.db.channels : h.db.jobs)[0] as Row;
			account.bitmovinAccount = { resourceScopeVersion: "replacement" };
			h.provider.api.resourceScopeVersion = "replacement";
			// Scope predates the registration row, but not the job/run. A conflicting
			// prior intent is authoritative even if the fallback time would fit.
			h.provider.api.resourceScopeSince = new Date(
				state === "refused" || state === "deleted" ? 0 : +origin + 1_500,
			);
			await h.registrar.registerFor(
				live ? { liveChannelRunId: "run" } : { encodingJobId: "job" },
			);
			h.advance(61_000);
			await h.registrar.tick();
			expect(h.provider.created).toEqual([]);
			expect(h.provider.api.findOwned).not.toHaveBeenCalled();
			for (const r of h.db.registrations) {
				expect(r.url).toBeNull();
				expect((r.configuration as Row | null)?.resourceScopeVersion).toBe(
					state === "refused" || state === "deleted" ? "one" : undefined,
				);
			}
		});
		async function linked() {
			const h = harness();
			const live = type === "Live";
			if (live) {
				h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
				h.db.runs.push({
					createdAt: T0,
					id: "run",
					liveChannelId: "channel",
					bitmovinEncodingId: "enc",
					status: "RUNNING",
				});
			} else {
				job(h.db, "job", "enc", "RUNNING");
			}
			await h.registrar.tick();
			const owner = (live ? h.db.runs : h.db.jobs)[0] as Row;
			const account = (live ? h.db.channels[0] : owner) as Row;
			for (const row of h.db.registrations) {
				row.createdAt = T0;
				row.configuration = { createAttempted: true };
			}
			// One lost CREATE response. The others have confirmed IDs.
			Object.assign(h.db.registrations[0] as Row, {
				providerWebhookId: null,
				status: "FAILED",
			});
			vi.mocked(h.provider.api.findOwned).mockResolvedValue(["recovered"]);
			return { ...h, owner, account, terminal: live ? "STOPPED" : "FINISHED" };
		}
		it.each([
			-AMBIGUOUS_ZONE_WINDOW - 1,
			-AMBIGUOUS_ZONE_WINDOW,
			-9 * 60 * 60_000,
			-1,
			0,
			1,
			null,
		])("requires continuous scope before lookup, history or deletion without either stamp (since=%s)", async (delta) => {
			const h = await linked();
			h.owner.status = h.terminal;
			const api = h.provider.api;
			api.resourceScopeSince =
				delta === null ? undefined : new Date(T0.getTime() + delta);
			if (delta !== -AMBIGUOUS_ZONE_WINDOW - 1) {
				h.account.bitmovinAccount = { resourceScopeVersion: "replacement" };
				api.resourceScopeVersion = "replacement";
			}
			await h.registrar.tick();
			const allowed = delta === -AMBIGUOUS_ZONE_WINDOW - 1;
			const count = allowed ? h.db.registrations.length : 0;
			expect(api.findOwned).toHaveBeenCalledTimes(allowed ? 1 : 0);
			expect(api.readNotificationHistory).toHaveBeenCalledTimes(
				allowed
					? h.db.registrations.filter((r) => r.kind !== "liveManifestReady")
							.length
					: 0,
			);
			expect(h.provider.removed).toHaveLength(count);
			for (const row of h.db.registrations)
				expect(row).toMatchObject(
					allowed
						? { status: "DELETED" }
						: { status: "FAILED", note: "provider: account scope changed" },
				);
		});
		it.each([
			false,
			true,
		])("rejects an unstamped lookup when tenant continuity starts at the owner date but before registration (terminal=%s)", async (terminal) => {
			const h = await linked();
			h.owner.createdAt = new Date(+T0 - 10_000);
			if (terminal) h.owner.status = h.terminal;
			h.provider.api.resourceScopeSince = h.owner.createdAt as Date;
			await h.registrar.tick();
			expect(h.provider.api.findOwned).not.toHaveBeenCalled();
			expect(h.provider.api.readNotificationHistory).not.toHaveBeenCalled();
			expect(h.provider.removed).toEqual([]);
		});
		it("accepts a journal stamp alone when the credential has no scope date", async () => {
			const h = await linked();
			h.owner.status = h.terminal;
			h.owner.stepLog = [
				{
					kind: "CREATE_ENCODING",
					status: "DONE",
					resourceId: "enc",
					resourceAccount: { id: ACCOUNT, version: "one" },
				},
			];
			h.provider.api.resourceScopeSince = undefined;
			await h.registrar.tick();
			expect(h.provider.api.findOwned).toHaveBeenCalledOnce();
			expect(h.provider.api.readNotificationHistory).toHaveBeenCalledTimes(
				h.db.registrations.filter((r) => r.kind !== "liveManifestReady").length,
			);
			const direct = h.db.registrations.find(
				(r) => r.kind === "liveManifestReady",
			);
			if (type === "Live") {
				expect(direct?.status).toBe("DELETED");
				expect(direct?.configuration).not.toHaveProperty("providerHistory");
				expect(h.provider.api.readNotificationHistory).not.toHaveBeenCalledWith(
					"enc",
					direct?.providerWebhookId,
					expect.anything(),
				);
			}
			expect(h.provider.removed).toHaveLength(h.db.registrations.length);
		});
		it("cannot adopt a lost CREATE under a replacement scope while the owner is still running", async () => {
			const h = await linked();
			h.account.bitmovinAccount = { resourceScopeVersion: "replacement" };
			h.provider.api.resourceScopeVersion = "replacement";
			h.provider.api.resourceScopeSince = new Date(T0.getTime() + 1);
			await h.registrar.tick();
			expect(h.provider.api.findOwned).not.toHaveBeenCalled();
			expect(h.db.registrations[0]).toMatchObject({
				status: "FAILED",
				providerWebhookId: null,
				configuration: { createAttempted: true },
			});
		});
	});
	it.each([
		"create",
		"recovery",
	])("dates registration at confirmation of %s even when the sweep began earlier", async (operation) => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		const confirm = () => {
			h.advance(2500);
			return "late";
		};
		if (operation === "recovery") {
			h.provider.lostCreate.add("enc/finished");
			await h.registrar.tick();
			h.advance(61_000);
			vi.mocked(h.provider.api.findOwned).mockImplementationOnce(async () => [
				confirm(),
			]);
		} else {
			vi.spyOn(h.provider.api, "create").mockImplementationOnce(async () => ({
				id: confirm(),
			}));
		}
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.providerWebhookId === "late");
		expect(row?.registeredAt).toEqual(
			new Date(T0.getTime() + (operation === "recovery" ? 61_000 : 0) + 2500),
		);
	});
	it.each([
		"FAILED",
		"DELETED",
	])("checks resource ownership before a new POST even if the %s hook's intent matches", async (status) => {
		const h = harness(null);
		job(h.db, "job", "enc", "RUNNING");
		await h.registrar.tick();
		for (const r of h.db.registrations) {
			r.status = status;
			r.createdAt = new Date(+T0 + 2_000);
			r.configuration = { createAttempted: false, resourceScopeVersion: "one" };
		}
		// A legacy worker could stamp the current credential before a refusal.
		h.provider.api.resourceScopeSince = new Date(+T0 + 1_000);
		h.setIngress("https://a.trycloudflare.com");
		await h.registrar.tick();
		expect(h.provider.created).toEqual([]);
	});
	it("does not stamp a replacement credential when scope changes after candidate selection", async () => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		h.provider.api.resourceScopeVersion = "other";
		await h.registrar.tick();
		expect(h.provider.created).toEqual([]);
		for (const r of h.db.registrations) {
			expect(r.configuration ?? null).toBeNull();
			expect(r.url).toBeNull();
		}
	});
	it("requires continuity for a new unstamped hook but admits an exact resource stamp", async () => {
		const h = harness();
		job(h.db, "stamped", "enc", "RUNNING");
		job(h.db, "unstamped", "unproven", "RUNNING");
		(h.db.jobs[0] as Row).stepLog = [
			{
				kind: "CREATE_ENCODING",
				status: "DONE",
				resourceId: "enc",
				resourceAccount: { id: ACCOUNT, version: "one" },
			},
		];
		h.provider.api.resourceScopeSince = undefined;
		await h.registrar.tick();
		expect(h.provider.created.map((c) => c.encodingId)).toEqual(
			VOD_KINDS.map(() => "enc"),
		);
	});
	it("retains a confirmed legacy recovery ID after losing the DELETE response", async () => {
		const h = harness();
		const id = "ac711b73-820f-4144-94a4-e3be437630da";
		job(h.db, "job", id, "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		Object.assign(row, {
			status: "FAILED",
			providerWebhookId: "confirmed",
			configuration: { createAttempted: true },
			deletedAt: null,
			note: "delete failed (terminal)",
		});
		(h.db.jobs[0] as Row).status = "FINISHED";
		await h.registrar.tick();
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(
			h.provider.removed
				.filter((x) => x.kind === "finished")
				.map((x) => x.webhookId),
		).toEqual(["confirmed"]);
		expect(row.status).toBe("DELETED");
	});
	it.each([
		"ACTIVE",
		"FAILED",
	])("does not remove or recover a legacy %s hook after a credential rotation predating owner lookup", async (status) => {
		const encId = "ac711b73-820f-4144-94a4-e3be437630da";
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		Object.assign(row, {
			status,
			configuration: { createAttempted: true },
			providerWebhookId: "old",
		});
		Object.assign(h.db.jobs[0] as Row, {
			status: "FINISHED",
			stepLog: [
				{
					kind: "CREATE_ENCODING",
					resourceId: encId,
					status: "DONE",
					resourceAccount: { id: ACCOUNT, version: "prior" },
				},
			],
		});
		await h.registrar.tick();
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(h.provider.removed).toEqual([]);
		expect(row.note).toBe("provider: account scope changed");
	});
	it.each([
		false,
		true,
	])("does not resurrect a reset registration after late CREATE (failure=%s)", async (failure) => {
		const h = harness();
		job(h.db, "job-reset", "encoding-reset", "RUNNING");
		let oldId: unknown;
		let observedAttempt: Row | undefined;
		const original = h.provider.api.create;
		h.provider.api.create = async (encodingId, kind, payload) => {
			if (!oldId) {
				const row = h.db.registrations.find((entry) => entry.kind === kind);
				oldId = row?.id;
				observedAttempt = row ? { ...row } : undefined;
				h.db.registrations.splice(0);
				if (failure) throw new Error("response lost after reset");
				return { id: "late-hook" };
			}
			return original(encodingId, kind, payload);
		};
		await h.registrar.tick();
		expect(observedAttempt).toMatchObject({
			url: expect.any(String),
			tokenHash: expect.any(String),
			configuration: { createAttempted: true },
			claimedUntil: expect.any(Date),
		});
		expect(h.db.registrations.some((row) => row.id === oldId)).toBe(false);
		expect(resetResult).toHaveBeenCalledWith(
			h.db.prisma,
			expect.anything(),
			oldId,
			failure ? null : "late-hook",
			expect.any(String),
		);
	});
	it("new AUTO provisioning runs do not create account hooks before encoding/version resolution", async () => {
		const h = harness("https://a.trycloudflare.com", {
			intervalS: 20,
			idleMs: 60_000,
		});
		h.db.settings.set("live:heartbeat-per-encoding-rollout", {
			enabledAt: T0.toISOString(),
		});
		h.db.channels.push({
			id: "00000000-0000-4000-8000-000000000002",
			bitmovinAccountId: ACCOUNT,
			plan: { bitmovin: { encoderVersion: "BETA" } },
		});
		h.db.runs.push({
			id: "00000000-0000-4000-8000-000000000001",
			liveChannelId: "00000000-0000-4000-8000-000000000002",
			bitmovinEncodingId: null,
			createdAt: T0,
			status: "PROVISIONING",
		});
		await h.registrar.tick();
		expect(h.provider.heartbeats).toHaveLength(0);
		(h.db.runs[0] as Row).bitmovinEncodingId = "enc-modern";
		(h.db.runs[0] as Row).status = "RUNNING";
		vi.spyOn(h.provider.api, "getHeartbeatEncodingVersion").mockResolvedValue({
			requested: "BETA",
			resolved: "2.285.0",
		});
		await h.registrar.tick();
		expect(h.provider.heartbeats).toHaveLength(0);
		expect(
			h.db.registrations.find((row) => row.kind === HEARTBEAT_WEBHOOK_KIND),
		).toMatchObject({
			scope: "hb",
			encodingId: "enc-modern",
			status: "ACTIVE",
		});
	});
	it.each([
		"QUEUED",
		"RUNNING",
		"AWAITING_QC",
	])("registers four VOD kinds for a %s job, with a dedicated progress token and keys derived from the master", async (status) => {
		const h = harness();
		job(h.db, "job-1", "enc-1", status);
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({
			registered: 4,
			skipped: 0,
			failed: 0,
			retired: 0,
		});
		expect(h.provider.created.map((c) => c.kind)).toEqual(VOD_KINDS);
		const urls = new Set(h.provider.created.map((c) => c.url));
		expect(urls.size).toBe(2);
		expect(h.provider.created[3]?.url).not.toBe(h.provider.created[0]?.url);
		for (const delivery of h.provider.created) {
			const { url, key } = delivery;
			expect(
				url.startsWith("https://a.trycloudflare.com/api/webhooks/bitmovin/j/"),
			).toBe(true);
			expect(key).toBe(
				deriveWebhookKey(MASTER, tokenFromReceiverUrl(url) as string),
			);
		}
		const rows = h.db.registrations;
		expect(rows).toHaveLength(4);
		for (const row of rows) {
			const url = h.provider.created.find((c) => c.kind === row.kind)
				?.url as string;
			const token = tokenFromReceiverUrl(url) as string;
			expect(row).toMatchObject({
				status: "ACTIVE",
				encodingJobId: "job-1",
				bitmovinAccountId: ACCOUNT,
				encodingId: "enc-1",
				tokenHash: hashWebhookToken(token),
				keyId: webhookKeyId(MASTER),
				url,
				nextAttemptAt: null,
			});
			expect(typeof row.providerWebhookId).toBe("string");
		}
		expect(h.providerFor).toHaveBeenCalledWith(ACCOUNT);
	});

	it("keeps all five Live kinds beside a VOD job on the same account", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		h.db.channels.push({ id: "ch-1", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			createdAt: T0,
			id: "run-1",
			liveChannelId: "ch-1",
			bitmovinEncodingId: "enc-live",
			status: "RUNNING",
		});
		expect((await h.registrar.tick()).registered).toBe(9);
		expect(
			h.provider.created
				.filter((c) => c.encodingId === "enc-1")
				.map((c) => c.kind),
		).toEqual(VOD_KINDS);
		expect(
			h.provider.created
				.filter((c) => c.encodingId === "enc-live")
				.map((c) => c.kind),
		).toEqual([...WEBHOOK_REGISTRATION_KINDS, "liveInputStreamChanged"]);
	});

	it("preserves a legacy FAILED VOD liveManifestReady row without retrying it, including a manual re-register", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		const legacy: Row = {
			id: "legacy-vod-live-kind",
			encodingId: "enc-1",
			encodingJobId: "job-1",
			liveChannelRunId: null,
			bitmovinAccountId: ACCOUNT,
			scope: "j",
			kind: "liveManifestReady",
			status: "FAILED",
			providerWebhookId: null,
			note: "historical provider 409",
			attempts: 2,
			nextAttemptAt: new Date(T0.getTime() - 1),
			claimedUntil: null,
		};
		h.db.registrations.push(legacy);
		expect((await h.registrar.tick()).registered).toBe(4);
		expect(legacy).toMatchObject({
			status: "FAILED",
			note: "historical provider 409",
			attempts: 2,
			providerWebhookId: null,
		});
		h.advance(61_000);
		h.db.settings.set(WEBHOOK_RECONCILE_REQUEST_KEY, {
			requestedAt: "2026-09-02T09:01:01.000Z",
		});
		expect((await h.registrar.tick()).registered).toBe(0);
		expect(h.provider.created.map((c) => c.kind)).toEqual(VOD_KINDS);
		expect(legacy).toMatchObject({
			status: "FAILED",
			note: "historical provider 409",
			attempts: 2,
			providerWebhookId: null,
		});
		expect(h.provider.removed).toHaveLength(0);
	});

	it("is idempotent: a second tick (a second start of the same encoding) creates nothing new", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		const stats = await h.registrar.tick();
		expect(stats.registered).toBe(0);
		expect(h.provider.created).toHaveLength(4);
		expect(h.db.registrations).toHaveLength(4);
	});

	it("ignores jobs without an encoding id, terminal jobs, and jobs without an account", async () => {
		const h = harness();
		job(h.db, "job-no-id", null, "RUNNING");
		job(h.db, "job-done", "enc-done", "FINISHED");
		h.db.jobs.push({
			id: "job-no-acct",
			bitmovinEncodingId: "enc-x",
			bitmovinAccountId: null,
			status: "RUNNING",
		});
		const stats = await h.registrar.tick();
		expect(stats.registered).toBe(0);
		expect(h.provider.created).toHaveLength(0);
	});

	it("registers a live run through its channel's account, and provider-error rows become FAILED with backoff, retried later", async () => {
		const h = harness();
		h.db.channels.push({ id: "ch-1", bitmovinAccountId: ACCOUNT_B });
		h.db.runs.push({
			createdAt: T0,
			id: "run-1",
			liveChannelId: "ch-1",
			bitmovinEncodingId: "enc-live",
			status: "RUNNING",
		});
		h.provider.failCreate.add("enc-live/error");
		const first = await h.registrar.tick();
		expect(first).toMatchObject({ registered: 4, failed: 1 });
		expect(h.providerFor).toHaveBeenCalledWith(ACCOUNT_B);
		const failed = h.db.registrations.find((r) => r.kind === "error") as Row;
		expect(failed).toMatchObject({
			status: "FAILED",
			liveChannelRunId: "run-1",
			attempts: 1,
		});
		expect(failed.note).toBe("provider: registration failed");
		expect((failed.nextAttemptAt as Date).getTime()).toBe(
			T0.getTime() + 60_000,
		);
		// Inside the backoff window: not retried.
		h.provider.failCreate.clear();
		h.advance(30_000);
		expect((await h.registrar.tick()).registered).toBe(0);
		// Past it: retried with the SAME token as its ACTIVE siblings.
		h.advance(31_000);
		expect((await h.registrar.tick()).registered).toBe(1);
		const urls = new Set(h.db.registrations.map((r) => r.url));
		expect(urls.size).toBe(2);
		expect(h.db.registrations.every((r) => r.status === "ACTIVE")).toBe(true);
	});
});

describe("webhook registrar — provider exception confidentiality", () => {
	const canary = "SYNTHETIC_RECEIVER_SIGNATURE_CANARY";
	const nested = JSON.stringify({
		message: "HTTP 409",
		requestBody: JSON.stringify({
			url: `https://example.invalid/api/webhooks/bitmovin/j/${canary}`,
			signature: { type: "HMAC", key: canary },
		}),
	});

	it.each([
		new Error(nested),
		nested,
		{ toString: () => nested },
	])("does not persist or log provider create exceptions (case %#)", async (failure) => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		h.provider.api.create = async () => {
			throw failure;
		};
		expect((await h.registrar.tick()).failed).toBe(4);
		expect(
			h.db.registrations.every(
				(r) => r.note === "provider: registration unresolved",
			),
		).toBe(true);
		expect(JSON.stringify(h.log.mock.calls)).not.toContain(canary);
	});

	it("does not coerce arbitrary thrown objects while recording failure", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		h.provider.api.create = async () => {
			throw {
				toString: () => {
					throw new Error(canary);
				},
			};
		};
		expect((await h.registrar.tick()).failed).toBe(4);
		expect(JSON.stringify(h.log.mock.calls)).not.toContain(canary);
	});

	it("preserves retry state but never stores or logs a delete exception", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.provider.api.remove = async () => {
			throw new Error(nested);
		};
		expect((await h.registrar.tick()).failed).toBe(4);
		expect(
			h.db.registrations.every(
				(r) =>
					r.note === "delete failed (terminal)" &&
					r.status === "ACTIVE" &&
					r.attempts === 1,
			),
		).toBe(true);
		expect(JSON.stringify(h.log.mock.calls)).not.toContain(canary);
	});
});

describe("webhook registrar — no public ingress", () => {
	it("records SKIPPED ingressUnavailable rows, calls the provider never, and registers once ingress appears", async () => {
		const h = harness(null);
		job(h.db, "job-1", "enc-1", "RUNNING");
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ registered: 0, skipped: 4 });
		expect(h.provider.created).toHaveLength(0);
		expect(
			h.db.registrations.every(
				(r) => r.status === "SKIPPED" && r.note === "ingressUnavailable",
			),
		).toBe(true);
		// No churn: the second tick rewrites nothing.
		expect((await h.registrar.tick()).skipped).toBe(0);
		h.setIngress("https://b.trycloudflare.com");
		expect((await h.registrar.tick()).registered).toBe(4);
		expect(h.db.registrations.every((r) => r.status === "ACTIVE")).toBe(true);
	});
});

describe("terminal provider history", () => {
	const history = {
		status: "complete" as const,
		total: 17,
		fired: 17,
		muted: 0,
		firstFiredAt: T0.toISOString(),
		lastFiredAt: T0.toISOString(),
	};

	it("records exact VOD, manifest and Live history before DELETE and keeps concurrently received observations", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		const manifestId = "00000000-0000-4000-8000-000000000042";
		const j = h.db.jobs[0] as Row;
		j.stepLog = [
			{
				kind: "CREATE_MANIFEST_DASH",
				status: "DONE",
				resourceId: manifestId,
				resourceAccount: { id: ACCOUNT, version: "one" },
			},
		];
		h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			createdAt: T0,
			id: "run",
			liveChannelId: "channel",
			bitmovinEncodingId: "live",
			status: "RUNNING",
		});
		await h.registrar.tick();
		const read = vi
			.spyOn(h.provider.api, "readNotificationHistory")
			.mockImplementation(async (_resourceId, id) => {
				const row = h.db.registrations.find(
					(r) => r.providerWebhookId === id,
				) as Row;
				row.configuration = {
					...(row.configuration as Row),
					deliveredKind: row.kind,
				};
				return history;
			});
		const remove = vi.spyOn(h.provider.api, "remove");
		j.status = "FINISHED";
		(h.db.runs[0] as Row).status = "STOPPED";
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ retired: 11, failed: 0 });
		expect(read).toHaveBeenCalledTimes(10);
		expect(remove).toHaveBeenCalledTimes(11);
		let historyIndex = 0;
		for (const [i, row] of h.db.registrations.entries()) {
			expect(remove.mock.calls[i]?.slice(0, 3)).toEqual([
				row.encodingId,
				row.kind,
				row.providerWebhookId,
			]);
			if (row.kind === "liveManifestReady") {
				expect(row.configuration).not.toHaveProperty("providerHistory");
				continue;
			}
			expect(read.mock.calls[historyIndex]).toEqual([
				row.encodingId,
				row.providerWebhookId,
				expect.any(Function),
			]);
			expect(read.mock.invocationCallOrder[historyIndex++]).toBeLessThan(
				remove.mock.invocationCallOrder[i] as number,
			);
			expect(row.configuration).toMatchObject({
				resourceScopeVersion: "one",
				createAttempted: true,
				deliveredKind: row.kind,
				providerHistory: { ...history, capturedAt: T0.toISOString() },
			});
		}
	});
	it("merges an observation written during the history CAS within a single timestamp", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const row = h.db.registrations.find(
			(r) => r.kind === "encodingStatusChanged",
		) as Row;
		const delegate = h.db.prisma.webhookRegistration as unknown as {
			updateMany: (args: {
				where: Row;
				data: Row;
			}) => Promise<{ count: number }>;
		};
		const update = delegate.updateMany;
		let attempts = 0;
		delegate.updateMany = async (args) => {
			if (
				args.where.id === row.id &&
				args.where.configuration &&
				!(args.data.configuration as Row | undefined)?.firstRemovalAttemptAt
			) {
				if (++attempts === 1)
					row.configuration = {
						...(row.configuration as Row),
						stages: [{ type: "Analysis", status: "FINISHED", progress: 100 }],
					};
			}
			return update(args);
		};
		vi.spyOn(h.provider.api, "readNotificationHistory").mockResolvedValue(
			history,
		);
		await h.registrar.tick();
		expect(attempts).toBe(2);
		expect(row.configuration).toMatchObject({
			providerHistory: history,
			stages: [{ type: "Analysis", status: "FINISHED", progress: 100 }],
		});
	});
	it.each([
		3, 4, 5,
	])("reserves both possible manifest calls before an optional history GET (budget %s)", async (budget) => {
		const h = harness();
		job(h.db, "job", null, "RUNNING");
		const j = h.db.jobs[0] as Row;
		j.stepLog = [
			{
				kind: "CREATE_MANIFEST_HLS",
				status: "DONE",
				resourceId: "00000000-0000-4000-8000-000000000042",
				resourceAccount: { id: ACCOUNT, version: "one" },
			},
		];
		await h.registrar.tick();
		j.status = "FINISHED";
		const registrar = createWebhookRegistrar({
			prisma: h.db.prisma,
			cipher: new AesGcmCipher(randomBytes(32)),
			envSecret: MASTER,
			providerFor: h.providerFor,
			now: () => T0,
			maxProviderCallsPerTick: budget,
		});
		const confirmations: (boolean | undefined)[] = [];
		vi.spyOn(h.provider.api, "readNotificationHistory").mockImplementation(
			async (_id, _notificationId, confirm) => {
				confirmations.push(confirm?.());
				return history;
			},
		);
		const allowed: (boolean | undefined)[] = [];
		vi.spyOn(h.provider.api, "remove").mockImplementation(
			async (_id, _kind, _hook, more) => {
				allowed.push(more?.(), more?.());
			},
		);
		expect(await registrar.tick()).toMatchObject({
			retired: 1,
			budgetExhausted: true,
		});
		expect(h.provider.api.readNotificationHistory).toHaveBeenCalledTimes(
			budget === 3 ? 0 : 1,
		);
		expect(confirmations).toEqual(budget === 3 ? [] : [budget === 5]);
		expect(allowed).toEqual([true, true]);
	});
	it.each([
		false,
		true,
	])("charges optional history time even on failure (first claim lost=%s)", async (lost) => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		let elapsed = 0;
		const confirmations: (boolean | undefined)[] = [];
		const clock = vi
			.spyOn(performance, "now")
			.mockImplementation(() => elapsed);
		try {
			vi.mocked(h.provider.api.readNotificationHistory).mockImplementation(
				async (_id, _notificationId, confirm) => {
					elapsed += elapsed === 0 ? 4_000 : 1_500;
					confirmations.push(confirm?.());
					if (lost && confirmations.length === 1) {
						(h.db.registrations[0] as Row).claimedUntil = new Date(
							T0.getTime() + 120_000,
						);
					}
					return history;
				},
			);
			expect(await h.registrar.tick()).toMatchObject({
				retired: lost ? 3 : 4,
				failed: lost ? 1 : 0,
			});
			expect(h.provider.api.readNotificationHistory).toHaveBeenCalledTimes(2);
			expect(confirmations).toEqual([true, false]);
		} finally {
			clock.mockRestore();
		}
	});
	it("records unavailable on a provider timeout without blocking cleanup or leaking exception text", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "ERROR";
		vi.spyOn(h.provider.api, "readNotificationHistory").mockRejectedValue(
			new Error("SENSITIVE_CANARY"),
		);
		expect(await h.registrar.tick()).toMatchObject({ retired: 4, failed: 0 });
		for (const row of h.db.registrations)
			expect(row.configuration).toMatchObject({
				providerHistory: {
					...unavailableHistory,
					capturedAt: T0.toISOString(),
				},
			});
		expect(
			JSON.stringify([h.db.registrations, h.log.mock.calls]),
		).not.toContain("SENSITIVE_CANARY");
	});
	it("preserves evidence over lost DELETE responses and never carries it onto a replacement registration", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		const j = h.db.jobs[0] as Row;
		j.status = "FINISHED";
		const row = h.db.registrations[0] as Row;
		const initialId = row.providerWebhookId as string;
		h.provider.failRemove.add(initialId);
		const read = vi
			.spyOn(h.provider.api, "readNotificationHistory")
			.mockResolvedValue(history);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "ACTIVE",
			configuration: { providerHistory: history },
		});
		h.advance(61_000);
		h.provider.failRemove.clear();
		read.mockRejectedValue(new Error("provider resource gone"));
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "DELETED",
			configuration: { providerHistory: history },
		});
		j.status = "RUNNING";
		await h.registrar.tick();
		expect(row.providerWebhookId).not.toBe(initialId);
		expect(row.configuration).not.toHaveProperty("providerHistory");
	});
	it.each([
		{
			label: "compatible partial",
			next: { ...history, status: "partial" as const, fired: 2 },
			conflict: false,
		},
		{
			label: "contradictory empty",
			next: {
				...history,
				total: 0,
				fired: 0,
				firstFiredAt: null,
				lastFiredAt: null,
			},
			conflict: true,
		},
		{
			label: "shrinking partial",
			next: { ...history, status: "partial" as const, fired: 2, total: 4 },
			conflict: true,
		},
		{
			label: "changed muted set",
			next: { ...history, muted: 1 },
			conflict: true,
		},
		{
			label: "changed time range",
			next: { ...history, lastFiredAt: new Date(+T0 + 10).toISOString() },
			conflict: true,
		},
	])("retains the complete snapshot after a lost DELETE and a $label response", async ({
		next,
		conflict,
	}) => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const row = h.db.registrations[0] as Row;
		h.provider.failRemove.add(row.providerWebhookId as string);
		const read = vi
			.mocked(h.provider.api.readNotificationHistory)
			.mockResolvedValue(history);
		await h.registrar.tick();
		h.advance(61_000);
		read.mockResolvedValue(next);
		await h.registrar.tick();
		const expected = {
			...history,
			capturedAt: T0.toISOString(),
			...(conflict ? { conflicted: true } : {}),
		};
		expect((row.configuration as Row).providerHistory).toEqual(expected);
		h.advance(121_000);
		h.provider.failRemove.clear();
		read.mockRejectedValue(new Error("gone"));
		await h.registrar.tick();
		expect(row.status).toBe("DELETED");
		expect((row.configuration as Row).providerHistory).toEqual(expected);
	});
	it("leaves the reserved DELETE available and takes no unbudgeted history GET", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "CANCELED";
		const registrar = createWebhookRegistrar({
			prisma: h.db.prisma,
			cipher: new AesGcmCipher(randomBytes(32)),
			envSecret: MASTER,
			providerFor: h.providerFor,
			now: () => T0,
			maxProviderCallsPerTick: 1,
		});
		expect(await registrar.tick()).toMatchObject({
			retired: 1,
			budgetExhausted: true,
		});
		expect(h.provider.api.readNotificationHistory).not.toHaveBeenCalled();
	});
	it("won't DELETE under a lease that expired while reading notification history", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		vi.spyOn(h.provider.api, "readNotificationHistory").mockImplementationOnce(
			async () => {
				h.advance(62_000);
				return history;
			},
		);
		await h.registrar.tick();
		expect(h.provider.removed.map((r) => r.webhookId)).not.toContain(
			h.db.registrations[0]?.providerWebhookId,
		);
	});
	it("excludes stale resource IDs and orphans, even with an otherwise valid account", async () => {
		const h = harness();
		h.db.channels.push({ id: "ch", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			createdAt: T0,
			id: "run",
			liveChannelId: "ch",
			bitmovinEncodingId: "enc",
			status: "RUNNING",
		});
		job(h.db, "job", "other", "RUNNING");
		job(h.db, "orphan", "unlinked", "RUNNING");
		await h.registrar.tick();
		Object.assign(h.db.runs[0] as Row, {
			status: "STOPPED",
			bitmovinEncodingId: "replacement",
		});
		Object.assign(h.db.jobs[0] as Row, {
			status: "FINISHED",
			bitmovinEncodingId: "new",
		});
		h.db.jobs.pop();
		for (const row of h.db.registrations)
			if (row.encodingJobId === "orphan") row.encodingJobId = null;
		await h.registrar.tick();
		expect(h.provider.api.readNotificationHistory).not.toHaveBeenCalled();
	});
	it("skips removal if the exact claim disappears while history is in flight", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const row = h.db.registrations[0] as Row;
		vi.spyOn(h.provider.api, "readNotificationHistory").mockImplementationOnce(
			async () => {
				row.claimedUntil = new Date(T0.getTime() + 120_000);
				return history;
			},
		);
		await h.registrar.tick();
		expect(h.provider.removed.map((x) => x.webhookId)).not.toContain(
			row.providerWebhookId,
		);
		expect(row.configuration).not.toHaveProperty("providerHistory");
	});
	it("does not request history when owner or account scope no longer matches", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.provider.api.resourceScopeVersion = "other";
		await h.registrar.tick();
		expect(h.provider.api.readNotificationHistory).not.toHaveBeenCalled();
		expect(h.provider.removed).toHaveLength(0);
	});
});

describe("webhook registrar — retire", () => {
	it("deletes at the provider and tombstones rows when the job reaches a terminal status", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const stats = await h.registrar.tick();
		expect(stats.retired).toBe(4);
		expect(h.provider.removed.map((r) => r.kind).sort()).toEqual(
			[...VOD_KINDS].sort(),
		);
		expect(
			h.db.registrations.every(
				(r) => r.status === "DELETED" && r.note === "terminal",
			),
		).toBe(true);
		// Terminal rows are never re-created.
		expect((await h.registrar.tick()).registered).toBe(0);
	});

	it("retires a STOPPED run, and an orphan row whose job row was deleted (SetNull)", async () => {
		const h = harness();
		h.db.channels.push({ id: "ch-1", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			createdAt: T0,
			id: "run-1",
			liveChannelId: "ch-1",
			bitmovinEncodingId: "enc-live",
			status: "RUNNING",
		});
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.runs[0] as Row).status = "STOPPED";
		// The job row vanished: FK SetNull leaves rows with no owner.
		h.db.jobs.length = 0;
		for (const r of h.db.registrations) {
			if (r.encodingJobId === "job-1") r.encodingJobId = null;
		}
		const stats = await h.registrar.tick();
		expect(stats.retired).toBe(9);
		expect(h.db.registrations.filter((r) => r.note === "orphan")).toHaveLength(
			4,
		);
		expect(
			h.db.registrations.filter((r) => r.note === "terminal"),
		).toHaveLength(5);
	});

	it("a provider delete failure keeps the row ACTIVE with a backoff and retries later", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		const target = h.db.registrations[0] as Row;
		h.provider.failRemove.add(target.providerWebhookId as string);
		(h.db.jobs[0] as Row).status = "ERROR";
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ retired: 3, failed: 1 });
		expect(target.status).toBe("ACTIVE");
		expect(String(target.note)).toContain("delete failed (terminal)");
		h.provider.failRemove.clear();
		h.advance(30_000);
		expect((await h.registrar.tick()).retired).toBe(0);
		h.advance(31_000);
		expect((await h.registrar.tick()).retired).toBe(1);
		expect(target.status).toBe("DELETED");
	});

	it.each([
		"a lost response",
		"an interrupted worker",
	])("bounds coverage before a rotation DELETE and retains that boundary after %s", async (failure) => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		row.lastDeliveryAt = T0;
		// A legacy, confirmed hook must not become a pending rotation.
		row.configuration = { createAttempted: true };
		const id = row.providerWebhookId;
		const remove = h.provider.api.remove;
		let inFlight: Row | undefined;
		vi.spyOn(h.provider.api, "remove").mockImplementation(async (...args) => {
			if (args[2] === id && !inFlight) {
				inFlight = structuredClone(row);
				throw new Error("lost DELETE response");
			}
			return remove(...args);
		});
		h.advance(3_000);
		h.setIngress("https://b.trycloudflare.com");
		await h.registrar.tick();
		const firstRemovalAttemptAt = new Date(+T0 + 3_000).toISOString();
		expect(inFlight).toMatchObject({
			registeredAt: T0,
			lastDeliveryAt: T0,
			providerWebhookId: id,
			configuration: { firstRemovalAttemptAt },
		});
		if (failure === "an interrupted worker") Object.assign(row, inFlight);
		expect(row.deletedAt).toBeNull();
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.advance(61_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "DELETED",
			registeredAt: T0,
			lastDeliveryAt: T0,
			providerWebhookId: id,
			deletedAt: new Date(+T0 + 64_000),
			configuration: {
				firstRemovalAttemptAt,
				providerHistory: unavailableHistory,
			},
		});
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
	});
	it.each([
		"receipt",
		"replacement",
	])("checks the removal marker CAS against a concurrent %s", async (change) => {
		const h = harness();
		job(h.db, "job", "enc", "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations[0] as Row;
		const initial = row.providerWebhookId;
		const table = h.db.prisma.webhookRegistration as unknown as {
			updateMany: (args: {
				where: Row;
				data: Row;
			}) => Promise<{ count: number }>;
		};
		const update = table.updateMany;
		let writes = 0;
		table.updateMany = async (args) => {
			if (
				args.where.id === row.id &&
				(args.data.configuration as Row | undefined)?.firstRemovalAttemptAt &&
				++writes === 1
			) {
				if (change === "receipt") {
					row.configuration = {
						...(row.configuration as Row),
						deliveredKind: "finished",
					};
					row.lastDeliveryAt = T0;
				} else {
					row.claimedUntil = new Date(+T0 + 120_000);
					row.providerWebhookId = "other";
				}
			}
			return update(args);
		};
		(h.db.jobs[0] as Row).status = "FINISHED";
		await h.registrar.tick();
		if (change === "receipt") {
			expect(writes).toBe(2);
			expect(row).toMatchObject({
				status: "DELETED",
				lastDeliveryAt: T0,
				configuration: {
					deliveredKind: "finished",
					firstRemovalAttemptAt: T0.toISOString(),
					providerHistory: unavailableHistory,
				},
			});
		} else {
			expect(h.provider.removed.map((r) => r.webhookId)).not.toContain(initial);
			expect(row.configuration).not.toHaveProperty("firstRemovalAttemptAt");
			expect(row.providerWebhookId).toBe("other");
		}
	});
	it("prunes DELETED tombstones older than the TTL", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		await h.registrar.tick();
		h.advance(REGISTRATION_TOMBSTONE_TTL_MS + 1_000);
		const stats = await h.registrar.tick();
		expect(stats.pruned).toBe(4);
		expect(h.db.registrations).toHaveLength(0);
	});
});

describe("webhook registrar — re-registration", () => {
	it("on an ingress change: deletes the old-URL hooks and re-creates them under the new base with a NEW token", async () => {
		const h = harness("https://a.trycloudflare.com");
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		const oldUrl = h.db.registrations[0]?.url as string;
		h.setIngress("https://b.trycloudflare.com");
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ retired: 4, registered: 4 });
		expect(h.provider.removed).toHaveLength(4);
		expect(h.provider.created).toHaveLength(8);
		const rows = h.db.registrations;
		expect(rows).toHaveLength(4);
		expect(rows.every((r) => r.status === "ACTIVE")).toBe(true);
		for (const r of rows)
			expect(r.configuration).not.toHaveProperty("firstRemovalAttemptAt");
		const newUrl = rows[0]?.url as string;
		expect(newUrl.startsWith("https://b.trycloudflare.com/")).toBe(true);
		expect(tokenFromReceiverUrl(newUrl)).not.toBe(tokenFromReceiverUrl(oldUrl));
	});

	it("on a rotated master (keyId mismatch) rows are re-registered with keys of the new master", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		for (const r of h.db.registrations) r.keyId = "0000000000000000"; // an older master
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ retired: 4, registered: 4 });
		expect(
			h.db.registrations.every((r) => r.keyId === webhookKeyId(MASTER)),
		).toBe(true);
	});

	it("losing the ingress does NOT retire ACTIVE hooks (they may come back), but new encodings are SKIPPED", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		h.setIngress(null);
		job(h.db, "job-2", "enc-2", "RUNNING");
		const stats = await h.registrar.tick();
		expect(stats).toMatchObject({ retired: 0, skipped: 4 });
		expect(
			h.db.registrations
				.filter((r) => r.encodingId === "enc-1")
				.every((r) => r.status === "ACTIVE"),
		).toBe(true);
	});

	it("honours the settings screen's re-register request: backoffs are cleared and the request is marked handled", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		h.provider.failCreate.add("enc-1/finished");
		await h.registrar.tick();
		h.provider.failCreate.clear();
		// Still backing off: nothing happens without the request.
		h.advance(5_000);
		expect((await h.registrar.tick()).registered).toBe(0);
		h.db.settings.set(WEBHOOK_RECONCILE_REQUEST_KEY, {
			requestedAt: "2026-09-02T09:00:05.000Z",
		});
		expect((await h.registrar.tick()).registered).toBe(1);
		expect(h.db.settings.get(WEBHOOK_RECONCILE_REQUEST_KEY)).toMatchObject({
			requestedAt: "2026-09-02T09:00:05.000Z",
			handledAt: "2026-09-02T09:00:05.000Z",
		});
		// The same request is not honoured twice.
		expect(h.log).toHaveBeenCalledTimes(2);
		await h.registrar.tick();
		expect(h.log).toHaveBeenCalledTimes(2);
	});
});

describe("webhook registrar — budget and claims", () => {
	it("spends at most maxProviderCallsPerTick calls and reports the exhaustion", async () => {
		const db = fakeDb();
		db.settings.set(
			INGRESS_SETTING_KEY,
			ingress("https://a.trycloudflare.com"),
		);
		const provider = fakeProvider();
		const registrar = createWebhookRegistrar({
			prisma: db.prisma,
			cipher: new AesGcmCipher(randomBytes(32)),
			envSecret: MASTER,
			providerFor: async () => provider.api,
			now: () => T0,
			log: () => {},
			maxProviderCallsPerTick: 5,
		});
		job(db, "job-1", "enc-1", "RUNNING");
		job(db, "job-2", "enc-2", "RUNNING");
		const first = await registrar.tick();
		expect(first).toMatchObject({ registered: 5, budgetExhausted: true });
		const second = await registrar.tick();
		expect(second).toMatchObject({ registered: 3, budgetExhausted: false });
	});

	it("a row claimed by another worker (claimedUntil in the future) is left alone", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		for (const r of h.db.registrations)
			r.claimedUntil = new Date(T0.getTime() + 50_000);
		const stats = await h.registrar.tick();
		expect(stats.retired).toBe(0);
		expect(h.provider.removed).toHaveLength(0);
	});

	it("a Settings re-register clears BACKOFFS but never another worker's in-flight claim (claimedUntil) — no duplicate provider hook", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		h.provider.failCreate.add("enc-1/error");
		await h.registrar.tick();
		const failed = h.db.registrations.find((r) => r.kind === "error") as Row;
		expect(failed).toMatchObject({ status: "FAILED", attempts: 1 });
		// Another worker claimed the row for its own create, still in flight.
		failed.claimedUntil = new Date(T0.getTime() + 50_000);
		h.provider.failCreate.clear();
		h.db.settings.set(WEBHOOK_RECONCILE_REQUEST_KEY, {
			requestedAt: "2026-09-02T09:00:05.000Z",
		});
		const created = h.provider.created.length;
		const stats = await h.registrar.tick();
		// The backoff is gone, the claim is not: this worker registers nothing.
		expect(failed.nextAttemptAt).toBeNull();
		expect((failed.claimedUntil as Date).getTime()).toBe(T0.getTime() + 50_000);
		expect(stats.registered).toBe(0);
		expect(h.provider.created).toHaveLength(created);
		// Once the claim window passes the row is ours again.
		h.advance(51_000);
		expect((await h.registrar.tick()).registered).toBe(1);
		expect(failed).toMatchObject({ status: "ACTIVE", claimedUntil: null });
	});

	it("a claim LOST between the read and the CAS (updateMany matches nothing) makes no provider call", async () => {
		// The race the CAS exists for: another worker claimed the row after
		// this tick read it. The fake's updateMany reports 0 rows matched for
		// the claim, and the registrar must not delete/create on its behalf.
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const delegate = (
			h.db.prisma as unknown as {
				webhookRegistration: {
					updateMany: (args: Row) => Promise<{ count: number }>;
				};
			}
		).webhookRegistration;
		const realUpdateMany = delegate.updateMany;
		delegate.updateMany = async (args: Row) => {
			const where = args.where as Row;
			// Only the retire CLAIM (id + status ACTIVE + the AND of both windows) is lost.
			if (where.id && where.status === "ACTIVE" && Array.isArray(where.AND)) {
				return { count: 0 };
			}
			return realUpdateMany(args);
		};
		const stats = await h.registrar.tick();
		expect(stats.retired).toBe(0);
		expect(h.provider.removed).toHaveLength(0);
		expect(h.db.registrations.every((r) => r.status === "ACTIVE")).toBe(true);
	});
});

describe("webhook registrar — heartbeat event retention", () => {
	const HB = { intervalS: 1, idleMs: 60 * 60_000 };
	it("prunes heartbeat WebhookEvent rows past the 7-day retention, oldest first, ≤ 500 per tick, and never a delivery or a fresh heartbeat (rev414 R4)", async () => {
		const h = harness("https://a.trycloudflare.com", HB);
		const old = new Date(T0.getTime() - HEARTBEAT_EVENT_RETENTION_MS - 1_000);
		for (let i = 0; i < 3; i += 1) {
			h.db.events.push({
				id: `hb-old-${i}`,
				eventType: "LIVE_ENCODING_HEARTBEAT",
				receivedAt: new Date(old.getTime() - i * 1_000),
			});
		}
		h.db.events.push({
			id: "hb-fresh",
			eventType: "LIVE_ENCODING_HEARTBEAT",
			receivedAt: new Date(T0.getTime() - 60_000),
		});
		h.db.events.push({
			id: "finished-old",
			eventType: "ENCODING_FINISHED",
			receivedAt: old,
		});
		const stats = await h.registrar.tick();
		expect(stats.heartbeatEventsPruned).toBe(3);
		expect(h.db.events.map((e) => e.id).sort()).toEqual([
			"finished-old",
			"hb-fresh",
		]);
		// Nothing left past the TTL: the next tick prunes 0.
		expect((await h.registrar.tick()).heartbeatEventsPruned).toBe(0);
	});
});

describe("webhook registrar — rev412: the wirings the first round left unobserved", () => {
	type Delegate = {
		webhookRegistration: {
			updateMany: (args: Row) => Promise<{ count: number }>;
		};
	};

	it("a REGISTER claim lost between the read and the CAS makes no provider call and leaves the row un-ACTIVE (rev412 R1)", async () => {
		// The onChange tick can start while the 10 s tick is mid-register; the
		// second tick's row snapshot predates the first's claim, so the CAS on
		// the register path is the only thing stopping a duplicate create.
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		const delegate = (h.db.prisma as unknown as Delegate).webhookRegistration;
		const realUpdateMany = delegate.updateMany;
		delegate.updateMany = async (args: Row) => {
			const where = args.where as Row;
			const status = where.status as Row | undefined;
			// Only the register CLAIM (encodingId + kind + status in [...]) is lost.
			if (where.encodingId && where.kind && status && "in" in status) {
				return { count: 0 };
			}
			return realUpdateMany(args);
		};
		const stats = await h.registrar.tick();
		expect(stats.registered).toBe(0);
		expect(h.provider.created).toHaveLength(0);
		expect(h.db.registrations.length).toBeGreaterThan(0);
		expect(h.db.registrations.every((r) => r.status !== "ACTIVE")).toBe(true);
	});

	it("a create that keeps failing backs off EXPONENTIALLY: attempts 2 waits 120 s after the second failure (rev412 R2)", async () => {
		const h = harness();
		h.db.channels.push({ id: "ch-1", bitmovinAccountId: ACCOUNT_B });
		h.db.runs.push({
			createdAt: T0,
			id: "run-1",
			liveChannelId: "ch-1",
			bitmovinEncodingId: "enc-live",
			status: "RUNNING",
		});
		h.provider.failCreate.add("enc-live/error");
		await h.registrar.tick();
		const failed = h.db.registrations.find((r) => r.kind === "error") as Row;
		expect(failed).toMatchObject({ status: "FAILED", attempts: 1 });
		expect((failed.nextAttemptAt as Date).getTime()).toBe(
			T0.getTime() + 60_000,
		);
		// Still failing past the first window: the SECOND failure doubles the wait.
		h.advance(61_000);
		const second = await h.registrar.tick();
		expect(second.failed).toBe(1);
		expect(failed).toMatchObject({ status: "FAILED", attempts: 2 });
		expect((failed.nextAttemptAt as Date).getTime()).toBe(
			T0.getTime() + 61_000 + 120_000,
		);
	});

	it("a delete that keeps failing backs off EXPONENTIALLY too (the retire twin, rev412 R2)", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		const target = h.db.registrations[0] as Row;
		h.provider.failRemove.add(target.providerWebhookId as string);
		(h.db.jobs[0] as Row).status = "ERROR";
		await h.registrar.tick();
		expect(target).toMatchObject({ status: "ACTIVE", attempts: 1 });
		expect((target.nextAttemptAt as Date).getTime()).toBe(
			T0.getTime() + 60_000,
		);
		h.advance(61_000);
		const second = await h.registrar.tick();
		expect(second.failed).toBe(1);
		expect(target).toMatchObject({ status: "ACTIVE", attempts: 2 });
		expect((target.nextAttemptAt as Date).getTime()).toBe(
			T0.getTime() + 61_000 + 120_000,
		);
	});

	it("does NOT prune a tombstone one second before the TTL (rev412 optional)", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		await h.registrar.tick();
		h.advance(REGISTRATION_TOMBSTONE_TTL_MS - 1_000);
		expect((await h.registrar.tick()).pruned).toBe(0);
		expect(h.db.registrations).toHaveLength(4);
	});

	it("REGISTRABLE ∪ TERMINAL ∪ {DRAFT} is exactly the EncodingJobStatus enum of the schema — a new status cannot be silently neither (rev412 optional)", () => {
		// @bitovp/db exports the generated client as types only, so the
		// population is read from the schema the enum is generated from.
		const schema = readPrismaSchema();
		const block = /enum EncodingJobStatus \{([^}]*)\}/.exec(schema)?.[1] ?? "";
		const enumMembers = block
			.split("\n")
			.map((line) => line.trim().split(/\s+/)[0] ?? "")
			.filter((name) => /^[A-Z_]+$/.test(name))
			.sort();
		expect(enumMembers.length).toBeGreaterThan(3);
		expect(
			[...REGISTRABLE_JOB_STATUSES, ...TERMINAL_JOB_STATUSES, "DRAFT"].sort(),
		).toEqual(enumMembers);
	});
});

describe("claim windows — a claim that lands BETWEEN this worker's read and its CAS (rev415)", () => {
	type ReadHooks = {
		webhookRegistration: {
			findMany: (args: Row) => Promise<Row[]>;
			findUnique: (args: Row) => Promise<Row | null>;
		};
	};
	it("register: worker B's claimedUntil stamped after A's read makes A's CAS match nothing — no provider create until the window passes", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		for (const kind of VOD_KINDS) h.provider.failCreate.add(`enc-1/${kind}`);
		await h.registrar.tick();
		expect(
			h.db.registrations.filter((r) => r.status === "FAILED"),
		).toHaveLength(4);
		h.advance(61_000); // past the backoff
		h.provider.failCreate.clear();
		const delegate = (h.db.prisma as unknown as ReadHooks).webhookRegistration;
		const realFindMany = delegate.findMany;
		delegate.findMany = async (args: Row) => {
			const snapshot = await realFindMany(args); // A's stale snapshot (copies)
			// Only after the REGISTER read (`encodingId: { in }`), not the retire
			// read that opens the tick — a stamp before the register read would be
			// seen by the pre-read check and never reach the CAS.
			const where = args.where as { encodingId?: unknown } | undefined;
			if (where?.encodingId && typeof where.encodingId === "object") {
				for (const r of h.db.registrations)
					if (r.status === "FAILED")
						r.claimedUntil = new Date(T0.getTime() + 61_000 + 50_000); // B claims
			}
			return snapshot;
		};
		const stats = await h.registrar.tick();
		expect(stats.registered).toBe(0);
		expect(h.provider.created).toHaveLength(0);
		expect(h.db.registrations.every((r) => r.status === "FAILED")).toBe(true);
		delegate.findMany = realFindMany;
		h.advance(51_000); // B's window expired without a result: A may claim
		expect((await h.registrar.tick()).registered).toBe(4);
	});

	it("retire: the same stamp between read and CAS blocks the provider delete", async () => {
		const h = harness();
		job(h.db, "job-1", "enc-1", "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const delegate = (h.db.prisma as unknown as ReadHooks).webhookRegistration;
		const realFindMany = delegate.findMany;
		delegate.findMany = async (args: Row) => {
			const snapshot = await realFindMany(args);
			for (const r of h.db.registrations)
				if (r.status === "ACTIVE")
					r.claimedUntil = new Date(T0.getTime() + 50_000);
			return snapshot;
		};
		const stats = await h.registrar.tick();
		expect(stats.retired).toBe(0);
		expect(h.provider.removed).toHaveLength(0);
		expect(h.db.registrations.every((r) => r.status === "ACTIVE")).toBe(true);
		delegate.findMany = realFindMany;
		h.advance(51_000);
		expect((await h.registrar.tick()).retired).toBe(4);
	});
});

describe("per-encoding only account retirement", () => {
	function running() {
		const h = harness("https://a.trycloudflare.com", {
			intervalS: 2,
			idleMs: 3600000,
		});
		h.db.channels.push({ id: "ch-old", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			id: "run-old",
			liveChannelId: "ch-old",
			bitmovinEncodingId: "old-encoding",
			status: "RUNNING",
			createdAt: T0,
		});
		return h;
	}
	it("never creates an account hook even for a pre-rollout live run", async () => {
		const h = running();
		await h.registrar.tick();
		expect(h.provider.heartbeats).toHaveLength(0);
		expect(
			h.db.registrations.filter((r) =>
				String(r.encodingId).startsWith("account:"),
			),
		).toHaveLength(0);
	});
	it("retires the exact owned account registration while its legacy run is live", async () => {
		const h = running();
		const run = h.db.runs[0];
		if (!run) throw new Error("missing run");
		run.id = "00000000-0000-4000-8000-000000000091";
		const legacyConfiguration = {
			v: 1,
			mode: "LEGACY_ACCOUNT",
			requestedEncoderVersion: "BETA",
			resolvedEncoderVersion: "2.285.0",
			intervalS: 5,
			registrationId: "00000000-0000-4000-8000-000000000092",
			channelId: "00000000-0000-4000-8000-000000000093",
			runId: run.id,
			createAttempted: false,
		};
		const legacy = {
			id: "historical-intent",
			scope: "hb",
			kind: HEARTBEAT_WEBHOOK_KIND,
			encodingId: "old-encoding",
			bitmovinAccountId: ACCOUNT,
			liveChannelRunId: run.id,
			status: "SKIPPED",
			configuration: legacyConfiguration,
			attempts: 0,
		};
		h.db.registrations.push(legacy);
		h.db.events.push({
			id: "signed-legacy-receipt",
			eventType: "LIVE_ENCODING_HEARTBEAT",
			signatureValid: true,
			liveChannelRunId: run.id,
			receivedAt: T0,
		});

		h.db.registrations.push({
			id: "owned-account",
			scope: "hb",
			kind: HEARTBEAT_WEBHOOK_KIND,
			encodingId: heartbeatRegistrationKey(ACCOUNT),
			bitmovinAccountId: ACCOUNT,
			status: "ACTIVE",
			providerWebhookId: "owned-old",
			url: "https://a.trycloudflare.com/api/webhooks/bitmovin/hb/old",
			keyId: webhookKeyId(MASTER),
			note: "interval 2s",
			attempts: 0,
		});
		await h.registrar.tick();
		expect(h.provider.removedHeartbeats).toEqual(["owned-old"]);
		expect(legacy.configuration).toEqual(legacyConfiguration);
		expect(h.db.events).toEqual([
			expect.objectContaining({
				id: "signed-legacy-receipt",
				liveChannelRunId: run.id,
			}),
		]);
		expect(h.provider.api.createEncodingHeartbeat).not.toHaveBeenCalled();
		expect(
			h.db.registrations.find((r) => r.id === "owned-account"),
		).toMatchObject({ status: "DELETED" });
		expect(h.provider.heartbeats).toHaveLength(0);
	});
	it.each([
		"ACTIVE",
		"FAILED",
		"SKIPPED",
	])("retries owned %s account DELETE without creating a replacement", async (status) => {
		const h = running();
		const row = {
			id: "owned-retry",
			scope: "hb",
			kind: HEARTBEAT_WEBHOOK_KIND,
			encodingId: heartbeatRegistrationKey(ACCOUNT),
			bitmovinAccountId: ACCOUNT,
			status,
			providerWebhookId: "owned-old",
			url: "https://a.trycloudflare.com/api/webhooks/bitmovin/hb/old",
			keyId: webhookKeyId(MASTER),
			note: "interval 2s",
			attempts: 0,
		};
		h.db.registrations.push(row);
		h.provider.failRemove.add("owned-old");
		expect((await h.registrar.tick()).failed).toBe(1);
		expect(row.status).toBe(status);
		expect(row.attempts).toBe(1);
		h.provider.failRemove.clear();
		h.advance(30000);
		await h.registrar.tick();
		expect(h.provider.removedHeartbeats).toEqual([]);
		h.advance(31000);
		await h.registrar.tick();
		expect(h.provider.removedHeartbeats).toEqual(["owned-old"]);
		expect(row.status).toBe("DELETED");
		expect(h.provider.heartbeats).toHaveLength(0);
	});
	it("honors an existing account deletion claim and leaves unrelated provider hooks alone", async () => {
		const h = running();
		const row = {
			id: "held",
			scope: "hb",
			kind: HEARTBEAT_WEBHOOK_KIND,
			encodingId: heartbeatRegistrationKey(ACCOUNT),
			bitmovinAccountId: ACCOUNT,
			status: "ACTIVE",
			providerWebhookId: "owned-old",
			claimedUntil: new Date(T0.getTime() + 50000),
			attempts: 0,
		};
		h.db.registrations.push(row);
		await h.registrar.tick();
		expect(h.provider.removedHeartbeats).toEqual([]);
		h.advance(51000);
		await h.registrar.tick();
		expect(h.provider.removedHeartbeats).toEqual(["owned-old"]);
		expect(h.provider.api.listEncodingHeartbeats).not.toHaveBeenCalled();
		expect(h.provider.heartbeats).toHaveLength(0);
	});
});

describe("targeted pre-start registration and recovery", () => {
	const manifestId = "a11bb04e-e19b-437a-a1e5-355e18dcaa11";
	const encId = "ac711b73-820f-4144-94a4-e3be437630da";
	const second = "2636f0bf-59de-49c2-81f0-6bbd309d636f";
	const completed = (kind: string, resourceId: string) => ({
		kind,
		status: "DONE",
		resourceId,
		resourceAccount: { id: ACCOUNT, version: "one" },
	});
	it("prepares each owned manifest and every ladder encoding before START without touching adjacent jobs, runs or cleanup", async () => {
		const h = harness();
		job(h.db, "ladder", null, "RUNNING");
		job(h.db, "other", "enc-other", "RUNNING");
		h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
		h.db.runs.push({
			createdAt: T0,
			id: "run",
			liveChannelId: "channel",
			bitmovinEncodingId: "enc-live",
			status: "RUNNING",
		});
		const row = h.db.jobs[0] as Row;
		row.stepLog = [
			completed("CREATE_ENCODING", encId),
			completed("CREATE_ENCODING", second),
			completed("CREATE_MANIFEST_HLS", manifestId),
			completed("CREATE_MANIFEST_HLS", manifestId),
			{
				...completed(
					"CREATE_MANIFEST_DASH",
					"00000000-0000-4000-8000-000000000001",
				),
				status: "FAILED",
			},
			{
				...completed(
					"CREATE_MANIFEST_DASH",
					"00000000-0000-4000-8000-000000000002",
				),
				resourceAccount: { id: ACCOUNT_B, version: "one" },
			},
		];
		const other = h.db.jobs[1] as Row;
		other.stepLog = [
			completed("CREATE_MANIFEST_DASH", "00000000-0000-4000-8000-000000000003"),
		];
		await h.registrar.registerFor({ encodingJobId: "ladder" });
		expect(h.provider.created).toHaveLength(10);
		for (const target of [encId, second])
			expect(
				h.provider.created
					.filter((x) => x.encodingId === target)
					.map((x) => x.kind),
			).toEqual(VOD_KINDS);
		const manifests = h.provider.created.filter(
			(x) => x.encodingId === manifestId,
		);
		expect(manifests.map((x) => x.kind)).toEqual([
			"manifestFinished",
			"manifestError",
		]);
		expect(new Set(manifests.map((x) => x.url)).size).toBe(2);
		expect(
			h.db.registrations.every(
				(r) => r.encodingJobId === "ladder" && r.liveChannelRunId === null,
			),
		).toBe(true);
		await h.registrar.registerFor({ encodingJobId: "ladder" });
		expect(h.provider.created).toHaveLength(10);
		row.status = "FINISHED";
		await h.registrar.registerFor({ liveChannelRunId: "run" });
		expect(h.provider.created.slice(10).map((x) => x.kind)).toEqual([
			...WEBHOOK_REGISTRATION_KINDS,
			"liveInputStreamChanged",
		]);
		expect(h.provider.removed).toHaveLength(0);
		await h.registrar.tick();
		expect(h.provider.removed).toHaveLength(10);
		expect(
			h.provider.removed
				.filter((r) => r.encodingId === manifestId)
				.map((r) => r.kind),
		).toEqual(["manifestFinished", "manifestError"]);
	});
	it("does not let a denormalized encoder ID override an explicit foreign account stamp", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		const row = h.db.jobs[0] as Row;
		row.stepLog = [
			{
				...completed("CREATE_ENCODING", encId),
				resourceAccount: { id: ACCOUNT, version: "previous" },
			},
		];
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(h.provider.created).toHaveLength(0);
		row.stepLog = [
			{
				...completed("CREATE_ENCODING", encId),
				resourceAccount: { id: ACCOUNT_B, version: "one" },
			},
		];
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(h.provider.created).toHaveLength(0);
		row.stepLog = [completed("CREATE_ENCODING", encId)];
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(h.provider.created).toHaveLength(4);
	});
	it("rejects previous credential scopes and includes each supported manifest type in the current scope", async () => {
		const h = harness();
		job(h.db, "job", null, "RUNNING");
		const jobRow = h.db.jobs[0] as Row;
		jobRow.stepLog = [
			...["HLS", "DASH", "SMOOTH"].map((type, index) =>
				completed(
					`CREATE_MANIFEST_${type}`,
					[manifestId, second, encId][index] as string,
				),
			),
			...["CREATE_MANIFEST_DASH", "CREATE_ENCODING"].map((kind) => ({
				...completed(kind, "00000000-0000-4000-8000-000000000003"),
				resourceAccount: { id: ACCOUNT, version: "old" },
			})),
		];
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(h.provider.created.map((call) => call.encodingId)).toEqual([
			manifestId,
			manifestId,
			second,
			second,
			encId,
			encId,
		]);
		expect(
			h.provider.created.every(
				(call) =>
					call.kind === "manifestFinished" || call.kind === "manifestError",
			),
		).toBe(true);
	});
	it("honors Live's persisted CREATE account on preflight, retries and retirement", async () => {
		const h = harness();
		h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
		const create = completed("CREATE_ENCODING", encId);
		create.resourceAccount.version = "original";
		const run = {
			createdAt: T0,
			id: "run",
			liveChannelId: "channel",
			status: "PROVISIONING",
			bitmovinEncodingId: encId,
			stepLog: [create],
		};
		h.db.runs.push(run);
		await h.registrar.registerFor({ liveChannelRunId: "run" });
		await h.registrar.tick();
		expect(h.provider.created).toHaveLength(0);
		create.resourceAccount.version = "one";
		await h.registrar.tick();
		expect(h.provider.created).toHaveLength(5);
		create.resourceAccount.version = "original";
		run.status = "STOPPED";
		await h.registrar.tick();
		expect(h.provider.removed).toHaveLength(0);
	});
	it.each([
		true,
		false,
	])("recovers the replacement URL of a failed legacy rotation instead of trusting its retired ID (terminal=%s)", async (terminal) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		Object.assign(row, {
			status: "FAILED",
			configuration: {
				createAttempted: true,
				firstRemovalAttemptAt: T0.toISOString(),
			},
			providerWebhookId: "retired",
			deletedAt: T0,
			registeredAt: T0,
			lastDeliveryAt: T0,
		});
		h.advance(3000);
		if (terminal) (h.db.jobs[0] as Row).status = "FINISHED";
		vi.spyOn(h.provider.api, "findOwned").mockResolvedValue(["replacement"]);
		await h.registrar.tick();
		expect(row).toMatchObject({
			providerWebhookId: "replacement",
			registeredAt: terminal ? null : new Date(+T0 + 3000),
			lastDeliveryAt: null,
			status: terminal ? "DELETED" : "ACTIVE",
		});
		expect((row.configuration as Row).firstRemovalAttemptAt).toBe(
			terminal ? new Date(+T0 + 3000).toISOString() : undefined,
		);
		expect(
			h.provider.removed
				.filter((call) => call.kind === "finished")
				.map((call) => call.webhookId),
		).toEqual(terminal ? ["replacement"] : []);
		expect(h.provider.created).toHaveLength(4);
	});
	it.each([
		"DELETED",
		"SKIPPED",
	])("normalizes a legacy %s replacement crash on preflight without resending or touching another owner", async (status) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		job(h.db, "other", second, "RUNNING");
		await h.registrar.tick();
		const stale = {
			status,
			providerWebhookId: "retired",
			configuration: { createAttempted: true },
			claimedUntil: T0,
			deletedAt: T0,
		};
		const rows = h.db.registrations.filter((r) => r.kind === "finished");
		for (const r of rows) Object.assign(r, stale);
		const row = rows.find((r) => r.encodingId === encId) as Row;
		const url = row.url;
		const other = rows.find((r) => r.encodingId === second) as Row;
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			claimedUntil: null,
			deletedAt: null,
			registeredAt: null,
			lastDeliveryAt: null,
			url,
		});
		expect(other).toMatchObject(stale);
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(h.provider.created).toHaveLength(8);
		vi.spyOn(h.provider.api, "findOwned").mockResolvedValue(["replacement"]);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "ACTIVE",
			providerWebhookId: "replacement",
			url,
		});
		expect(other).toMatchObject({
			status: "ACTIVE",
			providerWebhookId: "replacement",
		});
		expect(h.provider.created).toHaveLength(8);
	});
	it.each([
		true,
		false,
	])("protects legacy DELETED POST evidence from TTL prune and reconciles only the replacement after expiry (terminal=%s)", async (terminal) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		if (terminal) (h.db.jobs[0] as Row).status = "FINISHED";
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		const url = row.url;
		const stale = {
			status: "DELETED",
			providerWebhookId: "retired",
			configuration: { createAttempted: true },
			claimedUntil: new Date(T0.getTime() + 1000),
			deletedAt: new Date(T0.getTime() - REGISTRATION_TOMBSTONE_TTL_MS - 1),
		};
		Object.assign(row, stale);
		const lookup = vi
			.spyOn(h.provider.api, "findOwned")
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce(["replacement"]);
		await h.registrar.tick();
		expect(lookup).not.toHaveBeenCalled();
		expect(h.db.registrations).toContain(row);
		expect(row).toMatchObject(stale);
		h.advance(1001);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			claimedUntil: null,
			deletedAt: null,
			url,
		});
		expect(lookup).toHaveBeenCalledTimes(1);
		h.advance(121_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: terminal ? "DELETED" : "ACTIVE",
			providerWebhookId: "replacement",
			url,
		});
		expect(
			h.provider.removed
				.filter((entry) => entry.kind === "finished")
				.map((entry) => entry.webhookId),
		).toEqual(terminal ? ["replacement"] : []);
		expect(h.provider.created).toHaveLength(4);
	});
	it("keeps a finalized unclaimed legacy deletion eligible for TTL pruning", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		Object.assign(row, {
			status: "DELETED",
			providerWebhookId: "retired",
			configuration: { createAttempted: true },
			claimedUntil: null,
			deletedAt: new Date(T0.getTime() - REGISTRATION_TOMBSTONE_TTL_MS - 1),
		});
		const result = await h.registrar.tick();
		expect(result.pruned).toBe(1);
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(h.db.registrations).not.toContain(row);
	});
	it("never looks up or deletes an unresolved legacy rotation via a newly selected credential", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find((r) => r.kind === "finished") as Row;
		Object.assign(row, {
			status: "FAILED",
			configuration: { createAttempted: true },
			providerWebhookId: "retired",
			deletedAt: T0,
		});
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.provider.api.resourceScopeVersion = "new";
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			note: "provider: account scope changed",
		});
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(h.provider.removed).toEqual([]);
	});
	it("retires the replaced Live encoder on an RTMP rebuild without waiting for the new airing to finish", async () => {
		const h = harness();
		h.db.channels.push({ id: "channel", bitmovinAccountId: ACCOUNT });
		const run = {
			createdAt: T0,
			id: "run",
			liveChannelId: "channel",
			status: "PROVISIONING",
			bitmovinEncodingId: encId,
		};
		h.db.runs.push(run);
		await h.registrar.registerFor({ liveChannelRunId: "run" });
		expect(h.provider.created).toHaveLength(5);
		run.bitmovinEncodingId = second;
		await h.registrar.tick();
		expect(h.provider.removed).toHaveLength(5);
		expect(h.provider.removed.every((call) => call.encodingId === encId)).toBe(
			true,
		);
		expect(
			h.db.registrations
				.filter((row) => row.status === "ACTIVE")
				.map((row) => row.encodingId),
		).toEqual(Array(5).fill(second));
	});
	it("keeps a rotated receiver pending until its provider ID is durable, and resumes the same intent after a crash", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		const row = h.db.registrations.find(
			(r) => r.kind === "encodingStatusChanged",
		) as Row;
		const oldUrl = row.url;
		row.configuration = { createAttempted: true, stages: [{ stage: "old" }] };
		row.lastDeliveryAt = T0;
		let intent: Row | undefined;
		const create = h.provider.api.create;
		h.provider.api.create = async (id, kind, payload) => {
			if (kind === "encodingStatusChanged") intent = structuredClone(row);
			return create(id, kind, payload);
		};
		h.advance(2_000);
		h.setIngress("https://b.trycloudflare.com");
		await h.registrar.tick();
		expect(intent).toMatchObject({
			status: "SKIPPED",
			deletedAt: null,
			providerWebhookId: null,
			lastDeliveryAt: null,
			configuration: { createAttempted: true },
		});
		expect(intent?.url).not.toBe(oldUrl);
		expect(intent?.configuration).toEqual({
			createAttempted: true,
			historyEpoch: "initial",
			historyStartedAt: new Date(+T0 + 2_000).toISOString(),
			resourceScopeVersion: "one",
		});
		// Simulate a crash between POST and the successful DB update.
		Object.assign(row, intent);
		h.advance(61_000);
		vi.spyOn(h.provider.api, "findOwned").mockResolvedValue(["recovered"]);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "ACTIVE",
			url: intent?.url,
			providerWebhookId: "recovered",
			configuration: { historyStartedAt: new Date(+T0 + 2_000).toISOString() },
		});
		expect(h.provider.created).toHaveLength(8);
	});
	it.each([
		true,
		false,
	])("recovers a concurrent insert only when visible to this tenant (visible=%s)", async (visible) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		const table = h.db.prisma.webhookRegistration as unknown as {
			upsert(args: Row): Promise<Row>;
		};
		const upsert = table.upsert.bind(table);
		vi.spyOn(table, "upsert").mockImplementationOnce(async (args) => {
			if (visible) await upsert(args);
			throw Object.assign(new Error("simultaneous create"), { code: "P2002" });
		});
		await h.registrar.registerFor({ encodingJobId: "job" });
		expect(h.provider.created.map((r) => r.kind)).toEqual(
			visible ? VOD_KINDS : VOD_KINDS.slice(1),
		);
		expect(h.db.registrations.every((r) => r.status === "ACTIVE")).toBe(true);
	});
	it("recovers an uncertain creation by URL and keeps the registration secret out of logs", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.registerFor({ encodingJobId: "job" });
		const r = h.db.registrations.find(
			(row) => row.kind === "encodingStatusChanged",
		) as Row;
		const url = r.url;
		expect(r.status).toBe("FAILED");
		const configuration = {
			createAttempted: true,
			stages: [{ stage: "current" }],
		};
		r.configuration = configuration;
		h.advance(61_000);
		const find = vi
			.spyOn(h.provider.api, "findOwned")
			.mockResolvedValue(["already-created"]);
		await h.registrar.tick();
		expect(find).toHaveBeenCalledWith(
			encId,
			"encodingStatusChanged",
			url,
			expect.any(Function),
			configuration,
		);
		expect(r).toMatchObject({
			url,
			status: "ACTIVE",
			providerWebhookId: "already-created",
			configuration,
		});
		expect(h.provider.removed).toEqual([]);
		expect(h.provider.created).toHaveLength(3);
		expect(JSON.stringify(h.log.mock.calls)).not.toContain(url);
	});
	it("does not send a new POST after a slow lookup outlives its claim", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		h.provider.lostCreate.clear();
		h.advance(61_000);
		vi.spyOn(h.provider.api, "findOwned").mockImplementationOnce(async () => {
			h.advance(61_000);
			return [];
		});
		await h.registrar.tick();
		expect(h.provider.created).toHaveLength(3);
		h.advance(121_000);
		await h.registrar.tick();
		expect(h.provider.created).toHaveLength(3);
	});
	it.each([
		400, 401, 403, 404, 422, 429,
	])("allows replay only after a definitive CREATE refusal (HTTP %i)", async (httpStatusCode) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		vi.spyOn(h.provider.api, "create").mockRejectedValueOnce(
			Object.assign(new Error("refused"), { httpStatusCode }),
		);
		await h.registrar.tick();
		expect(h.db.registrations[0]).toMatchObject({
			status: "FAILED",
			configuration: { createAttempted: false },
		});
		h.advance(61_000);
		await h.registrar.tick();
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		expect(h.db.registrations[0]).toMatchObject({
			status: "ACTIVE",
			configuration: { createAttempted: true },
		});
	});
	it("retries a pre-send credential failure without treating it as a lost POST", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.providerFor.mockRejectedValueOnce(new Error("credentials unavailable"));
		expect((await h.registrar.tick()).failed).toBe(4);
		h.advance(61_000);
		expect((await h.registrar.tick()).registered).toBe(4);
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
	});
	it.each([
		408, 409, 500, 503,
	])("never re-POSTs a possible delayed commit (HTTP %i), even after an empty or non-unique listing", async (httpStatusCode) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		const send = vi
			.spyOn(h.provider.api, "create")
			.mockRejectedValueOnce(
				Object.assign(new Error("lost"), { httpStatusCode }),
			);
		await h.registrar.tick();
		const row = h.db.registrations[0] as Row;
		const url = row.url;
		const find = vi
			.spyOn(h.provider.api, "findOwned")
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce(["a", "b"])
			.mockResolvedValueOnce(["committed"]);
		h.advance(61_000);
		await h.registrar.registerFor({ encodingJobId: "job" });
		await h.registrar.tick();
		expect(row).toMatchObject({
			url,
			status: "FAILED",
			attempts: 2,
			providerWebhookId: null,
		});
		h.advance(121_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			url,
			status: "FAILED",
			attempts: 3,
			providerWebhookId: null,
		});
		expect(h.provider.removed).toEqual([]);
		h.advance(241_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			url,
			status: "ACTIVE",
			providerWebhookId: "committed",
		});
		expect(send).toHaveBeenCalledTimes(4);
		expect(find).toHaveBeenCalledTimes(3);
	});
	it("retains a lost CREATE past terminal and records the single provider ID before retrying a failed DELETE", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		const row = h.db.registrations.find(
			(r) => r.kind === "encodingStatusChanged",
		) as Row;
		const url = row.url;
		(h.db.jobs[0] as Row).status = "FINISHED";
		const find = vi
			.spyOn(h.provider.api, "findOwned")
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce(["a", "b"])
			.mockResolvedValueOnce(["late"]);
		h.advance(61_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			url,
		});
		h.advance(121_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			url,
		});
		expect(h.provider.removed).toHaveLength(3);
		h.advance(241_000);
		h.provider.failRemove.add("late");
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "FAILED",
			providerWebhookId: "late",
			url,
		});
		h.provider.failRemove.clear();
		h.advance(481_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			status: "DELETED",
			providerWebhookId: "late",
			url,
		});
		expect(find).toHaveBeenCalledTimes(3);
		expect(h.provider.removed.at(-1)).toMatchObject({ webhookId: "late" });
	});
	it("backs off pending and active hooks after a credential change, without blocking other accounts", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		const before = h.db.registrations.map((r) => [r.providerWebhookId, r.url]);
		(h.db.jobs[0] as Row).bitmovinAccount = {
			resourceScopeVersion: "new-version",
		};
		job(h.db, "other", second, "RUNNING", ACCOUNT_B);
		h.providerFor.mockClear();
		h.advance(61_000);
		const result = await h.registrar.tick();
		expect(result).toMatchObject({ failed: 4, registered: 4 });
		expect(h.providerFor.mock.calls).toEqual([[ACCOUNT_B]]);
		expect(h.provider.removed).toEqual([]);
		expect(h.provider.api.findOwned).not.toHaveBeenCalled();
		const stale = h.db.registrations.slice(0, 4);
		expect(stale.map((r) => [r.providerWebhookId, r.url])).toEqual(before);
		expect(
			stale.every(
				(r) =>
					r.status === "FAILED" && r.note === "provider: account scope changed",
			),
		).toBe(true);
	});
	it("does not delete through credentials that changed after the owner read", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		await h.registrar.tick();
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.provider.api.resourceScopeVersion = "new-version";
		expect((await h.registrar.tick()).failed).toBe(4);
		expect(h.provider.removed).toEqual([]);
	});
	it("retains an unseen commit over an ingress change and only replaces after positive retirement", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		h.provider.lostCreate.clear();
		const row = h.db.registrations.find(
			(r) => r.kind === "encodingStatusChanged",
		) as Row;
		const url = row.url;
		h.setIngress("https://b.trycloudflare.com");
		h.advance(61_000);
		await h.registrar.tick();
		expect(row).toMatchObject({
			url,
			status: "FAILED",
			providerWebhookId: null,
		});
		vi.spyOn(h.provider.api, "findOwned").mockResolvedValue(["late"]);
		h.advance(121_000);
		await h.registrar.tick();
		expect(h.provider.removed.at(-1)).toMatchObject({ webhookId: "late" });
		expect(row.status).toBe("ACTIVE");
		expect(row.url).not.toBe(url);
	});
	it("retires completed and orphan no-ingress rows locally and prunes them after the retention period", async () => {
		const h = harness(null);
		job(h.db, "complete", encId, "RUNNING");
		job(h.db, "orphan", second, "RUNNING");
		expect((await h.registrar.tick()).skipped).toBe(8);
		expect((await h.registrar.tick()).retired).toBe(0);
		(h.db.jobs[0] as Row).status = "FINISHED";
		h.db.jobs.pop();
		for (const item of h.db.registrations)
			if (item.encodingJobId === "orphan") item.encodingJobId = null;
		expect((await h.registrar.tick()).retired).toBe(8);
		h.advance(REGISTRATION_TOMBSTONE_TTL_MS + 1);
		expect((await h.registrar.tick()).pruned).toBe(8);
		expect(h.db.registrations).toEqual([]);
		expect(h.providerFor).not.toHaveBeenCalled();
	});
	it("can reach a matching subscription on page 45 without consuming the normal 40-operation budget", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		h.advance(61_000);
		const pages: boolean[] = [];
		vi.spyOn(h.provider.api, "findOwned").mockImplementationOnce(
			async (_id, _kind, _url, more) => {
				for (let i = 1; i < 45; i++) pages.push(more());
				return ["page-45"];
			},
		);
		expect((await h.registrar.tick()).registered).toBe(1);
		expect(pages).toEqual(Array(44).fill(true));
	});
	it("allows a second large scan to proceed the next sweep when the first had no match", async () => {
		const h = harness();
		job(h.db, "one", encId, "RUNNING");
		job(h.db, "two", second, "RUNNING");
		for (const id of [encId, second])
			h.provider.lostCreate.add(`${id}/encodingStatusChanged`);
		await h.registrar.tick();
		h.advance(61_000);
		const pages: boolean[] = [];
		const find = vi
			.spyOn(h.provider.api, "findOwned")
			.mockImplementation(async (id, _kind, _url, more) => {
				for (let i = 1; i < 100; i++) pages.push(more());
				return id === second ? ["later"] : [];
			});
		const first = await h.registrar.tick();
		expect(first).toMatchObject({ failed: 1, budgetExhausted: true });
		expect(find).toHaveBeenCalledTimes(1);
		h.advance(10_000);
		expect((await h.registrar.tick()).registered).toBe(1);
		expect(find).toHaveBeenCalledTimes(2);
		expect(pages).toEqual(Array(198).fill(true));
	});
	it.each([
		false,
		true,
	])("journals a partial account scan by claim and clears the cursor only after adoption (terminal=%s)", async (terminal) => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		const r = h.db.registrations.find(
			(row) => row.kind === "encodingStatusChanged",
		) as Row;
		const url = r.url;
		if (terminal) (h.db.jobs[0] as Row).status = "FINISHED";
		const cursor = {
			binding: "hash",
			offset: 10000,
			total: 10001,
			boundary: "digest",
			candidate: null,
			candidateHash: null,
		};
		const recover = vi
			.spyOn(h.provider.api, "findOwned")
			.mockResolvedValueOnce({ resume: cursor })
			.mockResolvedValueOnce(["confirmed"]);
		h.advance(61_000);
		await h.registrar.tick();
		expect(r).toMatchObject({
			status: "FAILED",
			providerWebhookId: null,
			url,
			claimedUntil: null,
			configuration: {
				createAttempted: true,
				resourceScopeVersion: "one",
				notificationCursor: cursor,
			},
		});
		expect(
			h.provider.removed.find((call) => call.kind === "encodingStatusChanged"),
		).toBeUndefined();
		const stored = structuredClone(r.configuration);
		h.advance(61_000);
		await h.registrar.tick();
		expect(recover).toHaveBeenLastCalledWith(
			encId,
			"encodingStatusChanged",
			url,
			expect.any(Function),
			stored,
		);
		expect(r).toMatchObject({
			status: terminal ? "DELETED" : "ACTIVE",
			providerWebhookId: "confirmed",
		});
		expect(r.configuration).not.toHaveProperty("notificationCursor");
		expect(h.provider.created).toHaveLength(3);
	});
	it("holds on to an uncertain URL during an ingress outage and reconciles the remote hook after terminal", async () => {
		const h = harness();
		job(h.db, "job", encId, "RUNNING");
		h.provider.lostCreate.add(`${encId}/encodingStatusChanged`);
		await h.registrar.tick();
		const r = h.db.registrations.find(
			(row) => row.kind === "encodingStatusChanged",
		) as Row;
		const url = r.url;
		h.advance(61_000);
		h.setIngress(null);
		await h.registrar.tick();
		expect(r).toMatchObject({ status: "FAILED", url });
		(h.db.jobs[0] as Row).status = "CANCELED";
		vi.spyOn(h.provider.api, "findOwned").mockResolvedValue(["remote"]);
		await h.registrar.tick();
		expect(r).toMatchObject({ status: "DELETED", providerWebhookId: "remote" });
		expect(h.provider.removed).toContainEqual({
			encodingId: encId,
			kind: "encodingStatusChanged",
			webhookId: "remote",
		});
	});
	it("does not claim or refresh an existing registration belonging to another job/account", async () => {
		const h = harness();
		job(h.db, "foreign", encId, "RUNNING", ACCOUNT_B);
		await h.registrar.tick();
		h.db.registrations.forEach((x) => {
			x.status = "FAILED";
		});
		const before = structuredClone(h.db.registrations);
		job(h.db, "ours", encId, "RUNNING");
		await h.registrar.registerFor({ encodingJobId: "ours" });
		expect(h.db.registrations).toEqual(before);
		expect(h.provider.created).toHaveLength(4);
	});
	it("interleaving pre-start triggers, sweeps and repeated terminal observations never doubles a CREATE or DELETE", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom("preflight", "sweep", "concurrent"), {
					minLength: 1,
					maxLength: 7,
				}),
				fc.constantFrom("FINISHED", "ERROR", "CANCELED", "QC_FAILED"),
				async (order, terminal) => {
					const h = harness();
					job(h.db, "job", encId, "RUNNING");
					(h.db.jobs[0] as Row).stepLog = [
						completed("CREATE_MANIFEST_DASH", manifestId),
					];
					const trigger = () =>
						h.registrar.registerFor({ encodingJobId: "job" });
					for (const action of order) {
						if (action === "concurrent")
							await Promise.all([h.registrar.tick(), trigger(), trigger()]);
						else if (action === "sweep") await h.registrar.tick();
						else await trigger();
						h.advance(1000);
					}
					expect(h.provider.created).toHaveLength(6);
					expect(new Set(h.provider.created.map((x) => x.kind)).size).toBe(6);
					(h.db.jobs[0] as Row).status = terminal;
					await Promise.all([
						h.registrar.tick(),
						h.registrar.tick(),
						trigger(),
					]);
					await h.registrar.tick();
					expect(h.provider.created).toHaveLength(6);
					expect(h.provider.removed).toHaveLength(6);
					expect(new Set(h.provider.removed.map((x) => x.webhookId)).size).toBe(
						6,
					);
					expect(h.db.registrations.every((r) => r.status === "DELETED")).toBe(
						true,
					);
				},
			),
			{ numRuns: 40 },
		);
	});
});
