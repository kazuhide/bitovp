import { randomUUID } from "node:crypto";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	isCreateRequestUniqueConflict,
	lookupCreateRequest,
	recordCreateRequest,
} from "./create-request";
import {
	confirmWorkOrderEnqueue,
	registerWorkOrderBatch,
	workOrderRequestKey,
	workOrderSeal,
} from "./work-order-batch";

function sealWorkOrderRow(
	prisma: AppPrismaClient,
	...args: Parameters<typeof workOrderSeal>
) {
	return prisma.$transaction(workOrderSeal(...args), {
		isolationLevel: "ReadCommitted",
	});
}
const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

describe.runIf(Boolean(adminUrl && appUrl))(
	"create receipt errors from real restricted PostgreSQL",
	() => {
		const organizationId = randomUUID();
		let admin: AppPrismaClient;
		let app: AppPrismaClient;
		let tenant: AppPrismaClient;

		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			app = createPrismaClient(appUrl);
			tenant = createTenantPrismaClient(app, organizationId);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Create receipt",
					slug: organizationId,
				},
			});
		});

		afterAll(async () => {
			try {
				if (admin) {
					const where = { organizationId };
					await admin.createRequest.deleteMany({ where });
					await admin.workOrderBatch.deleteMany({ where });
					await admin.encodingJob.deleteMany({ where });
					await admin.liveChannel.deleteMany({ where });
					await admin.organization.deleteMany({
						where: { id: organizationId },
					});
				}
			} finally {
				await app?.$disconnect();
				await admin?.$disconnect();
			}
		});

		it.each([
			"VOD_JOB",
			"LIVE_CHANNEL",
		] as const)("recognizes a %s receipt collision and rolls back its candidate resource", async (kind) => {
			const identity = {
				requestKey: randomUUID(),
				requestSha256: "a".repeat(64),
			};
			const originalId = randomUUID();
			const candidateId = randomUUID();
			const create = (id: string) =>
				tenant.$transaction(async (tx) => {
					const data = { id, name: "Receipt candidate", plan: {} };
					if (kind === "VOD_JOB") await tx.encodingJob.create({ data });
					else await tx.liveChannel.create({ data });
					await recordCreateRequest(tx, kind, identity, id);
				});
			await create(originalId);
			const failure = await create(candidateId).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(isCreateRequestUniqueConflict(failure)).toBe(true);
			expect(await lookupCreateRequest(tenant, kind, identity)).toEqual({
				kind: "existing",
				resourceId: originalId,
			});
			const candidate =
				kind === "VOD_JOB"
					? await tenant.encodingJob.findUnique({ where: { id: candidateId } })
					: await tenant.liveChannel.findUnique({ where: { id: candidateId } });
			expect(candidate).toBeNull();
		});

		it("persists one batch seed, seals each launch atomically and isolates receipts by tenant", async () => {
			const scope = "c".repeat(64);
			const orders = [{ id: "first" }, { id: "second" }, { id: "legacy" }];
			const open = (seed: string) =>
				registerWorkOrderBatch(tenant, scope, seed, orders);
			const [a, b] = await Promise.all([
				open("a".repeat(32)),
				open("b".repeat(32)),
			]);
			expect(a).toEqual(b);
			if (!a) throw new Error("Registration failed");
			const { seed } = a;
			const key = workOrderRequestKey(seed, "first");
			const secondKey = workOrderRequestKey(seed, "second");
			const legacyKey = workOrderRequestKey(seed, "legacy");
			const first = "a".repeat(64);
			const second = "b".repeat(64);
			const admit = (rowKey: string, hash: string, confirmed: string[] = []) =>
				sealWorkOrderRow(tenant, scope, seed, rowKey, hash, orders, confirmed);
			// A failed local create must roll back its admission too. The corrected
			// preview is free to bind a different digest under the same row key.
			await expect(
				tenant.$transaction(
					async (tx) => {
						expect(
							await workOrderSeal(scope, seed, key, second, orders)(tx),
						).toBe(true);
						throw new Error("create rejected");
					},
					{ isolationLevel: "ReadCommitted" },
				),
			).rejects.toThrow("create rejected");
			expect(await open(seed)).toEqual({ seed, rows: {} });
			// Two tabs have both previewed the same rows. Only one may
			// dispatch a new key until its receipt and delivery are known.
			const [one, two] = await Promise.all([
				admit(key, first),
				admit(secondKey, first),
			]);
			expect([one, two].filter(Boolean)).toHaveLength(1);
			const active = one ? key : secondKey;
			const next = one ? secondKey : key;
			expect(await admit(active, second)).toBe(false);
			expect(await admit(active, first)).toBe(true);
			expect(await admit(next, first)).toBe(false);
			expect(
				await sealWorkOrderRow(
					tenant,
					scope,
					"d".repeat(32),
					key,
					first,
					orders,
				),
			).toBe(false);
			expect(
				await registerWorkOrderBatch(tenant, "f".repeat(64), seed, orders),
			).toBeNull();
			const resourceId = randomUUID();
			await tenant.encodingJob.create({
				data: {
					id: resourceId,
					name: "Queue handoff",
					status: "QUEUED",
					plan: {},
				},
			});
			const confirm = (jobId: string) =>
				confirmWorkOrderEnqueue(tenant, scope, seed, active, first, jobId);
			expect(await confirm(resourceId)).toBe(false);
			await recordCreateRequest(
				tenant,
				"VOD_JOB",
				{ requestKey: active, requestSha256: first },
				resourceId,
			);
			// No proof exists between receipt commit and queue.add.
			expect(await admit(next, first, [resourceId])).toBe(false);
			expect(await confirm(randomUUID())).toBe(false);
			expect(await confirm(resourceId)).toBe(true);
			expect(await admit(next, first)).toBe(false);
			expect(await admit(next, first, [randomUUID()])).toBe(false);
			expect(await admit(next, first, [resourceId])).toBe(true);
			expect(await admit(legacyKey, first, [resourceId])).toBe(false);
			// A second tab starts a retry using the same resource ID. Until
			// the worker acknowledges that attempt, the first tab must pause.
			await tenant.encodingJob.update({
				where: { id: resourceId },
				data: { status: "ERROR" },
			});
			await tenant.encodingJob.update({
				where: { id: resourceId },
				data: { status: "QUEUED", queueGeneration: { increment: 1 } },
			});
			expect(await admit(next, first, [resourceId])).toBe(false);
			expect(await confirm(resourceId)).toBe(false);
			for (const status of [
				"ERROR",
				"DRAFT",
				"QC_FAILED",
				"CANCELED",
				"RUNNING",
				"AWAITING_QC",
				"FINISHED",
			] as const) {
				await tenant.encodingJob.update({
					where: { id: resourceId },
					data: { status },
				});
				expect(await admit(next, first)).toBe(
					["RUNNING", "AWAITING_QC", "FINISHED"].includes(status),
				);
			}
			// The initial HTTP 201 may arrive *after* another tab has already
			// retried the job. The seal still has its unconfirmed string form.
			const lateScope = "9".repeat(64);
			const lateSeed = "8".repeat(32);
			const lateKey = workOrderRequestKey(lateSeed, "first");
			const lateId = randomUUID();
			await registerWorkOrderBatch(tenant, lateScope, lateSeed, orders);
			expect(
				await sealWorkOrderRow(
					tenant,
					lateScope,
					lateSeed,
					lateKey,
					first,
					orders,
				),
			).toBe(true);
			await tenant.encodingJob.create({
				data: {
					id: lateId,
					name: "Retry before acknowledgement",
					plan: {},
					status: "ERROR",
				},
			});
			await recordCreateRequest(
				tenant,
				"VOD_JOB",
				{ requestKey: lateKey, requestSha256: first },
				lateId,
			);
			await tenant.encodingJob.update({
				where: { id: lateId },
				data: { status: "QUEUED", queueGeneration: { increment: 1 } },
			});
			expect(
				await confirmWorkOrderEnqueue(
					tenant,
					lateScope,
					lateSeed,
					lateKey,
					first,
					lateId,
				),
			).toBe(false);
			expect(
				await sealWorkOrderRow(
					tenant,
					lateScope,
					lateSeed,
					workOrderRequestKey(lateSeed, "second"),
					second,
					orders,
					[lateId],
				),
			).toBe(false);
			// A conflicting digest must never expose the unrelated job as this row.
			await recordCreateRequest(
				tenant,
				"VOD_JOB",
				{ requestKey: next, requestSha256: second },
				randomUUID(),
			);
			const priorJob = randomUUID();
			await recordCreateRequest(
				tenant,
				"VOD_JOB",
				{ requestKey: legacyKey, requestSha256: second },
				priorJob,
			);
			expect(await open("e".repeat(32))).toEqual({
				seed,
				rows: {
					[active]: { requestSha256: first, resourceId },
					[next]: { requestSha256: first },
					[legacyKey]: { requestSha256: second, resourceId: priorJob },
				},
			});
			expect(await admit(legacyKey, second)).toBe(false);
			expect(await admit(next, first)).toBe(false);
			const other = createTenantPrismaClient(app, randomUUID());
			expect(
				await other.workOrderBatch.findFirst({ where: { scopeHash: scope } }),
			).toBeNull();
			expect(
				await sealWorkOrderRow(other, scope, seed, key, first, orders),
			).toBe(false);
		});

		it("does not classify an unrelated resource constraint as a receipt collision", async () => {
			const data = { id: randomUUID(), name: "Existing resource", plan: {} };
			await tenant.encodingJob.create({ data });
			const failure = await tenant.encodingJob.create({ data }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toMatchObject({ code: "P2002" });
			expect(isCreateRequestUniqueConflict(failure)).toBe(false);
		});
	},
);
