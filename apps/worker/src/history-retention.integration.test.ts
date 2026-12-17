import { randomUUID } from "node:crypto";
import { summarizeRunHeartbeats } from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pruneTenantHistory } from "./history-retention";
import { createInspectionPrune } from "./inspect/prune";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const policy = {
	ACCESS_EVENT_RETENTION_DAYS: 30,
	AUDIT_READ_RETENTION_DAYS: 180,
	ALERT_EVENT_RETENTION_DAYS: 90,
	STARTUP_SAMPLE_RETENTION_DAYS: 365,
};

describe.runIf(Boolean(adminUrl && appUrl))(
	"Tenant history retention on PostgreSQL",
	() => {
		const ids = [randomUUID(), randomUUID()] as const;
		let admin: AppPrismaClient,
			app: AppPrismaClient,
			a: AppPrismaClient,
			b: AppPrismaClient;
		let stale: Date;
		beforeAll(async () => {
			for (const url of [adminUrl, appUrl]) {
				const parsed = new URL(url ?? "");
				expect(parsed.hostname).toBe("127.0.0.1");
				expect(parsed.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
			}
			admin = createPrismaClient(adminUrl);
			app = createPrismaClient(appUrl);
			a = createTenantPrismaClient(app, ids[0]);
			b = createTenantPrismaClient(app, ids[1]);
			await admin.organization.createMany({
				data: ids.map((id) => ({ id, name: "Retention", slug: id })),
			});
			const [row] = await a.$queryRaw<
				{ at: Date }[]
			>`SELECT (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '366 days' AS at`;
			if (!row) throw new Error("Missing DB clock");
			stale = row.at;
		});
		afterAll(async () => {
			if (!admin) return;
			const where = { organizationId: { in: [...ids] } };
			try {
				await admin.appSetting.deleteMany({ where });
				await admin.credential.deleteMany({ where });
				await admin.alertEvent.deleteMany({ where });
				await admin.alertRule.deleteMany({ where });
				await admin.liveChannel.deleteMany({ where });
				await admin.accessEvent.deleteMany({ where });
				await admin.auditLog.deleteMany({ where });
				await admin.startupSample.deleteMany({ where });
				await admin.organization.deleteMany({
					where: { id: where.organizationId },
				});
			} finally {
				await Promise.all([admin.$disconnect(), app.$disconnect()]);
			}
		});

		it("times out inspection pruning under the deployment lock and retries only expired rows in its tenant", async () => {
			const seed = async (client: AppPrismaClient, times: Date[]) => {
				const { id: credentialId } = await client.credential.create({
					data: {
						label: "Retention",
						provider: "AWS_S3",
						encryptedSecret: "fixture",
					},
				});
				await client.storageInspection.createMany({
					data: times.map((createdAt) => ({
						credentialId,
						bucket: "inputs",
						objectKey: "clip.mov",
						status: "FINISHED" as const,
						createdAt,
					})),
				});
			};
			const cutoff = stale;
			const expired = new Date(+cutoff - 1);
			const fresh = new Date(+cutoff + 1);
			await seed(a, [expired, cutoff, fresh]);
			await seed(b, [expired]);
			const prune = createInspectionPrune({
				prisma: a,
				retentionDays: 1,
				now: () => new Date(+cutoff + 86_400_000).toISOString(),
			});

			let attempt: Promise<number> | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await admin.$transaction(
					async (tx) => {
						// Same lock mode as deploy/main/watch_admission.py. Allow a
						// concurrent fixture's credential cascade to finish first.
						await tx.$executeRaw`LOCK TABLE ONLY public."StorageInspection" IN EXCLUSIVE MODE`;
						attempt = prune();
						const deadline = new Promise<never>((_, reject) => {
							timer = setTimeout(
								() =>
									reject(new Error("Inspection prune still waiting after 2s")),
								2_000,
							);
						});
						await expect(Promise.race([attempt, deadline])).rejects.toThrow(
							/55P03|lock timeout/i,
						);
						expect(
							await tx.storageInspection.count({
								where: { organizationId: { in: [...ids] } },
							}),
						).toBe(4);
					},
					{ statementTimeoutMs: 1_500 },
				);
			} finally {
				clearTimeout(timer);
				// On a regression, release the lock before draining the blocked DELETE.
				if (attempt) await Promise.allSettled([attempt]);
			}

			await expect(prune()).resolves.toBe(1);
			expect(
				await a.storageInspection.findMany({
					select: { createdAt: true },
					orderBy: { createdAt: "asc" },
				}),
			).toEqual([{ createdAt: cutoff }, { createdAt: fresh }]);
			expect(
				await b.storageInspection.findMany({ select: { createdAt: true } }),
			).toEqual([{ createdAt: expired }]);
		});

		it("limits each tenant batch, skips locked rows, and preserves write provenance and recent records", async () => {
			const fields = {
				actor: "test",
				userDisplayName: "Sample",
				clientIp: "192.0.2.10",
				method: "GET",
				path: "/",
				statusCode: 200,
			};
			const old = { ...fields, createdAt: stale };
			const first = await a.accessEvent.create({
				data: { ...old, createdAt: new Date(stale.getTime() - 1) },
			});
			await a.accessEvent.createMany({
				data: Array.from({ length: 501 }, () => old),
			});
			const fresh = await a.accessEvent.create({ data: fields });
			const other = await b.accessEvent.create({ data: old });
			await a.auditLog.createMany({
				data: [
					{ method: "GET", path: "/api/status", at: stale },
					{ method: "HEAD", path: "/api/status", at: stale },
					{ method: "GET", path: "/api/status" },
					{ method: "POLICY", path: "worker:alert-default-seed", at: stale },
					{ method: "POST", path: "/encoding/encodings", at: stale },
					{ method: "BLOCK", path: "worker:file-qc-publication", at: stale },
				],
			});
			// Older retained writes must not be repeatedly scanned ahead of
			// a small number of expirable reads in every two-second pass.
			await a.$executeRaw`INSERT INTO "AuditLog" (id, method, path, at)
			SELECT gen_random_uuid(), 'POST', '/protected', ${stale}::timestamp - INTERVAL '1 day'
			FROM generate_series(1, 10000)`;
			await admin.$executeRaw`ANALYZE "AuditLog"`;
			const plan = await app.$transaction(async (tx) => {
				await tx.$executeRaw`SELECT set_config('bitovp.organization_id', ${ids[0]}, true)`;
				return tx.$queryRaw`EXPLAIN (FORMAT JSON)
				SELECT h.id FROM "AuditLog" h
				WHERE h."organizationId" = ${ids[0]}::uuid
				AND h.at < (statement_timestamp() AT TIME ZONE 'UTC') - ${180}::integer * INTERVAL '1 day'
				AND h.method IN ('GET','HEAD') AND h.path NOT LIKE 'worker:alert-default-seed%'
				ORDER BY h.at, h.id LIMIT ${500} FOR UPDATE OF h SKIP LOCKED`;
			});
			expect(JSON.stringify(plan)).toContain("AuditLog_expirable_reads_idx");
			await expect(pruneTenantHistory(app, policy)).rejects.toThrow(
				/tenant context/,
			);
			await expect(
				pruneTenantHistory(a, { ACCESS_EVENT_RETENTION_DAYS: 0 }),
			).resolves.toEqual({ heartbeat: 0 });
			expect(await a.accessEvent.count()).toBe(503);
			await a.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT id FROM "AccessEvent" WHERE id=${first.id}::uuid FOR UPDATE`;
				expect(await pruneTenantHistory(a, policy)).toMatchObject({
					access: 500,
					audit: 2,
				});
				expect(
					await a.accessEvent.findUnique({ where: { id: first.id } }),
				).toMatchObject(first);
			});
			expect(await pruneTenantHistory(a, policy)).toMatchObject({
				access: 2,
				audit: 0,
			});
			expect(await a.auditLog.count()).toBe(10004);
			expect(await a.accessEvent.findMany()).toEqual([fresh]);
			expect(await b.accessEvent.findMany()).toEqual([other]);
		});
		it("keeps open and recently resolved alerts, pending summaries, cleanup failures and active runs", async () => {
			const stopped = await a.liveChannel.create({
				data: { name: "Stopped", status: "STOPPED", plan: {} },
			});
			const active = await a.liveChannel.create({
				data: { name: "Active", status: "RUNNING", plan: {} },
			});
			const liveChannelId = stopped.id;
			const rule = await a.alertRule.create({
				data: { liveChannelId, metric: "HEARTBEAT_STALE" },
			});
			const alert = {
				liveChannelId,
				ruleId: rule.id,
				openedAt: stale,
				context: {},
			};
			await a.alertEvent.createMany({
				data: [
					alert,
					{ ...alert, resolvedAt: new Date() },
					{ ...alert, resolvedAt: stale },
				],
			});
			const ended = {
				liveChannelId,
				status: "STOPPED" as const,
				endedAt: stale,
				outputPrefix: "",
			};
			const summary = summarizeRunHeartbeats(
				[{ at: stale, raw: {}, deltas: {} }],
				{ computedAt: new Date().toISOString() },
			);
			const done = await a.liveChannelRun.create({
				data: {
					...ended,
					seq: 1,
					heartbeatSummaryAt: stale,
					heartbeatSummary: summary,
				},
			});
			const pending = await a.liveChannelRun.create({
				data: { ...ended, seq: 2 },
			});
			const running = await a.liveChannelRun.create({
				data: {
					liveChannelId: active.id,
					status: "RUNNING",
					seq: 1,
					outputPrefix: "",
				},
			});
			const beat = { liveChannelId, at: stale, raw: {}, deltas: {} };
			await a.liveHeartbeat.createMany({
				data: [
					beat,
					{ ...beat, liveChannelRunId: done.id },
					{ ...beat, liveChannelRunId: done.id, at: new Date() },
					{ ...beat, liveChannelRunId: pending.id },
					{ ...beat, liveChannelId: active.id, liveChannelRunId: running.id },
				],
			});
			// Retrying an ERROR run without terminal evidence clears its summary
			// and may fail before a replacement heartbeat is available.
			const failed = await a.liveChannel.create({
				data: { name: "Retryable", status: "ERROR", plan: {} },
			});
			const retryable = await a.liveChannelRun.create({
				data: {
					...ended,
					liveChannelId: failed.id,
					status: "ERROR",
					seq: 1,
					heartbeatSummary: summary,
					heartbeatSummaryAt: stale,
				},
			});
			const malformed = await a.liveChannelRun.create({
				data: {
					...ended,
					seq: 3,
					heartbeatSummary: { ...summary, packets: null },
					heartbeatSummaryAt: stale,
				},
			});
			const empty = await a.liveChannelRun.create({
				data: {
					...ended,
					seq: 4,
					heartbeatSummary: summarizeRunHeartbeats([], {
						computedAt: new Date().toISOString(),
					}),
					heartbeatSummaryAt: stale,
				},
			});
			await a.liveHeartbeat.createMany({
				data: [
					{ ...beat, liveChannelId: failed.id, liveChannelRunId: retryable.id },
					{ ...beat, liveChannelRunId: malformed.id },
					{ ...beat, liveChannelRunId: empty.id },
				],
			});
			const sample = {
				cloudRegion: "fixture",
				source: "CHANNEL" as const,
				outcome: "RUNNING" as const,
				observedAt: stale,
			};
			await a.startupSample.createMany({
				data: [
					sample,
					{ ...sample, liveChannelRunId: done.id },
					{ ...sample, liveChannelRunId: randomUUID() },
					{ ...sample, cleanupError: "pending" },
					{ ...sample, liveChannelRunId: running.id },
					{ ...sample, observedAt: new Date() },
				],
			});
			expect(await pruneTenantHistory(a, policy)).toMatchObject({
				alert: 1,
				startup: 3,
				heartbeat: 2,
			});
			expect(await a.alertEvent.count()).toBe(2);
			expect(await a.alertEvent.count({ where: { resolvedAt: null } })).toBe(1);
			expect(await a.startupSample.count()).toBe(3);
			expect(await a.liveHeartbeat.count()).toBe(6);
			for (const run of [retryable, malformed, empty]) {
				expect(
					await a.liveHeartbeat.count({ where: { liveChannelRunId: run.id } }),
				).toBe(1);
			}
			expect(
				await a.liveHeartbeat.count({
					where: { liveChannelRunId: pending.id },
				}),
			).toBe(1);
			expect(
				await a.liveHeartbeat.count({
					where: { liveChannelRunId: running.id },
				}),
			).toBe(1);
			await a.liveChannelRun.update({
				where: { id: pending.id },
				data: {
					heartbeatSummaryAt: new Date(),
					heartbeatSummary: summary,
				},
			});
			expect(await pruneTenantHistory(a, policy)).toMatchObject({
				alert: 0,
				startup: 0,
				heartbeat: 1,
			});
			expect(await pruneTenantHistory(a, policy)).toMatchObject({
				alert: 0,
				startup: 0,
				heartbeat: 0,
			});
			await a.liveChannelRun.update({
				where: { id: retryable.id },
				data: { providerTerminalAt: stale },
			});
			await a.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT id FROM "LiveChannelRun" WHERE id=${retryable.id}::uuid FOR UPDATE`;
				expect(await pruneTenantHistory(a, policy)).toMatchObject({
					heartbeat: 0,
				});
			});
			expect(await pruneTenantHistory(a, policy)).toMatchObject({
				heartbeat: 1,
			});
			expect(
				await a.liveHeartbeat.count({
					where: { liveChannelRunId: retryable.id },
				}),
			).toBe(0);

			// A capped summary can omit the oldest samples of a long run.
			// Another run has a malformed summary that passes the SQL checks.
			const channel = await b.liveChannel.create({
				data: { name: "Long run", status: "STOPPED", plan: {} },
			});
			const covered = await b.liveChannelRun.create({
				data: {
					...ended,
					liveChannelId: channel.id,
					seq: 1,
					heartbeatSummary: summary,
					heartbeatSummaryAt: stale,
				},
			});
			const damaged = await b.liveChannelRun.create({
				data: {
					...ended,
					liveChannelId: channel.id,
					seq: 2,
					heartbeatSummary: {
						...summary,
						firstAt: new Date(stale.getTime() - 1).toISOString(),
						packets: null,
					},
					heartbeatSummaryAt: stale,
				},
			});
			const oldBeat = {
				...beat,
				liveChannelId: channel.id,
				liveChannelRunId: covered.id,
			};
			const before = new Date(stale.getTime() - 1000);
			// The second boundary falls inside a timestamp tie. IDs must
			// advance even when no record in the batch can be deleted.
			await b.liveHeartbeat.createMany({
				data: [
					...Array.from({ length: 501 }, () => ({ ...oldBeat, at: before })),
					...Array.from({ length: 501 }, () => ({
						...oldBeat,
						liveChannelRunId: damaged.id,
						at: new Date(stale.getTime() - 1),
					})),
					oldBeat,
				],
			});
			expect(await pruneTenantHistory(b, {})).toEqual({ heartbeat: 0 });
			await a.liveHeartbeat.create({
				data: { ...beat, at: new Date(before.getTime() - 1) },
			});
			expect(await pruneTenantHistory(a, {})).toEqual({ heartbeat: 1 });
			const nextWorker = createTenantPrismaClient(app, ids[1]);
			expect(await pruneTenantHistory(nextWorker, {})).toEqual({
				heartbeat: 0,
			});
			expect(await pruneTenantHistory(nextWorker, {})).toEqual({
				heartbeat: 1,
			});
			expect(await b.liveHeartbeat.count()).toBe(1002);
			expect(await b.liveHeartbeat.count({ where: { at: stale } })).toBe(0);
			// Once the pass wraps, an older eligible row is visited again.
			await b.liveHeartbeat.create({
				data: {
					...oldBeat,
					liveChannelRunId: null,
					at: new Date(before.getTime() - 1),
				},
			});
			expect(await pruneTenantHistory(b, {})).toEqual({ heartbeat: 1 });
		});
	},
);
