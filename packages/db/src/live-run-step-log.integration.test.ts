import { randomUUID } from "node:crypto";
import { readLiveAutoShutdownUpdate, type StepLogEntry } from "@bitovp/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
} from "./client";
import type { LiveEffectClaimHandle } from "./live-effect-claim";
import {
	appendLiveChannelStepLogEntry,
	appendLiveEffectStepLogEntry,
	replaceLiveRunStepLogSnapshot,
} from "./step-log";
import { createTenantPrismaClient } from "./tenant-client";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const slate: StepLogEntry = {
	step: "slate",
	kind: "SLATE_INSERTED",
	status: "RUNNING",
	payload: {},
	refs: {},
};
function mediaPoint(encodingId: string, step: string): StepLogEntry {
	return {
		step,
		kind: "ESAM_MEDIA_POINT",
		status: "DONE",
		refs: { encodingId },
		payload: { signalCount: 1 },
	};
}
function receipt(requestId: string): StepLogEntry {
	return {
		step: requestId,
		kind: "LIVE_AUTO_SHUTDOWN_UPDATE",
		status: "DONE",
		refs: {},
		payload: {
			requestId,
			configuration: {},
			appliedAt: "2026-10-21T00:00:00.000Z",
		},
	};
}
function barrier() {
	let release = () => {};
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}
async function pid(tx: AppTransactionClient) {
	const [row] = await tx.$queryRaw<
		{ pid: number }[]
	>`SELECT pg_backend_pid() AS pid`;
	if (!row) throw new Error("Missing PostgreSQL backend");
	return row.pid;
}
function instrument(
	client: AppPrismaClient,
	started: (pid: number) => void,
	afterRunWrite?: () => Promise<void>,
): AppPrismaClient {
	return new Proxy(client, {
		get(target, key) {
			if (key === "$transaction")
				return (fn: (tx: AppTransactionClient) => Promise<unknown>) =>
					target.$transaction(
						async (tx) => {
							started(await pid(tx));
							const decorated = new Proxy(tx, {
								get(inner, member) {
									if (member === "$executeRaw")
										return async (
											query: TemplateStringsArray,
											...values: unknown[]
										) => {
											const result = await inner.$executeRaw(query, ...values);
											if (query.join(" ").includes('UPDATE "LiveChannelRun"'))
												await afterRunWrite?.();
											return result;
										};
									const value = Reflect.get(inner, member);
									return typeof value === "function"
										? value.bind(inner)
										: value;
								},
							});
							return fn(decorated);
						},
						{ timeout: 15_000, maxWait: 5_000 },
					);
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
async function reach(ready: Promise<void>, operation: Promise<unknown>) {
	await Promise.race([
		ready,
		operation.then(() => {
			throw new Error("Operation settled before its barrier");
		}),
	]);
}
async function blockedBy(
	admin: AppPrismaClient,
	waiter: number,
	owner: number,
) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const [row] = await admin.$queryRaw<
			{ blocked: boolean }[]
		>`SELECT ${owner}::integer = ANY(pg_blocking_pids(${waiter}::integer)) AS blocked`;
		if (row?.blocked) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Concurrent step-log writer did not wait for its owner");
}

describe.runIf(Boolean(adminUrl && appUrl))(
	"PostgreSQL canonical live stop receipts",
	() => {
		let admin: AppPrismaClient;
		let runtime: AppPrismaClient;
		let tenant: AppPrismaClient;
		const organizationId = randomUUID();
		beforeAll(async () => {
			for (const value of [adminUrl, appUrl]) {
				if (!value)
					throw new Error("Dedicated step-log test URLs are required");
				const url = new URL(value);
				if (
					url.hostname !== "127.0.0.1" ||
					!/^\/bitovp_integration_[a-f0-9]{32}$/.test(url.pathname)
				)
					throw new Error(
						"Step-log tests require a dedicated loopback PostgreSQL fixture",
					);
			}
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(appUrl);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Step-log test",
					slug: organizationId,
				},
			});
			tenant = createTenantPrismaClient(runtime, organizationId);
		});
		afterAll(async () => {
			try {
				if (admin) {
					await admin.liveChannel.deleteMany({ where: { organizationId } });
					await admin.organization.delete({ where: { id: organizationId } });
				}
			} finally {
				await runtime?.$disconnect();
				await admin?.$disconnect();
			}
		});
		async function fixture() {
			const encodingId = `step-log-${randomUUID()}`;
			const channel = await tenant.liveChannel.create({
				data: {
					name: "Step-log test",
					status: "RUNNING",
					plan: {},
					bitmovinEncodingId: encodingId,
					liveEffectFenceVersion: 1,
				},
			});
			const run = await tenant.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					seq: 1,
					status: "RUNNING",
					bitmovinEncodingId: encodingId,
					outputPrefix: "",
				},
			});
			return { channel, run, encodingId };
		}
		type Fixture = Awaited<ReturnType<typeof fixture>>;
		async function claim(
			f: Fixture,
			generation: number,
			state: "AMBIGUOUS" | "DISPATCHING" = "AMBIGUOUS",
		): Promise<LiveEffectClaimHandle> {
			const idempotencyKey = `manual:auto-shutdown:${f.channel.id}:${randomUUID()}`;
			const row = await tenant.liveEffectClaim.create({
				data: {
					liveChannelId: f.channel.id,
					liveChannelRunId: f.run.id,
					providerEncodingId: f.encodingId,
					action: "AUTO_SHUTDOWN_UPDATE",
					generation,
					state,
					idempotencyKey,
					token: randomUUID(),
					ownerId: "step-log-test",
					expiresAt: new Date("2026-10-21T00:20:00.000Z"),
				},
			});
			return {
				id: row.id,
				idempotencyKey,
				token: row.token,
				liveChannelId: f.channel.id,
				liveChannelRunId: f.run.id,
				providerEncodingId: f.encodingId,
				action: "AUTO_SHUTDOWN_UPDATE",
				generation,
				expiresAt: row.expiresAt,
			};
		}
		async function accepted(f: Fixture) {
			const prior = await claim(f, 1);
			const entry = receipt(prior.idempotencyKey);
			expect(await appendLiveEffectStepLogEntry(tenant, prior, entry)).toEqual({
				runUpdated: 1,
				channelUpdated: 0,
			});
			await tenant.liveEffectClaim.update({
				where: { id: prior.id },
				data: { state: "ACKED" },
			});
			return entry;
		}
		async function readRun(id: string) {
			return (
				await tenant.liveChannelRun.findUniqueOrThrow({
					where: { id },
					select: { stepLog: true },
				})
			).stepLog;
		}
		async function readChannel(id: string) {
			return (
				await tenant.liveChannel.findUniqueOrThrow({
					where: { id },
					select: { stepLog: true },
				})
			).stepLog;
		}
		it("keeps ESAM success through stale slate mirrors and preserves matching legacy history exactly once", async () => {
			const { channel, run, encodingId } = await fixture();
			const legacy = mediaPoint(encodingId, "legacy");
			const oldFormat = { ...mediaPoint(encodingId, "no-ref"), refs: {} };
			const point = mediaPoint(encodingId, "point");
			const stale = [oldFormat, legacy, slate];
			const mirror = (snapshot: StepLogEntry[]) =>
				replaceLiveRunStepLogSnapshot(tenant, channel.id, run.id, snapshot);
			await mirror(stale);
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, point, {
					runId: run.id,
					encodingId,
				}),
			).toBe(1);
			expect(await readChannel(channel.id)).toEqual([point]);
			expect(await readRun(run.id)).toEqual([...stale, point]);

			// A slate read the channel before the ESAM response; its mirror lands later.
			await mirror(stale);
			expect(await readRun(run.id)).toEqual([...stale, point]);
			const fresh = [...stale, point, { ...slate, step: "second" }];
			await mirror(fresh);
			expect(await readRun(run.id)).toEqual(fresh);
			// Equal timestamps and redacted bodies do not make separate POSTs one.
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, point, {
					runId: run.id,
					encodingId,
				}),
			).toBe(1);
			await mirror(fresh);
			expect(await readRun(run.id)).toEqual([...fresh, point]);
		});
		it("waits for re-air and records late ESAM only on the original run even while the channel still references its encoder", async () => {
			const { channel, run, encodingId } = await fixture();
			const point = mediaPoint(encodingId, "late");
			const held = barrier();
			const release = barrier();
			const started = barrier();
			let ownerPid = 0;
			let waiterPid = 0;
			const owner = tenant.$transaction(
				async (tx) => {
					ownerPid = await pid(tx);
					await tx.$queryRaw`SELECT id FROM "LiveChannel" WHERE id = ${channel.id}::uuid FOR UPDATE`;
					await tx.liveChannelRun.update({
						where: { id: run.id },
						data: { status: "STOPPED" },
					});
					const next = await tx.liveChannelRun.create({
						data: {
							liveChannelId: channel.id,
							seq: 2,
							status: "CREATED",
							outputPrefix: "",
						},
					});
					held.release();
					await release.ready;
					return next;
				},
				{ timeout: 15_000 },
			);
			let waiter: Promise<number> | undefined;
			try {
				await reach(held.ready, owner);
				waiter = appendLiveChannelStepLogEntry(
					instrument(tenant, (value) => {
						waiterPid = value;
						started.release();
					}),
					channel.id,
					point,
					{ runId: run.id, encodingId },
				);
				await reach(started.ready, waiter);
				await blockedBy(admin, waiterPid, ownerPid);
			} finally {
				release.release();
				await Promise.allSettled([owner, ...(waiter ? [waiter] : [])]);
			}
			const next = await owner;
			expect(await waiter).toBe(1);
			expect(await readRun(run.id)).toEqual([point]);
			expect(await readChannel(channel.id)).toEqual([]);
			// A channel snapshot captured before a re-air must not smuggle this
			// encoding's media points onto the successor.
			await replaceLiveRunStepLogSnapshot(tenant, channel.id, next.id, [
				point,
				slate,
			]);
			expect(await readRun(next.id)).toEqual([slate]);

			// Before run-bound appends, a late response could already have been
			// copied into this run. A clean snapshot must evict it, even if a
			// stale creation step also polluted this run's encoder archive.
			const archivedId = randomUUID();
			const archived = mediaPoint(archivedId, "same-run-before-rebuild");
			const foreign = mediaPoint(randomUUID(), "unowned");
			await tenant.liveChannelRun.update({
				where: { id: next.id },
				data: {
					bitmovinEncodingId: randomUUID(),
					previousProviderEncodingIds: [archivedId, encodingId],
					stepLog: JSON.parse(JSON.stringify([point, archived, foreign])),
				},
			});
			await replaceLiveRunStepLogSnapshot(tenant, channel.id, next.id, [slate]);
			expect(await readRun(next.id)).toEqual([slate, archived]);
			expect(await readRun(run.id)).toEqual([point]);
		}, 20_000);
		it("requires the exact ESAM run, channel and encoder, including an explicitly runless legacy channel", async () => {
			const { channel, run, encodingId } = await fixture();
			const legacyId = randomUUID();
			const legacy = await tenant.liveChannel.create({
				data: {
					name: "Runless test",
					status: "RUNNING",
					plan: {},
					bitmovinEncodingId: legacyId,
				},
			});
			const point = mediaPoint(encodingId, "current");
			const old = mediaPoint(legacyId, "legacy");
			expect(
				await appendLiveChannelStepLogEntry(tenant, legacy.id, point, {
					runId: null,
					encodingId,
				}),
			).toBe(0);
			expect(
				await appendLiveChannelStepLogEntry(tenant, legacy.id, old, {
					runId: null,
					encodingId: legacyId,
				}),
			).toBe(1);
			expect(
				await appendLiveChannelStepLogEntry(tenant, legacy.id, point, {
					runId: run.id,
					encodingId,
				}),
			).toBe(0);
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, old, {
					runId: run.id,
					encodingId: legacyId,
				}),
			).toBe(0);
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, point, {
					runId: randomUUID(),
					encodingId,
				}),
			).toBe(0);
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, point, {
					runId: null,
					encodingId,
				}),
			).toBe(0);
			expect(await readChannel(legacy.id)).toEqual([old]);
			expect(await readRun(run.id)).toEqual([]);
			await tenant.liveChannel.update({
				where: { id: channel.id },
				data: { bitmovinEncodingId: null },
			});
			expect(
				await appendLiveChannelStepLogEntry(tenant, channel.id, point, {
					runId: run.id,
					encodingId,
				}),
			).toBe(1);
			expect(await readRun(run.id)).toEqual([point]);
			expect(await readChannel(channel.id)).toEqual([]);
		});
		it("archives displaced native and AISA encoder IDs without replaying old creation steps", async () => {
			const f = await fixture();
			const create = (kind: string, resourceId: string) => ({
				kind,
				resourceId,
			});
			const remaining = create("CREATE_ENCODING", "B");
			const retired = create("CREATE_ENCODING", "C");
			const analysisEncoder = create("RESOLVE_AISA_LIVE_ENCODING", "D");
			await tenant.liveChannelRun.update({
				where: { id: f.run.id },
				data: {
					stepLog: [
						remaining,
						retired,
						retired,
						analysisEncoder,
						create("CREATE_ENCODING", f.encodingId),
					],
					previousProviderEncodingIds: ["older"],
				},
			});
			for (let i = 0; i < 2; i++)
				await replaceLiveRunStepLogSnapshot(tenant, f.channel.id, f.run.id, [
					remaining,
				]);
			const run = await tenant.liveChannelRun.findUniqueOrThrow({
				where: { id: f.run.id },
			});
			expect(run.stepLog).toEqual([remaining]);
			expect(run.previousProviderEncodingIds).toEqual(["older", "C", "D"]);
		});
		it("retains a run-only late success and every later revision through stale snapshot mirrors", async () => {
			const f = await fixture();
			const prior = await accepted(f);
			await replaceLiveRunStepLogSnapshot(tenant, f.channel.id, f.run.id, [
				slate,
			]);
			expect(
				(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: f.run.id },
					})
				).stepLog,
			).toEqual([slate, prior]);
			await tenant.liveChannel.update({
				where: { id: f.channel.id },
				data: { liveEffectFenceVersion: 2 },
			});
			const next = await claim(f, 2, "DISPATCHING");
			const latest = receipt(next.idempotencyKey);
			expect(await appendLiveEffectStepLogEntry(tenant, next, latest)).toEqual({
				runUpdated: 1,
				channelUpdated: 1,
			});
			await replaceLiveRunStepLogSnapshot(tenant, f.channel.id, f.run.id, [
				prior,
				slate,
			]);
			const row = await tenant.liveChannelRun.findUniqueOrThrow({
				where: { id: f.run.id },
			});
			expect(row.stepLog).toEqual([slate, prior, latest]);
			expect(readLiveAutoShutdownUpdate(row.stepLog)?.requestId).toBe(
				next.idempotencyKey,
			);
		});
		it.each([
			"append",
			"mirror",
		] as const)("preserves the new revision when %s obtains the run lock first", async (first) => {
			const f = await fixture();
			const prior = await accepted(f);
			await tenant.liveChannel.update({
				where: { id: f.channel.id },
				data: { liveEffectFenceVersion: 2 },
			});
			const next = await claim(f, 2, "DISPATCHING");
			const latest = receipt(next.idempotencyKey);
			const held = barrier();
			const release = barrier();
			const waiterStarted = barrier();
			let ownerPid = 0;
			let waiterPid = 0;
			const ownerClient = instrument(
				tenant,
				(value) => {
					ownerPid = value;
				},
				async () => {
					held.release();
					await release.ready;
				},
			);
			const waiterClient = instrument(tenant, (value) => {
				waiterPid = value;
				waiterStarted.release();
			});
			const perform = (client: AppPrismaClient, kind: "append" | "mirror") =>
				kind === "append"
					? appendLiveEffectStepLogEntry(client, next, latest)
					: client.$transaction((tx) =>
							replaceLiveRunStepLogSnapshot(tx, f.channel.id, f.run.id, [
								prior,
								slate,
							]),
						);
			const owner = perform(ownerClient, first);
			let waiter: Promise<unknown> | undefined;
			try {
				await reach(held.ready, owner);
				waiter = perform(
					waiterClient,
					first === "append" ? "mirror" : "append",
				);
				await reach(waiterStarted.ready, waiter);
				await blockedBy(admin, waiterPid, ownerPid);
			} finally {
				release.release();
				await Promise.allSettled([owner, ...(waiter ? [waiter] : [])]);
			}
			await owner;
			await waiter;
			expect(
				(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: f.run.id },
					})
				).stepLog,
			).toEqual([slate, prior, latest]);
		}, 20_000);
		it("does not import old receipts into a successor run or update a mismatched channel", async () => {
			const f = await fixture();
			const prior = await accepted(f);
			await tenant.liveChannelRun.update({
				where: { id: f.run.id },
				data: { status: "STOPPED" },
			});
			const next = await tenant.liveChannelRun.create({
				data: {
					liveChannelId: f.channel.id,
					seq: 2,
					status: "RUNNING",
					bitmovinEncodingId: `step-log-${randomUUID()}`,
					outputPrefix: "",
				},
			});
			expect(
				await replaceLiveRunStepLogSnapshot(tenant, f.channel.id, next.id, [
					prior,
					slate,
				]),
			).toBe(1);
			expect(
				(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: next.id },
					})
				).stepLog,
			).toEqual([slate]);
			expect(
				(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: f.run.id },
					})
				).stepLog,
			).toEqual([prior]);
			expect(
				await replaceLiveRunStepLogSnapshot(tenant, randomUUID(), next.id, []),
			).toBe(0);
		});
	},
);
