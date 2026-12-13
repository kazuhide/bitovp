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
 CREATE TEMP TABLE "EncodingJob" (id int PRIMARY KEY, "organizationId" int, status text);
 CREATE TEMP TABLE "WatchedObject" ("organizationId" int, "encodingJobId" int, state text, "s3Event" jsonb);
 INSERT INTO "EncodingJob" VALUES (1,1,'QUEUED'),(2,2,'QUEUED');
 INSERT INTO "WatchedObject" VALUES (2,2,'SUBMITTED','{}');`);
			await expect(db.query(migration)).rejects.toMatchObject({
				code: "23514",
				message: expect.stringContaining("queued Watch Folder"),
			});
			await db.query("ROLLBACK");
			expect(
				(await db.query(`SELECT * FROM "EncodingJob" WHERE id=2`)).rows[0],
			).toEqual({ id: 2, organizationId: 2, status: "QUEUED" });
			// An independent queued Work Order has no watch handoff to protect.
			await db.query(`UPDATE "EncodingJob" SET status='FINISHED' WHERE id=2`);
			await db.query(migration);
			await db.query(
				`INSERT INTO "EncodingJob" (id,"organizationId",status) VALUES (3,2,'QUEUED')`,
			);
			expect(
				(
					await db.query(
						`SELECT "queueGeneration" FROM "EncodingJob" ORDER BY id`,
					)
				).rows,
			).toEqual([
				{ queueGeneration: 1 },
				{ queueGeneration: 1 },
				{ queueGeneration: 0 },
			]);
		} finally {
			await db.end();
		}
	},
);
