import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";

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
						`SELECT "queueGeneration", "watchHandoff" FROM "EncodingJob" ORDER BY id`,
					)
				).rows,
			).toEqual([
				{ queueGeneration: 1, watchHandoff: null },
				{ queueGeneration: 1, watchHandoff: null },
				{ queueGeneration: 0, watchHandoff: null },
			]);
			await expect(
				db.query(`UPDATE "EncodingJob" SET "watchHandoff"='RETRY' WHERE id=3`),
			).rejects.toMatchObject({ code: "23514" });
			await expect(
				db.query(
					`UPDATE "EncodingJob" SET "watchHandoff"='MISSING' WHERE id=2`,
				),
			).rejects.toMatchObject({ code: "23514" });
			for (const kind of ["RETRY", "QC_OVERRIDE"]) {
				const changed = await db.query(
					`UPDATE "EncodingJob" SET "watchHandoff"=$1, "queueGeneration"="queueGeneration"+1 WHERE id=3 RETURNING "watchHandoff"`,
					[kind],
				);
				expect(changed.rows).toEqual([{ watchHandoff: kind }]);
			}
		} finally {
			await db.end();
		}
	},
);
