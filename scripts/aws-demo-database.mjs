import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection, isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import {
	createSocket,
	postgresRoutes,
} from "../deploy/aws-cpu-demo/host-scripts/bitovp-watch-route-sync.mjs";
import { createSync } from "../deploy/aws-cpu-demo/host-scripts/route-sync.mjs";
import {
	aisaBlocked,
	checkLiveInventory,
	conditions,
	databaseBlockers,
	fence,
} from "../deploy/aws-cpu-demo/host-scripts/workload.mjs";
import { command, runFixture } from "./postgres-integration.mjs";

const { Pool } = createRequire(
	new URL("../deploy/aws-cpu-demo/host-scripts/package.json", import.meta.url),
)("pg");

async function run({ env, directory }) {
	const admin = new Pool({
		connectionString: env.BITOVP_TENANT_TEST_ADMIN_URL,
	});
	const app = new Pool({
		connectionString: env.BITOVP_TENANT_TEST_APP_URL,
		statement_timeout: 3000,
	});
	try {
		const org = randomUUID(),
			other = randomUUID(),
			id = randomUUID();
		await admin.query(
			`INSERT INTO "Organization" (id,name,slug) VALUES ($1,'A',$1::uuid::text), ($2,'B',$2::uuid::text)`,
			[org, other],
		);
		assert.deepEqual(await databaseBlockers(app), []);
		await retirementFixture(admin, app, other, env.BITOVP_TENANT_TEST_APP_URL);
		const db = postgresRoutes(app);
		assert.deepEqual(await db.list(), []);
		assert.equal(await db.absent(id), true);
		await db.rule({ ruleId: id, organizationId: org }, true, async (row) =>
			assert.equal(row, undefined),
		);
		await sweepFixture(admin, app, env.BITOVP_TENANT_TEST_APP_URL);
		await watchFixture({ admin, app, db, org, directory });
		await liveArchiveFixture(admin, app, other, env.BITOVP_TENANT_TEST_APP_URL);
		await admin.query(
			`INSERT INTO "ResetCleanupTask" (id,"organizationId","encryptedPayload","entityKeys","nextAttemptAt","updatedAt") VALUES ($1,$2,'fixture',ARRAY['cleanup'],now()+interval '1 day',now())`,
			[id, other],
		);
		assert.deepEqual(await databaseBlockers(app), ["ResetCleanupTask"]);
		await admin.query(
			'UPDATE "ResetCleanupTask" SET "settledAt"=now() WHERE id=$1',
			[id],
		);
		assert.deepEqual(await databaseBlockers(app), []);
		await admin.query(
			`INSERT INTO "NativeEncodingOperation" ("organizationId", id, "bitmovinAccountId", "scopeVersion", action, fingerprint, state, "updatedAt")
VALUES ($1,$2,$3,$4,'check-s3-output',repeat('a',64),'PENDING',now())`,
			[other, id, randomUUID(), randomUUID()],
		);
		assert.deepEqual(await databaseBlockers(app), ["NativeEncodingOperation"]);
		await admin.query('DELETE FROM "NativeEncodingOperation" WHERE id=$1', [
			id,
		]);
		await aisaFixture();
		await admin.query(
			`INSERT INTO "EncodingJob" (id,"organizationId",name,status,plan,"updatedAt") VALUES ($1,$2,'fixture','RUNNING','{}',now())`,
			[id, other],
		);
		const lock = await fence(app);
		try {
			const counts = {};
			assert.deepEqual(await databaseBlockers(app, counts), ["EncodingJob"]);
			assert.equal(counts.EncodingJob, 1);
			const writer = await admin.connect();
			try {
				await writer.query("BEGIN");
				await assert.rejects(
					writer.query('LOCK TABLE "EncodingJob" IN ROW EXCLUSIVE MODE NOWAIT'),
					{ code: "55P03" },
				);
			} finally {
				await writer.query("ROLLBACK");
				writer.release();
			}
			await lock.verify();
		} finally {
			await lock.release();
		}
		// Only interrupt the single connection borrowed from this isolated fixture.
		const connection = await app.connect();
		const interrupted = await fence({ connect: async () => connection });
		await connection.end();
		await assert.rejects(interrupted.verify());
		await interrupted.release().catch(() => {});
		assert.deepEqual(await databaseBlockers(app), ["EncodingJob"]);
		console.log(
			"AISA proof, pending native operation and lost lock connection passed",
		);
		const flag = fc.boolean();
		const flags = fc.record({
			pointer: fc.constantFrom("a", "b", null),
			stamp: fc.constantFrom("a", "b", null),
			ids: fc.subarray(["a", "b", "c"]),
			terminal: fc.subarray(["a", "b", "c"]),
			created: fc.subarray(["a", "b", "c"]),
			start: fc.constantFrom("missing", "pending", "attempted", "failed"),
			lease: flag,
		});
		await fc.assert(
			fc.asyncProperty(
				flags,
				async ({ pointer, stamp, ids, terminal, created, start, lease }) => {
					const log = ids.flatMap((resourceId) => [
						{ kind: "CREATE_ENCODING", resourceId, step: resourceId },
						...(start === "missing"
							? []
							: [
									{
										kind: "START_ENCODING",
										status: start === "failed" ? "FAILED" : "PENDING",
										refs: { encodingId: resourceId },
										...(start === "attempted"
											? { startedAt: "2026-12-15T00:00:00Z" }
											: {}),
									},
								]),
					]);
					const expect =
						lease ||
						[...new Set([...ids, ...(pointer ? [pointer] : [])])].some(
							(e) =>
								!(
									terminal.includes(e) ||
									(created.includes(e) &&
										ids.includes(e) &&
										start === "pending")
								),
						);
					const {
						rows: [{ blocked }],
					} = await admin.query(
						`UPDATE "EncodingJob" j SET status='ERROR',"bitmovinEncodingId"=$2,"encoderStoppedConfirmedFor"=$3,
  "confirmedTerminalEncodingIds"=$4,"confirmedNeverStartedEncodingIds"=$5,"stepLog"=$6,"attemptClaimedAt"=CASE WHEN $7 THEN now() ELSE NULL END WHERE id=$1 RETURNING (${conditions.EncodingJob}) AS blocked`,
						[id, pointer, stamp, terminal, created, JSON.stringify(log), lease],
					);
					assert.equal(blocked, expect);
				},
			),
			{ numRuns: 500, seed: 120018 },
		);
		console.log(
			"RLS, exclusive lock and 500 randomized PostgreSQL VOD evidence cases passed",
		);
	} catch (e) {
		console.error(e.message, e.position);
		throw e;
	} finally {
		await Promise.all([app.end(), admin.end()]);
	}
}

// Capture the statements before taking the fence so changes in the pinned
// Prisma query engine are caught without depending on its error translation.
async function sweepQueries(datasourceUrl) {
	const { PrismaClient } = await import(
		"../packages/db/generated/client/index.js"
	);
	const db = new PrismaClient({
		datasourceUrl,
		log: [{ emit: "event", level: "query" }],
	});
	const queries = [];
	db.$on("query", ({ query, params }) => {
		if (query.startsWith("UPDATE ") || query.startsWith("DELETE "))
			queries.push({ text: query, values: JSON.parse(params) });
	});
	try {
		const now = new Date();
		await db.vodInputPreviewTask.updateMany({
			where: {
				status: { in: ["PENDING", "RUNNING"] },
				expiresAt: { lte: now },
			},
			data: {
				status: "CANCELED",
				stage: "EXPIRED",
				cancelRequestedAt: now,
				finishedAt: now,
			},
		});
		await db.vodInputPreviewTask.updateMany({
			where: {
				status: "RUNNING",
				leaseUntil: { lt: now },
				attempts: { gte: 3 },
			},
			data: {
				status: "FAILED",
				stage: "FAILED",
				leaseToken: null,
				leaseUntil: null,
				finishedAt: now,
				error: { code: "WORKER_INTERRUPTED", message: "fixture" },
			},
		});
		// registrar.ts periodically prunes local tombstones, even with no jobs.
		// Keep the freshly settled retry fixture newer than the prune cutoff.
		const cutoff = new Date(now.getTime() - 7 * 86_400_000);
		await db.webhookRegistration.deleteMany({
			where: {
				status: "DELETED",
				claimedUntil: null,
				deletedAt: { lt: cutoff },
			},
		});
		assert.equal(queries.length, 3);
		assert.equal(queries[2].values[0], "DELETED");
		return queries;
	} finally {
		await db.$disconnect();
	}
}

// Place real writers behind the stop fence. A cancelled PostgreSQL statement
// aborts its transaction, but the same Worker session must survive a rollback.
async function sweepFixture(
	admin,
	app,
	datasourceUrl,
	{ truncated = false, retry } = {},
) {
	const retire = Boolean(retry);
	const [expiry, exhausted, prune] = await sweepQueries(datasourceUrl);
	const held = await fence(app, retire);
	const clients = [],
		pending = [],
		controls = [];
	async function connect(pool) {
		const client = await pool.connect();
		clients.push(client);
		return client;
	}
	async function update(client, sql, organizationId) {
		// statement_timeout would also yield 57014. Bound waits with 55P03 instead.
		await client.query(
			"BEGIN; SET LOCAL statement_timeout=0; SET LOCAL lock_timeout='10s'",
		);
		if (organizationId)
			await client.query(
				"SELECT set_config('bitovp.organization_id',$1,true)",
				[organizationId],
			);
		const done = client
			.query(sql)
			.then(async () => {
				if (organizationId) await client.query("COMMIT");
				return "OK";
			})
			.catch((error) => error.code);
		pending.push(done);
		return { pid: client.processID, done };
	}
	const lock = async () =>
		(
			await admin.query(
				`SELECT pid, virtualtransaction FROM pg_locks
WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
  AND locktype='relation' AND relation='public."VodInputPreviewTask"'::regclass
  AND mode='ExclusiveLock' AND granted`,
			)
		).rows;
	async function waiting(holder, writers) {
		const pids = writers.map((w) => w.pid);
		for (let attempt = 0; attempt < 100; attempt++) {
			const { rowCount } = await admin.query(
				`SELECT DISTINCT pid FROM pg_locks
WHERE pid=ANY($1::int[]) AND NOT granted AND locktype='relation'
  AND mode='RowExclusiveLock' AND $2::int=ANY(pg_blocking_pids(pid))`,
				[pids, holder],
			);
			if (rowCount === pids.length) return;
			await delay(20);
		}
		assert.fail("expected all fixture writers to wait on the same fence");
	}
	try {
		const original = await lock();
		assert.equal(original.length, 1);
		const worker = await connect(app);
		const {
			rows: [{ address }],
		} = await worker.query("SELECT host(inet_client_addr()) AS address");
		assert.equal(isIPv4(address), true);
		const wrong = address === "192.0.2.1" ? "192.0.2.2" : "192.0.2.1";
		if (retire) {
			controls.push(
				await update(await connect(admin), prune),
				await update(await connect(app), {
					...prune,
					text: prune.text.replace("IS NULL", "IS NOT NULL"),
				}),
				await update(await connect(app), {
					...prune,
					text: `${prune.text} AND "id" = gen_random_uuid()`,
				}),
				await update(
					await connect(app),
					{
						text: `UPDATE "public"."WebhookRegistration" SET "nextAttemptAt"=now() WHERE id=$1`,
						values: [retry.id],
					},
					retry.org,
				),
			);
		} else {
			// Routine stops never fence the Webhook registrar.
			assert.equal((await worker.query(prune)).rowCount, 0);
			controls.push(
				await update(await connect(admin), expiry),
				await update(
					await connect(app),
					`UPDATE "public"."EncodingJob" SET "updatedAt"=now() WHERE false`,
				),
				await update(
					await connect(app),
					`UPDATE "public"."VodInputPreviewTask" SET "expiresAt"=now() WHERE "status"='SUCCEEDED' AND "expiresAt" <= now()`,
				),
				await update(
					await connect(app),
					`UPDATE "public"."VodInputPreviewTask" SET "leaseUntil"=NULL WHERE "attempts" >= 3`,
				),
				await update(
					await connect(app),
					`UPDATE "public"."VodInputPreviewTask" SET "leaseUntil"=now()
WHERE "id" = gen_random_uuid() AND "status"='RUNNING' AND "expiresAt" > now()`,
				),
				await update(await connect(app), {
					...expiry,
					text: expiry.text.replace("<=", ">"),
				}),
			);
		}
		const perId = await update(await connect(app), {
			...expiry,
			text: `${expiry.text} AND "id" = gen_random_uuid()`,
		});
		controls.push(perId);
		if (truncated) {
			await waiting(original[0].pid, controls);
			// The per-ID update looks identical to the allowed maintenance query.
			const { rows } = await admin.query(
				"SELECT query FROM pg_stat_activity WHERE pid=$1",
				[perId.pid],
			);
			assert.equal(rows[0].query, expiry.text);
			assert.equal(await held.cancelPreviewSweep(address), 0);
			await held.verify();
			await waiting(original[0].pid, controls);
		} else {
			for (const sql of retire ? [prune] : [expiry, exhausted]) {
				const sweep = await update(worker, sql);
				await waiting(original[0].pid, [...controls, sweep]);
				assert.equal(await held.cancelPreviewSweep(wrong), 0);
				assert.equal(await held.cancelPreviewSweep(address), 1);
				assert.equal(await sweep.done, "57014");
				await assert.rejects(worker.query("SELECT 1"), { code: "25P02" });
				await worker.query("ROLLBACK");
				assert.equal(
					(await worker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
					sweep.pid,
				);
				assert.equal(await held.cancelPreviewSweep(address), 0);
				await held.verify();
				assert.deepEqual(await lock(), original);
				await waiting(original[0].pid, controls);
			}
		}
	} finally {
		await held.release();
		await Promise.all(pending);
		for (const client of clients) client.release(true);
	}
	for (const control of controls) assert.equal(await control.done, "OK");
	console.log(
		truncated
			? "Truncated preview task update left alone"
			: retire
				? "Only the Worker tombstone prune cancelled, retry updates and retirement fence retained"
				: "Only the two Worker preview sweeps cancelled, session and stop fence retained",
	);
}

async function aisaFixture() {
	const id = randomUUID(),
		analysisId = randomUUID(),
		encodingId = randomUUID();
	const receipt = {
		analysisId,
		encodingId,
		observedAt: new Date().toISOString(),
	};
	const channel = {
		bitmovinEncodingId: encodingId,
		encoderStoppedConfirmedFor: encodingId,
		stepLog: [
			"CREATE_AISA_LIVE_ANALYSIS",
			"RESOLVE_AISA_LIVE_ENCODING",
			"START_AISA_LIVE_ANALYSIS",
			"AWAIT_LIVE_RUNNING",
		].map((kind, index) => ({
			step: `step${index}`,
			kind,
			refs: {},
			payload: {},
			status: index < 2 ? "DONE" : "PENDING",
			...(index < 2 ? { resourceId: [analysisId, encodingId][index] } : {}),
		})),
	};
	const bound = { ...channel, id, aisaAnalysisId: analysisId };
	const failed = {
		...bound,
		aisaStatus: "TRANSFER_ERROR",
		providerStatus: "ERROR",
	};
	assert.equal(await aisaBlocked(failed, channel), true);
	assert.equal(
		await aisaBlocked(
			{
				...failed,
				aisaFinalization: {
					...receipt,
					status: "TRANSFER_ERROR",
					result: "UNAVAILABLE_TERMINAL_FAILURE",
				},
			},
			channel,
		),
		false,
	);
	const created = {
		...bound,
		aisaStatus: "CREATED",
		providerStatus: "CREATED",
	};
	assert.equal(await aisaBlocked(created, channel), true);
	const cancelled = {
		...created,
		aisaFinalization: {
			...receipt,
			kind: "NEVER_STARTED",
			basis: "BOUND_CREATED_NOT_STARTED",
			runId: id,
			analysisStatus: "CREATED",
			encodingStatus: "CREATED",
		},
	};
	assert.equal(await aisaBlocked(cancelled, channel), false);
	assert.equal(
		await aisaBlocked({ ...cancelled, id: randomUUID() }, channel),
		true,
	);
}

// Exercise the actual shell gate with an independent lock holder on Linux,
// including when the test driver runs on a machine without flock.
function concurrentStopFixture() {
	const image = readFileSync(
		new URL("../docker-compose.yml", import.meta.url),
		"utf8",
	).match(/image: (postgres:[^\s]+@sha256:[a-f0-9]{64})/)[1];
	const script = readFileSync(
		new URL(
			"../deploy/aws-cpu-demo/host-scripts/bitovp-aws-safe-stop.sh",
			import.meta.url,
		),
		"utf8",
	);
	const busy = execFileSync(
		"docker",
		[
			"run",
			"--rm",
			"-i",
			"--network",
			"none",
			"--entrypoint",
			"/bin/bash",
			image,
			"-es",
		],
		{
			input: `mkdir -p /opt/bitovp
exec 8>/run/bitovp-safe-stop.lock
flock -n 8
rc=0
bash -s -- --poweroff <<'STOP' || rc=$?
${script}
STOP
test "$rc" = 1
`,
			encoding: "utf8",
			timeout: 120000,
		},
	);
	assert.deepEqual(JSON.parse(busy), {
		ok: false,
		code: "STOP_BUSY",
		blockers: [],
	});
	console.log("Concurrent stop rejected under Linux flock");
}
concurrentStopFixture();
await runFixture({ run });
// PostgreSQL reserves one byte for the terminator. Force a longer UPDATE to
// end at the exact boundary of the 244-byte expiry query in pg_stat_activity.
await runFixture(
	{
		run: async ({ env }) => {
			const admin = new Pool({
				connectionString: env.BITOVP_TENANT_TEST_ADMIN_URL,
			});
			const app = new Pool({
				connectionString: env.BITOVP_TENANT_TEST_APP_URL,
				statement_timeout: 3000,
			});
			try {
				await sweepFixture(admin, app, env.BITOVP_TENANT_TEST_APP_URL, {
					truncated: true,
				});
			} finally {
				await Promise.all([app.end(), admin.end()]);
			}
		},
	},
	(executable, args, options) =>
		command(
			executable,
			executable === "docker" && args.includes("run")
				? [...args, "-c", "track_activity_query_size=245"]
				: args,
			options,
		),
);
async function watchFixture({ admin, app, db, org, directory }) {
	const preset = randomUUID(),
		credential = randomUUID(),
		ruleId = randomUUID(),
		manual = randomUUID();
	await admin.query(
		`INSERT INTO "Credential" (id,"organizationId",label,provider,"encryptedSecret","updatedAt") VALUES ($1,$2,'fixture','AWS_S3','fixture',now())`,
		[credential, org],
	);
	await admin.query(
		`INSERT INTO "Preset" (id,"organizationId",kind,name,body,"updatedAt") VALUES ($1,$2,'FULL_PLAN','fixture','{}',now())`,
		[preset, org],
	);
	for (const id of [ruleId, manual])
		await admin.query(
			`INSERT INTO "WatchRule" (id,"organizationId",name,"credentialId",bucket,"presetId","outputPrefixTemplate","triggerMode",enabled,"awsManagedEventRouting","updatedAt")
 VALUES ($1,$2,$3,$4,'source',$5,'output/','AWS_S3_EVENT',false,$6,now())`,
			[id, org, id, credential, preset, id === ruleId],
		);
	const params = new Map();
	const store = {
		list: async () => [],
		get: async (kind) => params.get(kind),
		put: async (kind, id, value) => {
			assert.equal(id, ruleId);
			params.set(kind, value);
		},
	};
	const server = createSocket(
		createSync({ db, store, origin: "https://dev01.eval.example" }),
	);
	const path = `${directory}/watch.sock`;
	server.listen(path);
	await once(server, "listening");
	const request = async (operation, params = {}) => {
		const socket = createConnection(path);
		socket.write(
			JSON.stringify({ ruleId, organizationId: org, operation, ...params }) +
				"\n",
		);
		let response = "";
		for await (const chunk of socket) response += chunk;
		assert.equal(JSON.parse(response).ok, true);
	};
	const client = await app.connect();
	try {
		await request("reconcile");
		assert.equal(params.get("meta").enabled, false);
		assert.equal((await db.list()).length, 1);
		await client.query("BEGIN");
		await client.query("SELECT set_config('bitovp.organization_id',$1,true)", [
			org,
		]);
		await client.query('SELECT 1 FROM "WatchRule" WHERE id=$1 FOR UPDATE', [
			ruleId,
		]);
		const newToken = randomBytes(32).toString("base64url");
		const transitionId = randomUUID();
		await request("beginTransition", { transitionId, targetSyncVersion: 1 });
		await request("stageToken", {
			newToken,
			oldTokenHash: null,
			tokenVersion: 1,
		});
		await request("reconcile");
		assert.equal(
			params.get("meta").pendingTransition.transitionId,
			transitionId,
		);
		await client.query(
			`INSERT INTO "WatchRuleEventWindow" (id,"watchRuleId","configRevision","enabledAt") VALUES ($1,$2,1,'2026-12-12T00:00:00.012')`,
			[randomUUID(), ruleId],
		);
		await client.query(
			'UPDATE "WatchRule" SET "eventEnabled"=true,"syncVersion"=1,"tokenVersion"=1,"s3EventTokenHash"=$1 WHERE id=$2',
			[createHash("sha256").update(newToken).digest("hex"), ruleId],
		);
		await client.query("COMMIT");
		assert.deepEqual(await databaseBlockers(app), ["WatchRule"]);
		await request("reconcileForStop");
		assert.deepEqual(await databaseBlockers(app), []);
		assert.equal(params.get("meta").pendingTransition, null);
		assert.equal(params.get("meta").enabled, true);
		assert.deepEqual(params.get("meta").windows, [
			[Date.parse("2026-12-12T00:00:00.012Z"), null, 1],
		]);
		assert.equal(params.get("token").current, newToken);
		assert.equal(params.get("token").next, null);
		console.log(
			"Managed WatchRule, manual exclusion, Unix socket and concurrent reconciliation passed",
		);
	} finally {
		client.release(true);
		server.close();
	}
}

// Run the probe under the same cwd and module graph as the short-lived
// inspection container, using the runtime role, including behind the fence.
async function liveArchiveFixture(admin, app, org, connectionString) {
	const channel = randomUUID(),
		run = randomUUID(),
		account = randomUUID(),
		archived = randomUUID();
	await admin.query(
		`INSERT INTO "LiveChannel" (id,"organizationId",name,plan,status,"updatedAt") VALUES ($1,$2,'fixture',$3,'STOPPED',now())`,
		[channel, org, { bitmovin: { accountId: account } }],
	);
	await admin.query(
		`INSERT INTO "LiveChannelRun" (id,"organizationId","liveChannelId",seq,"outputPrefix",status,"previousProviderEncodingIds","updatedAt") VALUES ($1,$2,$3,1,'fixture','STOPPED',ARRAY[$4::text],now())`,
		[run, org, channel, archived],
	);
	const inspect = () =>
		checkLiveInventory(async (...args) => {
			assert.deepEqual(args.slice(0, 7), [
				"run",
				"--rm",
				"--no-deps",
				"--pull",
				"never",
				"-T",
				"worker",
			]);
			return execFileSync(process.execPath, args.slice(8), {
				cwd: new URL("../apps/worker", import.meta.url),
				env: { ...process.env, DATABASE_URL: connectionString },
				encoding: "utf8",
				timeout: 30000,
			});
		});
	const lock = await fence(app);
	try {
		assert.deepEqual(await databaseBlockers(app, {}, inspect), [
			"LiveEncoderHistory",
		]);
	} finally {
		await lock.release();
	}
	for (const accountId of [randomUUID(), account]) {
		const proof = [
			{
				accountId,
				encodingId: archived,
				disposition: "TERMINAL",
				providerStatus: "CANCELED",
				observedAt: new Date().toISOString(),
			},
		];
		await admin.query(
			'UPDATE "LiveChannelRun" SET "rtmpRetirementEvidence"=$1 WHERE id=$2',
			[JSON.stringify(proof), run],
		);
		assert.deepEqual(
			await databaseBlockers(app, {}, inspect),
			account === accountId ? [] : ["LiveEncoderHistory"],
		);
	}
	await admin.query('DELETE FROM "LiveChannel" WHERE id=$1', [channel]);
	console.log(
		"Live encoder archive checks honor both the account and the terminal receipt",
	);
}

async function retirementFixture(admin, app, org, datasourceUrl) {
	const id = randomUUID();
	await admin.query(
		`INSERT INTO "WebhookRegistration" (id,"organizationId","bitmovinAccountId","encodingId",kind,status,"providerWebhookId","nextAttemptAt","updatedAt") VALUES ($1,$2,$3,'retire-me','encodingFinished','ACTIVE','hook',now()+interval '1 hour',now())`,
		[id, org, randomUUID()],
	);
	const check = async (blocked) => {
		assert.deepEqual(await databaseBlockers(app), []);
		assert.deepEqual(
			await databaseBlockers(app, undefined, undefined, true),
			blocked ? ["WebhookRegistration"] : [],
		);
	};
	const locked = await fence(app, true);
	try {
		await check(true);
		const writer = await admin.connect();
		try {
			await writer.query("BEGIN");
			await assert.rejects(
				writer.query(
					'LOCK TABLE "WebhookRegistration" IN ROW EXCLUSIVE MODE NOWAIT',
				),
				{ code: "55P03" },
			);
		} finally {
			await writer.query("ROLLBACK");
			writer.release();
		}
	} finally {
		await locked.release();
	}
	for (const [set, blocked] of [
		[`status='FAILED', "nextAttemptAt"=null,"providerWebhookId"=null`, true],
		[`status='SKIPPED',configuration='{"createAttempted":true}'`, true],
		[`configuration='{"createAttempted":false}'`, false],
		[`"claimedUntil"=now()`, true],
		[
			`status='DELETED',"claimedUntil"=null,"providerWebhookId"='tombstone'`,
			true,
		],
		[`"deletedAt"=now()`, false],
	]) {
		await admin.query(
			`UPDATE "WebhookRegistration" SET ` + set + " WHERE id=$1",
			[id],
		);
		await check(blocked);
	}
	// The last row is a settled tombstone. A real retry queued behind the
	// fence must commit on release and block the required post-stop rescan.
	await sweepFixture(admin, app, datasourceUrl, { retry: { id, org } });
	await check(true);
	await admin.query('DELETE FROM "WebhookRegistration" WHERE id=$1', [id]);
}
