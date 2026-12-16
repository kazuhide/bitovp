import { randomUUID } from "node:crypto";
import { verificationRequestSha256 } from "@bitovp/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../generated/client";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
} from "./client";
import { createFileQcJob } from "./file-qc-admission";
import {
	claimFileQcJob,
	failFileQcJob,
	finalizeFileQcJobWithReceipt,
} from "./file-qc-jobs";
import { persistFileQcShadowRun, readFileQcShadowRun } from "./file-qc-shadow";
import { shadowDraft, shadowPayload } from "./file-qc-shadow.fixture";
import { createTenantPrismaClient } from "./tenant-client";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

// Preserve the tenant facade and intercept only the commit boundary.
function intercept(
	client: AppPrismaClient,
	before: (tx: AppTransactionClient) => Promise<void>,
	loseResponse = false,
) {
	return new Proxy(client, {
		get(target, key) {
			if (key !== "$transaction") return Reflect.get(target, key);
			return async (
				run: (tx: AppTransactionClient) => Promise<unknown>,
				options: object,
			) => {
				const result = await target.$transaction(async (tx) => {
					const value = await run(tx);
					await before(tx);
					return value;
				}, options);
				if (loseResponse) throw new Error("Lost commit response");
				return result;
			};
		},
	});
}

describe.runIf(Boolean(adminUrl && appUrl))(
	"File QC parallel observations in PostgreSQL",
	() => {
		const orgA = randomUUID(),
			orgB = randomUUID();
		let admin: AppPrismaClient, runtime: AppPrismaClient;
		let a: AppPrismaClient, b: AppPrismaClient, credentialId: string;
		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(appUrl);
			await admin.organization.createMany({
				data: [orgA, orgB].map((id) => ({
					id,
					name: "Parallel QC test",
					slug: id,
				})),
			});
			a = createTenantPrismaClient(runtime, orgA);
			b = createTenantPrismaClient(runtime, orgB);
			credentialId = (
				await a.credential.create({
					data: {
						label: "QC source",
						provider: "AWS_S3",
						encryptedSecret: "unused",
					},
				})
			).id;
		});
		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId: { in: [orgA, orgB] } };
				await admin.fileQcJob.deleteMany({ where });
				await admin.credential.deleteMany({ where });
				await admin.organization.deleteMany({
					where: { id: where.organizationId },
				});
			} finally {
				await runtime?.$disconnect();
				await admin?.$disconnect();
			}
		});
		const sourceIdentity = { versionId: "parallel-test", size: 42 };
		const input = {
			verdict: "PASS" as const,
			sourceIdentity,
			targetSha256: "b".repeat(64),
			targetBytes: 42n,
			provenance: {},
			structuralProbe: {},
			signalSummary: { completed: true },
			findings: [
				{
					ruleId: "VIDEO_BLACK",
					category: "VIDEO_DEFECT" as const,
					severity: "INFO" as const,
					message: "Fixture",
					measured: { seconds: 1 },
				},
			],
			timeSeries: [
				{
					streamTag: "a0",
					metric: "loudness",
					intervalMs: 1000,
					samplesJson: [-23],
				},
			],
		};
		async function start() {
			const { job } = await createFileQcJob(a, {
				direction: "INTAKE",
				credentialId,
				namespaceId: "s3:aws",
				bucket: "media",
				objectKey: "fixture.mov",
				sourceIdentity,
				profileSnapshot: {
					formatVersion: 1,
					rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
				},
			});
			return claim(job.id);
		}
		async function claim(id: string) {
			const lease = await claimFileQcJob(a, { id, leaseMs: 30000 });
			if (!lease) throw new Error("Expected QC lease");
			return lease;
		}
		async function finish(lease?: Awaited<ReturnType<typeof claim>>) {
			const identity = await finalizeFileQcJobWithReceipt(
				a,
				lease ?? (await start()),
				input,
			);
			if (!identity) throw new Error("Expected committed full job");
			return identity;
		}
		function report(id: string) {
			return a.fileQcJob.findUniqueOrThrow({
				where: { id },
				include: { findings: true, timeSeries: true },
			});
		}

		it("uses committed precision and attempts after capacity wait and takeover, with insert-only replay", async () => {
			const waiting = await start();
			expect(
				await failFileQcJob(a, waiting, {
					error: "wait",
					waitForScratch: true,
				}),
			).toBe(true);
			const old = await claim(waiting.id);
			await a.fileQcJob.update({
				where: { id: old.id },
				data: { leaseUntil: new Date(0) },
			});
			const current = await claim(old.id);
			expect(await finalizeFileQcJobWithReceipt(a, old, input)).toBeNull();
			const identity = await finish(current);
			const before = await report(current.id);
			expect(before).toMatchObject({
				status: "FINISHED",
				attempts: 2,
				leaseToken: null,
				leaseUntil: null,
				verdict: "PASS",
			});
			expect(identity).toEqual({
				organizationId: orgA,
				qcJobId: current.id,
				mode: "FULL",
				attempts: 2,
				finishedAt: before.finishedAt,
				targetSha256: before.targetSha256,
				sourceIdentity: before.sourceIdentity,
				profileSnapshot: before.profileSnapshot,
			});
			const draft = shadowDraft("COMPLETE", [
				shadowPayload(0, [{ seq: 0, title: "映像" }]),
				shadowPayload(1, ["x".repeat(40000)]),
			]);
			const results = await Promise.all([
				persistFileQcShadowRun(a, identity, draft),
				persistFileQcShadowRun(a, identity, {
					...draft,
					payloads: [...draft.payloads].reverse(),
				}),
			]);
			expect(results.sort()).toEqual([
				"ALREADY_PERSISTED_IDENTICAL",
				"PERSISTED",
			]);
			const stored = () =>
				a.fileQcShadowRun.findUniqueOrThrow({
					where: { qcJobId: current.id },
					include: { payloads: { orderBy: { streamIndex: "asc" } } },
				});
			const initial = await stored();
			expect(initial).toMatchObject({
				committedFinishedAt: before.finishedAt,
				committedAttempts: 2,
				sourceIdentityDigest: verificationRequestSha256(sourceIdentity),
				profileDigest: verificationRequestSha256(before.profileSnapshot),
			});
			expect(initial.payloads).toHaveLength(2);
			expect(initial.payloads[1]?.eventsGzip?.byteLength).toBe(
				draft.payloads[1]?.storedBytes,
			);
			expect(
				await persistFileQcShadowRun(a, { ...identity, attempts: 1 }, draft),
			).toBe("REJECTED_IDENTITY_MISMATCH");
			expect(await persistFileQcShadowRun(b, identity, draft)).toBe(
				"REJECTED_IDENTITY_MISMATCH",
			);
			expect(await persistFileQcShadowRun(a, identity, shadowDraft())).toBe(
				"CONFLICT_EXISTING_RUN",
			);
			expect(
				await persistFileQcShadowRun(a, identity, {
					...draft,
					detectorVersions: {
						...draft.detectorVersions,
						ffmpegVersion: "different",
					},
				}),
			).toBe("CONFLICT_EXISTING_RUN");
			expect(await stored()).toEqual(initial);
			expect(await report(current.id)).toEqual(before);
			expect(await readFileQcShadowRun(a, orgA, current.id)).toMatchObject({
				status: "COMPLETE",
				persisted: true,
				payloads: [
					{ eventsJson: [{ seq: 0, title: "映像" }] },
					{ eventsGzip: expect.any(String) },
				],
			});
			// Changing one value in place preserves all counts and byte lengths.
			await a.fileQcShadowPayload.updateMany({
				where: { shadowRunId: initial.id, streamIndex: 0 },
				data: { eventsJson: [{ seq: 1, title: "映像" }] },
			});
			expect(await persistFileQcShadowRun(a, identity, draft)).toBe(
				"CONFLICT_EXISTING_RUN",
			);
			expect((await stored()).payloads[0]?.eventsJson).toEqual([
				{ seq: 1, title: "映像" },
			]);
			expect(await readFileQcShadowRun(a, orgA, current.id)).toMatchObject({
				status: "INVALID_OR_INCOMPLETE",
				reason: "EVIDENCE_MISMATCH",
			});
		});

		it("enforces deferred tenant keys, forced RLS and immutable organization on both tables", async () => {
			const identity = await finish();
			const { qcJobId } = identity;
			await persistFileQcShadowRun(a, identity, shadowDraft());
			const run = await a.fileQcShadowRun.findUniqueOrThrow({
				where: { qcJobId },
			});
			const row = await a.fileQcShadowPayload.findFirstOrThrow({
				where: { shadowRunId: run.id },
			});
			const flags = await admin.$queryRaw<
				{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]
			>`
			SELECT relrowsecurity, relforcerowsecurity FROM pg_class
			WHERE relname IN ('FileQcShadowRun','FileQcShadowPayload')
		`;
			expect(flags).toEqual(
				Array(2).fill({ relrowsecurity: true, relforcerowsecurity: true }),
			);
			const where = { id: run.id };
			expect(await b.fileQcShadowRun.findMany({ where })).toEqual([]);
			expect(
				await b.fileQcShadowPayload.findMany({ where: { id: row.id } }),
			).toEqual([]);
			expect(
				(
					await b.fileQcShadowRun.updateMany({
						where,
						data: { overallStatus: "NOT_APPLICABLE" },
					})
				).count,
			).toBe(0);
			expect(
				(
					await b.fileQcShadowPayload.updateMany({
						where: { id: row.id },
						data: { streamIndex: 8 },
					})
				).count,
			).toBe(0);
			expect(
				(await b.fileQcShadowPayload.deleteMany({ where: { id: row.id } }))
					.count,
			).toBe(0);
			expect((await b.fileQcShadowRun.deleteMany({ where })).count).toBe(0);
			await expect(
				a.fileQcShadowRun.update({ where, data: { organizationId: orgB } }),
			).rejects.toThrow(/ownership is immutable/);
			await expect(
				a.fileQcShadowPayload.update({
					where: { id: row.id },
					data: { organizationId: orgB },
				}),
			).rejects.toThrow(/ownership is immutable/);
			const other = await finish();
			const runCopy = {
				...run,
				id: randomUUID(),
				qcJobId: other.qcJobId,
			} as Prisma.FileQcShadowRunUncheckedCreateInput;
			const payloadCopy = {
				...row,
				id: randomUUID(),
				streamIndex: 1,
			} as Prisma.FileQcShadowPayloadUncheckedCreateInput;
			await expect(b.fileQcShadowRun.create({ data: runCopy })).rejects.toThrow(
				/row-level security/,
			);
			await expect(
				b.fileQcShadowPayload.create({ data: payloadCopy }),
			).rejects.toThrow(/row-level security/);
			for (const insert of [
				async (tx: AppTransactionClient) =>
					tx.fileQcShadowRun.create({
						data: { ...runCopy, organizationId: orgB },
					}),
				async (tx: AppTransactionClient) =>
					tx.fileQcShadowPayload.create({
						data: { ...payloadCopy, organizationId: orgB },
					}),
			]) {
				let inserted = false;
				await expect(
					b.$transaction(async (tx) => {
						await insert(tx);
						inserted = true;
					}),
				).rejects.toMatchObject({ code: "P2003" });
				expect(inserted).toBe(true);
			}
			expect(
				await admin.fileQcShadowRun.count({ where: { id: runCopy.id } }),
			).toBe(0);
			expect(
				await admin.fileQcShadowPayload.count({
					where: { id: payloadCopy.id },
				}),
			).toBe(0);
		});

		it("rejects malformed direct writes and withholds modified evidence on read", async () => {
			const identity = await finish();
			const { qcJobId } = identity;
			await persistFileQcShadowRun(a, identity, shadowDraft());
			const where = { qcJobId };
			const run = await a.fileQcShadowRun.findUniqueOrThrow({ where });
			for (const data of [
				{ overallStatus: "UNKNOWN" },
				{ profileDigest: "Z".repeat(64) },
				{ committedAttempts: 0 },
				{ receiptsJson: [] },
			])
				await expect(a.fileQcShadowRun.update({ where, data })).rejects.toThrow(
					/FileQcShadowRun_receipt_check/,
				);
			for (const data of [
				{ streamIndex: -1 },
				{ eventCount: 1 },
				{ rawBytes: 0 },
				{ storedBytes: 262145 },
				{ eventsGzip: Buffer.from([1]) },
			])
				await expect(
					a.fileQcShadowPayload.updateMany({
						where: { shadowRunId: run.id },
						data,
					}),
				).rejects.toThrow(/FileQcShadowPayload_events_check/);
			await a.fileQcShadowRun.update({
				where,
				data: { payloadDigest: "a".repeat(64) },
			});
			expect(await readFileQcShadowRun(a, orgA, qcJobId)).toEqual({
				qcJobId,
				persisted: true,
				status: "INVALID_OR_INCOMPLETE",
				reason: "EVIDENCE_MISMATCH",
			});
		});

		it("keeps a committed report independent of rollback and lost responses from either transaction", async () => {
			const lease = await start();
			const lost = intercept(a, async () => {}, true);
			await expect(
				finalizeFileQcJobWithReceipt(lost, lease, input),
			).rejects.toThrow("Lost commit response");
			expect((await report(lease.id)).status).toBe("FINISHED");
			expect(await readFileQcShadowRun(a, orgA, lease.id)).toMatchObject({
				status: "NOT_PERSISTED",
				persisted: false,
			});
			const identity = await finish();
			const before = await report(identity.qcJobId);
			const broken = intercept(a, async (tx) => {
				expect(
					await tx.fileQcShadowRun.count({
						where: { qcJobId: identity.qcJobId },
					}),
				).toBe(1);
				await tx.$queryRaw`SELECT 1 / 0`;
			});
			await expect(
				persistFileQcShadowRun(broken, identity, shadowDraft()),
			).rejects.toThrow(/division by zero/);
			expect(
				await readFileQcShadowRun(a, orgA, identity.qcJobId),
			).toMatchObject({ status: "NOT_PERSISTED" });
			await expect(
				persistFileQcShadowRun(lost, identity, shadowDraft()),
			).rejects.toThrow("Lost commit response");
			expect(
				await readFileQcShadowRun(a, orgA, identity.qcJobId),
			).toMatchObject({ status: "COMPLETE", persisted: true });
			expect(await report(identity.qcJobId)).toEqual(before);
		});

		it("applies the two-second parent lock timeout without modifying the report", async () => {
			const identity = await finish();
			const before = await report(identity.qcJobId);
			await a.$transaction(
				async (tx) => {
					await tx.$queryRaw`SELECT id FROM "FileQcJob" WHERE id = ${identity.qcJobId}::uuid FOR UPDATE`;
					await expect(
						persistFileQcShadowRun(a, identity, shadowDraft()),
					).rejects.toMatchObject({ code: "P2010", meta: { code: "55P03" } });
				},
				{ timeout: 10000 },
			);
			expect(
				await readFileQcShadowRun(a, orgA, identity.qcJobId),
			).toMatchObject({ status: "NOT_PERSISTED" });
			expect(await report(identity.qcJobId)).toEqual(before);
		}, 15000);

		it("serializes deletion while the shadow transaction holds its parent and cascades both rows", async () => {
			const identity = await finish();
			const { qcJobId } = identity;
			let deletion: Promise<unknown> | undefined;
			let runId: string | undefined;
			const concurrent = intercept(a, async (tx) => {
				runId = (
					await tx.fileQcShadowRun.findUniqueOrThrow({ where: { qcJobId } })
				).id;
				const [backend] = await tx.$queryRaw<
					{ pid: number }[]
				>`SELECT pg_backend_pid() AS pid`;
				if (!backend) throw new Error("Missing transaction PID");
				deletion = a.fileQcJob
					.delete({ where: { id: qcJobId } })
					.then(() => true);
				await vi.waitFor(
					async () => {
						const [waiter] = await admin.$queryRaw<{ waiting: boolean }[]>`
					SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${backend.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting
				`;
						expect(waiter?.waiting).toBe(true);
					},
					{ timeout: 2500 },
				);
			});
			try {
				expect(
					await persistFileQcShadowRun(concurrent, identity, shadowDraft()),
				).toBe("PERSISTED");
			} finally {
				await deletion;
			}
			expect(runId).toBeDefined();
			expect(await admin.fileQcShadowRun.count({ where: { qcJobId } })).toBe(0);
			expect(
				await admin.fileQcShadowPayload.count({
					where: { shadowRunId: runId },
				}),
			).toBe(0);
			expect(await persistFileQcShadowRun(a, identity, shadowDraft())).toBe(
				"REJECTED_IDENTITY_MISMATCH",
			);
			expect(await readFileQcShadowRun(a, orgA, qcJobId)).toBeNull();
		}, 10000);
	},
);
