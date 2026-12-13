import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { type AppPrismaClient, createPrismaClient } from "./client";
import { createTenantPrismaClient } from "./tenant-client";
import { autoTriggerKey } from "./vmaf-trigger-key";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;

it.runIf(Boolean(adminUrl))(
	"blocks queue generation migration until legacy watch handoffs have drained",
	async () => {
		const migration = readFileSync(
			join(
				__dirname,
				"../prisma/migrations/20261213162600_work_order_queue_generation/migration.sql",
			),
			"utf8",
		);
		const db = new Client({ connectionString: adminUrl });
		await db.connect();
		try {
			// Execute the production transaction against private pre-upgrade tables.
			// The connection cannot resolve a table from the shared fixture schema.
			await db.query(`SET search_path TO pg_temp;
 CREATE TEMP TABLE "EncodingJob" (id int PRIMARY KEY, "organizationId" int, status text, "createdBy" text);
 CREATE TEMP TABLE "WatchedObject" ("organizationId" int, "encodingJobId" int, state text, "s3Event" jsonb);
 INSERT INTO "EncodingJob" (id, "organizationId", status) VALUES (1,1,'QUEUED'),(2,2,'QUEUED');
 INSERT INTO "WatchedObject" VALUES (2,2,'SUBMITTED','{}');`);
			for (const linked of [true, false]) {
				if (!linked) {
					await db.query(
						`DELETE FROM "WatchedObject"; UPDATE "EncodingJob" SET "createdBy"='worker:watch-sweep' WHERE id=2`,
					);
				}
				for (const status of ["QUEUED", "RUNNING", "AWAITING_QC"]) {
					await db.query(`UPDATE "EncodingJob" SET status=$1 WHERE id=2`, [
						status,
					]);
					await expect(db.query(migration)).rejects.toMatchObject({
						code: "23514",
						message: expect.stringContaining("active Watch Folder"),
					});
					await db.query("ROLLBACK");
					expect(
						(await db.query(`SELECT * FROM "EncodingJob" WHERE id=2`)).rows[0],
					).toEqual({
						id: 2,
						organizationId: 2,
						status,
						createdBy: linked ? null : "worker:watch-sweep",
					});
				}
			}
			// An independent queued Work Order has no watch handoff to protect.
			await db.query(`UPDATE "EncodingJob" SET status='FINISHED' WHERE id=2`);
			await db.query(migration);
			await db.query(
				`INSERT INTO "EncodingJob" (id,"organizationId",status) VALUES (3,2,'QUEUED')`,
			);
			expect(
				(
					await db.query(
						`SELECT "queueGeneration", "watchHandoff", "watchContinuationId" FROM "EncodingJob" ORDER BY id`,
					)
				).rows,
			).toEqual([
				{ queueGeneration: 1, watchHandoff: null, watchContinuationId: null },
				{ queueGeneration: 1, watchHandoff: null, watchContinuationId: null },
				{ queueGeneration: 0, watchHandoff: null, watchContinuationId: null },
			]);
			await expect(
				db.query(`UPDATE "EncodingJob" SET "watchHandoff"='RETRY' WHERE id=3`),
			).rejects.toMatchObject({ code: "23514" });
			await expect(
				db.query(
					`UPDATE "EncodingJob" SET "watchHandoff"='MISSING' WHERE id=2`,
				),
			).rejects.toMatchObject({ code: "23514" });
			const measurement = "554de525-013f-4890-92c1-ad3059cbb3cd";
			const takeContinuation = `UPDATE "EncodingJob" SET "watchContinuationId"=$1 WHERE id=3`;
			// Generation zero is the initial delivery, before automatic QC.
			await expect(
				db.query(takeContinuation, [measurement]),
			).rejects.toMatchObject({ code: "23514" });
			for (const kind of ["RETRY", "QC_OVERRIDE"]) {
				const changed = await db.query(
					`UPDATE "EncodingJob" SET "watchHandoff"=$1, "queueGeneration"="queueGeneration"+1 WHERE id=3 RETURNING "watchHandoff"`,
					[kind],
				);
				expect(changed.rows).toEqual([{ watchHandoff: kind }]);
				// An unclaimed manual handoff cannot simultaneously own QC work.
				await expect(
					db.query(takeContinuation, [measurement]),
				).rejects.toMatchObject({ code: "23514" });
			}
			const taken = await db.query(
				`UPDATE "EncodingJob" SET "watchHandoff"=NULL, "watchContinuationId"=$1 WHERE id=3 RETURNING "watchContinuationId"`,
				[measurement],
			);
			expect(taken.rows).toEqual([{ watchContinuationId: measurement }]);
		} finally {
			await db.end();
		}
	},
);

const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

async function withMeasurement(
	run: (
		tenant: AppPrismaClient,
		parent: string,
		report: string,
	) => Promise<void>,
) {
	const admin = createPrismaClient(adminUrl);
	const runtime = createPrismaClient(appUrl);
	const organizationId = randomUUID();
	const tenant = createTenantPrismaClient(runtime, organizationId);
	try {
		await admin.organization.create({
			data: {
				id: organizationId,
				name: "Watch delivery",
				slug: organizationId,
			},
		});
		const parent = await tenant.encodingJob.create({
			data: {
				name: "Watch",
				plan: {},
				stepLog: [],
				createdBy: "worker:watch-sweep",
				status: "AWAITING_QC",
			},
		});
		const report = await tenant.vmafJob.create({
			data: {
				mode: "VOD",
				encodingJobId: parent.id,
				model: "vmaf_v0.6.1",
				triggerKey: autoTriggerKey(parent.id),
			},
		});
		await run(tenant, parent.id, report.id);
	} finally {
		try {
			await tenant.vmafJob.updateMany({ data: { status: "ERROR" } });
			await tenant.encodingJob.updateMany({ data: { status: "CANCELED" } });
			await tenant.vmafJob.deleteMany();
			await tenant.encodingJob.deleteMany();
			await admin.organization.deleteMany({ where: { id: organizationId } });
		} finally {
			await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
		}
	}
}

it.runIf(Boolean(adminUrl && appUrl))(
	"keeps active VOD measurements linked during parent, report and bulk deletion",
	async () => {
		await withMeasurement(async (db, parent, report) => {
			await db.encodingJob.update({
				where: { id: parent },
				data: { status: "FINISHED" },
			});
			for (const status of ["PENDING", "RUNNING"] as const) {
				await db.vmafJob.update({ where: { id: report }, data: { status } });
				await expect(
					db.vmafJob.deleteMany({ where: { id: report } }),
				).rejects.toMatchObject({ code: "P2003" });
				await expect(
					db.vmafJob.update({
						where: { id: report },
						data: { encodingJobId: null },
					}),
				).rejects.toMatchObject({ code: "P2003" });
				await expect(
					db.encodingJob.deleteMany({ where: { id: parent } }),
				).rejects.toMatchObject({ code: "P2003" });
				expect(
					(await db.vmafJob.findUniqueOrThrow({ where: { id: report } }))
						.encodingJobId,
				).toBe(parent);
			}
			await db.vmafJob.update({
				where: { id: report },
				data: { status: "FINISHED" },
			});
			expect(await db.vmafJob.deleteMany({ where: { id: report } })).toEqual({
				count: 1,
			});
		});
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"keeps the current gate verdict until its encoding settles or a reset removes both",
	async () => {
		await withMeasurement(async (db, parent, report) => {
			await db.vmafJob.update({
				where: { id: report },
				data: { status: "ERROR" },
			});
			const other = await db.vmafJob.create({
				data: {
					mode: "VOD",
					encodingJobId: parent,
					model: "lab",
					status: "FINISHED",
				},
			});
			for (const status of [
				"QUEUED",
				"RUNNING",
				"AWAITING_QC",
				"QC_FAILED",
				"ERROR",
			] as const) {
				await db.encodingJob.update({
					where: { id: parent },
					data: { status },
				});
				await expect(
					db.vmafJob.deleteMany({ where: { encodingJobId: parent } }),
				).rejects.toMatchObject({ code: "P2003" });
				expect(
					await db.vmafJob.count({ where: { encodingJobId: parent } }),
				).toBe(2);
			}
			expect(await db.vmafJob.deleteMany({ where: { id: other.id } })).toEqual({
				count: 1,
			});
			await db.$transaction(async (tx) => {
				await tx.vmafJob.delete({ where: { id: report } });
				await tx.encodingJob.delete({ where: { id: parent } });
			});
			expect(await db.vmafJob.count()).toBe(0);
		});
	},
);
