import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
import { type AppPrismaClient, createPrismaClient } from "./client";
import { createTenantPrismaClient } from "./tenant-client";
import { autoTriggerKey } from "./vmaf-trigger-key";

import { watchMeasurementOutput } from "./watch-measurement-output";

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
	event = false,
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
		const credential = await tenant.credential.create({
			data: {
				label: randomUUID(),
				provider: "AWS_S3",
				encryptedSecret: "synthetic-not-decrypted",
			},
		});
		const preset = await tenant.preset.create({
			data: { name: randomUUID(), kind: "FULL_PLAN", body: {} },
		});
		const rule = await tenant.watchRule.create({
			data: {
				name: randomUUID(),
				credentialId: credential.id,
				bucket: "synthetic-only",
				presetId: preset.id,
				outputPrefixTemplate: "out/{uuid}",
				enabled: !event,
				triggerMode: event ? "AWS_S3_EVENT" : "POLL",
			},
		});
		await tenant.watchedObject.create({
			data: {
				watchRuleId: rule.id,
				objectKey: "in/clip.mp4",
				contentId: "100:1",
				size: 100n,
				mtimeMs: 1,
				...(event && { s3Event: { etag: "synthetic" } }),
				state: event ? "ERROR" : "SUBMITTED",
				encodingJobId: parent.id,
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
			await tenant.watchRule.deleteMany();
			await tenant.preset.deleteMany();
			await tenant.credential.deleteMany();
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

// Hold a real PostgreSQL lock until the other connection is demonstrably
// blocked. A successful early commit is a regression, not a timing pass.
async function releaseWhenBlocked(
	db: AppPrismaClient,
	owner: Client,
	waiter: Client | number,
	start: () => Promise<unknown>,
) {
	const pid = async (client: Client) =>
		(await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
	const [holder, waiting] = await Promise.all([
		pid(owner),
		typeof waiter === "number" ? waiter : pid(waiter),
	]);
	let settled = false;
	const result = start()
		.then(
			() => ({ code: "committed" }),
			(error: unknown) => error,
		)
		.finally(() => {
			settled = true;
		});
	try {
		const until = Date.now() + 3000;
		while (!settled && Date.now() < until) {
			const [row] = await db.$queryRaw<{ blocked: boolean }[]>`
				SELECT ${holder}::integer = ANY(pg_blocking_pids(${waiting}::integer)) AS blocked`;
			if (row?.blocked) {
				await owner.query("COMMIT");
				return await result;
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		throw new Error("The second transaction did not wait for parent ownership");
	} finally {
		if (!settled) await owner.query("ROLLBACK");
		await result;
	}
}

async function raceMeasurement(
	run: (
		db: AppPrismaClient,
		parent: string,
		measure: Client,
		remove: Client,
	) => Promise<void>,
	event = false,
	isolation:
		| "READ COMMITTED"
		| "SERIALIZABLE"
		| "REPEATABLE READ" = "READ COMMITTED",
	fixedSnapshot: "remove" | "measure" = "remove",
) {
	await withMeasurement(async (db, parent) => {
		const { organizationId } = await db.encodingJob.update({
			where: { id: parent },
			data: { status: "FINISHED" },
		});
		await db.vmafJob.updateMany({ data: { status: "ERROR" } });
		await db.vmafJob.deleteMany();
		const measure = new Client({ connectionString: appUrl });
		const remove = new Client({ connectionString: appUrl });
		try {
			const reader = fixedSnapshot === "measure" ? measure : remove;
			for (const client of [measure, remove]) {
				await client.connect();
				await client.query(
					`BEGIN ISOLATION LEVEL ${client === reader ? isolation : "READ COMMITTED"}`,
				);
				await client.query(
					"SELECT set_config('bitovp.organization_id', $1, true)",
					[organizationId],
				);
			}
			await run(db, parent, measure, remove);
		} finally {
			await Promise.all([measure.end(), remove.end()]);
		}
	}, event);
}

const insertMeasurement = (client: Client, parent: string) =>
	client.query(
		`INSERT INTO "VmafJob" (id, "encodingJobId", mode, model, "triggerKey", params, "updatedAt")
		VALUES ($1, $2, 'VOD', 'vmaf_v0.6.1', $3, '{"watchQueueGeneration":0,"watchParentStatus":"FINISHED"}', now())`,
		[randomUUID(), parent, autoTriggerKey(parent)],
	);

it.runIf(Boolean(adminUrl && appUrl))(
	"rechecks reports after waiting for the FINISHED Watch parent during rule cascade",
	async () => {
		await raceMeasurement(async (db, parent, measure, remove) => {
			await measure.query(
				'SELECT id FROM "EncodingJob" WHERE id=$1 FOR UPDATE',
				[parent],
			);
			await insertMeasurement(measure, parent);
			await remove.query('DELETE FROM "WatchRule"');
			expect(
				await releaseWhenBlocked(db, measure, remove, () =>
					remove.query("COMMIT"),
				),
			).toMatchObject({
				code: "23503",
				constraint: "WatchedObject_pendingS3Handoff_fkey",
			});
			expect(await db.watchedObject.count()).toBe(1);
			expect(await db.vmafJob.count({ where: { status: "PENDING" } })).toBe(1);
		});
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"rejects a full-reference start if the linked event history commits its deletion first",
	async () => {
		await raceMeasurement(async (db, parent, measure, remove) => {
			await remove.query('DELETE FROM "WatchedObject"');
			await remove.query("SET CONSTRAINTS ALL IMMEDIATE");
			expect(
				await releaseWhenBlocked(db, remove, measure, () =>
					insertMeasurement(measure, parent),
				),
			).toMatchObject({
				code: "23503",
				constraint: "VmafJob_watchReceipt_fkey",
			});
			await measure.query("ROLLBACK");
			expect(await db.watchedObject.count()).toBe(0);
			expect(await db.vmafJob.count()).toBe(0);
			const data = {
				mode: "VOD" as const,
				encodingJobId: parent,
				model: "vmaf_v0.6.1",
			};
			await expect(
				db.vmafJob.create({ data: { ...data, params: { banding: true } } }),
			).rejects.toMatchObject({ code: "P2003" });
			await expect(
				db.vmafJob.create({
					data: {
						...data,
						model: "CAMBI",
						scoringVersion: 11,
						params: { kind: "BANDING" },
					},
				}),
			).resolves.toMatchObject({ status: "PENDING" });
		}, true);
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"prevents fixed snapshots from authorizing stale Watch resets or measurement starts",
	async () => {
		for (const isolation of ["SERIALIZABLE", "REPEATABLE READ"] as const) {
			await raceMeasurement(
				async (db, parent, measure, remove) => {
					const before = await db.encodingJob.findUniqueOrThrow({
						where: { id: parent },
					});
					await remove.query('SELECT id FROM "VmafJob"');
					await insertMeasurement(measure, parent);
					await measure.query("COMMIT");
					await expect(
						remove.query('DELETE FROM "WatchedObject"; COMMIT'),
					).rejects.toMatchObject({ code: "40001" });
					await remove.query("ROLLBACK");
					expect(await db.watchedObject.count()).toBe(1);
					expect(
						await db.encodingJob.findUniqueOrThrow({ where: { id: parent } }),
					).toEqual(before);
				},
				false,
				isolation,
			);
			await raceMeasurement(
				async (db, parent, measure, remove) => {
					await measure.query('SELECT id FROM "WatchedObject"');
					await remove.query('DELETE FROM "WatchedObject"; COMMIT');
					await expect(
						insertMeasurement(measure, parent),
					).rejects.toMatchObject({ code: "40001" });
					await measure.query("ROLLBACK");
					expect(await db.vmafJob.count()).toBe(0);
				},
				true,
				isolation,
				"measure",
			);
		}
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"keeps the Watch provenance of a legacy job after its rule or receipt is deleted",
	async () => {
		for (const event of [false, true]) {
			await withMeasurement(async (db, id) => {
				const createdBy = event ? "original-operator" : null;
				await db.encodingJob.update({
					where: { id },
					data: { createdBy, status: "FINISHED" },
				});
				const remove = () =>
					event ? db.watchRule.deleteMany() : db.watchedObject.deleteMany();
				await expect(remove()).rejects.toMatchObject({ code: "P2003" });
				const owner = () =>
					db.encodingJob.findUniqueOrThrow({
						where: { id },
						select: { createdBy: true, watchSourceDetached: true },
					});
				expect(await owner()).toEqual({
					createdBy,
					watchSourceDetached: false,
				});
				await db.vmafJob.updateMany({ data: { status: "ERROR" } });
				await db.vmafJob.deleteMany();
				expect(await remove()).toEqual({ count: 1 });
				expect(await owner()).toEqual({ createdBy, watchSourceDetached: true });
				const data = { mode: "VOD" as const, encodingJobId: id, model: "lab" };
				await expect(db.vmafJob.create({ data })).rejects.toMatchObject({
					code: "P2003",
				});
				await expect(
					db.vmafJob.create({
						data: { ...data, model: "CAMBI", params: { kind: "BANDING" } },
					}),
				).resolves.toMatchObject({ status: "PENDING" });
			}, event);
		}
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"cannot reattach a replacement receipt to restore reference evidence",
	async () => {
		await withMeasurement(async (db, id) => {
			const change = (encodingJobId: string | null) =>
				db.watchedObject.updateMany({ data: { encodingJobId } });
			await expect(change(null)).rejects.toMatchObject({ code: "P2003" });
			await db.encodingJob.update({
				where: { id },
				data: { status: "FINISHED", createdBy: null },
			});
			await db.vmafJob.updateMany({ data: { status: "ERROR" } });
			await db.vmafJob.deleteMany();
			expect(await change(null)).toEqual({ count: 1 });
			expect(await change(id)).toEqual({ count: 1 });
			expect(
				await db.encodingJob.findUniqueOrThrow({ where: { id } }),
			).toMatchObject({ watchSourceDetached: true, createdBy: null });
			await expect(
				db.vmafJob.create({
					data: { mode: "VOD", encodingJobId: id, model: "lab" },
				}),
			).rejects.toMatchObject({ code: "P2003" });
		});
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"refuses a superseded Watch mirror, unresolved ties and another writer awaiting its link",
	async () => {
		await withMeasurement(async (db, parent, report) => {
			await db.encodingJob.update({
				where: { id: parent },
				data: { status: "FINISHED" },
			});
			await db.vmafJob.update({
				where: { id: report },
				data: { status: "ERROR" },
			});
			const read = () =>
				db.$transaction((tx) => watchMeasurementOutput(tx, parent), {
					isolationLevel: "ReadCommitted",
				});
			const source = await db.watchedObject.findFirstOrThrow({
				where: { encodingJobId: parent },
			});
			const { objectKey, watchRuleId, createdAt, contentId } = source;
			const other = {
				watchRuleId,
				objectKey,
				state: "ERROR" as const,
				createdAt,
			};
			expect(await read()).toBe("current");
			const peer = await db.watchedObject.create({
				data: { ...other, contentId: `${contentId}#rearm-7` },
			});
			expect(await read()).toBe("superseded");
			await db.watchedObject.update({
				where: { id: source.id },
				data: { contentId: `${contentId}#rearm-8` },
			});
			expect(await read()).toBe("current");
			const update = (data: {
				contentId?: string;
				state?: "ERROR" | "SUBMITTED" | "SEEN";
				createdAt?: Date;
				objectKey?: string;
			}) => db.watchedObject.update({ where: { id: peer.id }, data });
			await update({ contentId: `${contentId}#rearm-7#rearm-8` });
			expect(await read()).toBe("superseded");
			await update({ contentId: `${contentId}#rearm-8#rearm-1` });
			expect(await read()).toBe("superseded");
			await update({ contentId: "different-upload" });
			expect(await read()).toBe("superseded");
			await update({
				createdAt: new Date(createdAt.getTime() - 1),
				state: "SEEN",
			});
			expect(await read()).toBe("current");
			await update({ state: "SUBMITTED" });
			expect(await read()).toBe("superseded");
			await update({
				objectKey: "in/different.mov",
				createdAt: new Date(createdAt.getTime() + 1),
			});
			expect(await read()).toBe("current");
		});
	},
);

it.runIf(Boolean(adminUrl && appUrl))(
	"checks for replacement outputs in a fresh snapshot after a concurrent re-arm commits",
	async () => {
		await raceMeasurement(async (db, parent, owner) => {
			const source = await db.watchedObject.findFirstOrThrow({
				where: { encodingJobId: parent },
			});
			await owner.query('SELECT id FROM "WatchRule" WHERE id=$1 FOR UPDATE', [
				source.watchRuleId,
			]);
			await owner.query(
				`INSERT INTO "WatchedObject"
				(id,"watchRuleId","objectKey","contentId",state,"createdAt","updatedAt")
				VALUES ($1,$2,$3,$4,'STABLE',$5,now())`,
				[
					randomUUID(),
					source.watchRuleId,
					source.objectKey,
					`${source.contentId}#rearm-1`,
					new Date(source.createdAt.getTime() + 1),
				],
			);
			await db.$transaction(
				async (tx) => {
					const [backend] = await tx.$queryRaw<
						{ pid: number }[]
					>`SELECT pg_backend_pid() AS pid`;
					if (!backend) throw new Error("Missing transaction backend");
					let outcome:
						| Awaited<ReturnType<typeof watchMeasurementOutput>>
						| undefined;
					const result = await releaseWhenBlocked(
						db,
						owner,
						backend.pid,
						async () => {
							outcome = await watchMeasurementOutput(tx, parent);
						},
					);
					expect(result).toEqual({ code: "committed" });
					expect(outcome).toBe("superseded");
				},
				{ isolationLevel: "ReadCommitted" },
			);
		});
	},
);
