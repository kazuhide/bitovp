import { readFileSync } from "node:fs";

const live = `status IN ('PROVISIONING','RUNNING','STOPPING')
 OR ("bitmovinEncodingId" IS NOT NULL AND NOT (status='STOPPED' AND error IS NULL)
     AND "encoderStoppedConfirmedFor" IS DISTINCT FROM "bitmovinEncodingId")
 OR "liveToVod"->>'status'='RUNNING'`;
const lease = `status NOT IN ('FINISHED','ERROR','CANCELED') OR "leaseToken" IS NOT NULL OR "leaseUntil" IS NOT NULL`;
const running = "status IN ('PENDING','RUNNING')";
export const conditions = {
	EncodingJob: readFileSync(new URL("vod-active.sql", import.meta.url), "utf8"),
	LiveChannel:
		live +
		` OR "provisionClaimedAt" IS NOT NULL OR (status='CREATED' AND "initialProvisionQueuedAt" IS NOT NULL)`,
	LiveChannelRun: live,
	LiveSchedule: `status='ARMED' OR (status='FIRED' AND "dispatchedAt" IS NULL)`,
	LiveEffectClaim: "state NOT IN ('ACKED','FAILED','RESOLVED')",
	WatchRule:
		'"awsManagedEventRouting" AND ("syncVersion" <> "syncedVersion" OR "lastSyncError" IS NOT NULL OR "lastSyncedAt" IS NULL)',
	WatchedObject: `(state IN ('SEEN','STABLE') OR (state='SUBMITTED' AND "encodingJobId" IS NULL))
     AND EXISTS (SELECT 1 FROM "WatchRule" r WHERE r.id=j."watchRuleId" AND
       CASE WHEN r."triggerMode"='POLL' THEN r.enabled ELSE r."eventEnabled" END)`,
	NativeEncodingOperation: "state='PENDING'",
	EncodingResourceRemoval: "state IN ('SENDING','UNKNOWN')",
	NativeCodecConfiguration: `state IN ('CREATING','DELETING') OR "pendingCreateRequest" IS NOT NULL OR "deleteToken" IS NOT NULL`,
	DnsMappingWriteFence: "TRUE",
	ResetCleanupTask: '"settledAt" IS NULL',
	VodClipOperation: "state NOT IN ('FINISHED','FAILED')",
	VmafJob: running,
	VmafComputeTask: '"cleanedAt" IS NULL',
	FileQcJob: lease,
	RemediationJob: lease,
	ManifestJob: running,
	VodInputPreviewTask: running,
	SlateNormalization: "status IN ('QUEUED','NORMALIZING','REGISTERING')",
	StorageInspection: running,
	EncodingExperimentTrial: running,
	FeederSession: `status NOT IN ('STOPPED','ERROR') OR (pid IS NOT NULL AND "processGoneAt" IS NULL)
     OR ("publisherClaimedAt" IS NOT NULL AND "publisherReleasedAt" IS NULL)`,
};
// Only permanent disposal destroys the reconciler's retry state. Do not
// require a live evaluation host to revoke subscriptions on every poweroff.
// DELETED keeps historical provider IDs. A skipped intent with no POST,
// target, outstanding claim or retry also leaves nothing external to remove.
const retirementCondition = `"claimedUntil" IS NOT NULL OR "nextAttemptAt" IS NOT NULL OR NOT (
 (status='DELETED' AND "deletedAt" IS NOT NULL) OR
 (status='SKIPPED' AND "providerWebhookId" IS NULL AND url IS NULL
   AND (configuration->'createAttempted' IS NULL OR configuration->'createAttempted'='false'::jsonb))
)`;
const checks = Object.entries(conditions)
	.map(
		([table, where]) =>
			`SELECT '${table}' AS blocker WHERE EXISTS(SELECT 1 FROM public."${table}" j WHERE ${where})`,
	)
	.join("\nUNION ALL\n");

// Use the same proof parser as the application, including TRANSFER_ERROR
// with a durable terminal receipt and proved pre-dispatch cancellation.
export async function aisaBlocked(run, channel) {
	const { require } = await import("tsx/cjs/api");
	const {
		aisaLiveFinalization,
		aisaLiveNeverStarted,
	} = require("../../../packages/core/src/live/aisa-finalization.ts", import.meta
		.url);
	return (
		aisaLiveFinalization(run) === "PENDING" &&
		!aisaLiveNeverStarted(run, channel)
	);
}

const counts = Object.entries(conditions)
	.map(
		([table, where]) =>
			`SELECT '${table}' AS blocker, count(*)::int AS n FROM public."${table}" j WHERE ${where}`,
	)
	.join("\nUNION ALL\n");

// Reuse the application's evidence parser and generated client. Running
// only this read-only command keeps Web and Worker quiescent during rescan.
export async function checkLiveInventory(compose) {
	const source = readFileSync(
		new URL("./live-inventory.mjs", import.meta.url),
		"utf8",
	);
	const { remaining } = JSON.parse(
		await compose(
			"run",
			"--rm",
			"--no-deps",
			"--pull",
			"never",
			"-T",
			"worker",
			"node",
			"--import",
			"tsx",
			"--input-type=module",
			"--eval",
			source,
		),
	);
	if (!Number.isSafeInteger(remaining) || remaining < 0)
		throw new Error("Invalid live inventory");
	return remaining;
}

export async function databaseBlockers(
	pool,
	details,
	inspectLive,
	retire = false,
) {
	let hasChannels = false;
	const blockers = new Set();
	const client = await pool.connect();
	try {
		const { rows: organizations } = await client.query(
			'SELECT id FROM public."Organization"',
		);
		// Even an empty installation must execute the SQL to check schema compatibility.
		for (const { id } of organizations.length ? organizations : [{ id: "" }]) {
			await client.query("BEGIN READ ONLY");
			await client.query(
				"SELECT set_config('bitovp.organization_id',$1,true)",
				[id],
			);
			if (retire) {
				const {
					rows: [{ n }],
				} = await client.query(
					`SELECT count(*)::int AS n FROM public."WebhookRegistration" WHERE ` +
						retirementCondition,
				);
				if (details)
					details.WebhookRegistration = (details.WebhookRegistration ?? 0) + n;
				if (n !== 0) blockers.add("WebhookRegistration");
			}
			const { rows } = await client.query(details ? counts : checks);
			for (const { blocker, n } of rows) {
				if (details) details[blocker] = (details[blocker] ?? 0) + n;
				if (n !== 0) blockers.add(blocker);
			}
			if (!hasChannels)
				hasChannels =
					(await client.query('SELECT 1 FROM public."LiveChannel" LIMIT 1'))
						.rowCount > 0;
			const aisa =
				await client.query(`SELECT to_jsonb(r) AS run,to_jsonb(c) AS channel
    FROM public."LiveChannelRun" r LEFT JOIN public."LiveChannel" c
      ON c.id=r."liveChannelId" AND c."organizationId"=r."organizationId"
    WHERE r."aisaAnalysisId" IS NOT NULL`);
			for (const { run, channel } of aisa.rows)
				if (!channel || (await aisaBlocked(run, channel))) {
					blockers.add("AISA");
					if (details) details.AISA = (details.AISA ?? 0) + 1;
				}
			await client.query("COMMIT");
		}
		if (hasChannels) {
			const pending = await inspectLive();
			if (details) details.LiveEncoderHistory = pending;
			if (pending) blockers.add("LiveEncoderHistory");
		}
		return [...blockers];
	} catch (e) {
		await client.query("ROLLBACK").catch(() => {});
		throw e;
	} finally {
		client.release();
	}
}

// Exact prepared statements emitted by Prisma for the two periodic updates
// in vod-input-preview/cleanup.ts. A different or truncated query must never
// authorize cancellation. The PostgreSQL fixture captures both via Prisma.
const previewSweeps = [
	'UPDATE "public"."VodInputPreviewTask" SET "status" = $1, "stage" = $2, "cancelRequestedAt" = $3, "finishedAt" = $4, "updatedAt" = $5 WHERE ("public"."VodInputPreviewTask"."status" IN ($6,$7) AND "public"."VodInputPreviewTask"."expiresAt" <= $8)',
	'UPDATE "public"."VodInputPreviewTask" SET "status" = $1, "stage" = $2, "leaseToken" = $3, "leaseUntil" = $4, "finishedAt" = $5, "error" = $6, "updatedAt" = $7 WHERE ("public"."VodInputPreviewTask"."status" = $8 AND "public"."VodInputPreviewTask"."leaseUntil" < $9 AND "public"."VodInputPreviewTask"."attempts" >= $10)',
];

// registrar.ts issues this exact Prisma DELETE to prune expired tombstones
// even on an idle installation. Only retirement fences this table. Do not
// interrupt registration, reconciliation or provider-deletion updates.
const registrarPrune =
	'DELETE FROM "public"."WebhookRegistration" WHERE ("public"."WebhookRegistration"."status" = CAST($1::text AS "public"."WebhookRegistrationStatus") AND "public"."WebhookRegistration"."claimedUntil" IS NULL AND "public"."WebhookRegistration"."deletedAt" < $2)';

// Dedicated connection. A reconnect must never silently replace a lost lock.
export async function fence(pool, retire = false) {
	const tables = Object.keys(conditions);
	if (retire) tables.push("WebhookRegistration");
	tables.sort();
	const client = await pool.connect();
	let lost = false;
	const onError = () => {
		lost = true;
	};
	client.on("error", onError);
	async function release() {
		try {
			await client.query("ROLLBACK");
		} finally {
			client.off("error", onError);
			client.release(true);
		}
	}
	async function verify() {
		const {
			rows: [row],
		} = await client.query(
			`SELECT count(DISTINCT l.relation)::int AS n
    FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
    WHERE l.pid=pg_backend_pid() AND l.locktype='relation' AND l.granted
      AND l.mode='ExclusiveLock' AND c.relnamespace='public'::regnamespace
      AND c.relname=ANY($1::text[])`,
			[tables],
		);
		if (lost || row.n !== tables.length) throw new Error("LOCK_LOST");
	}
	// Use an independent, autocommitted observer. An observation error must
	// not abort the transaction that guards every external work table.
	async function cancelPreviewSweep(address) {
		await verify();
		const { rows } = await pool.query(
			`SELECT pg_cancel_backend(a.pid) AS sent
               FROM pg_stat_activity a
               JOIN pg_locks w ON w.pid = a.pid
               JOIN pg_locks f ON f.database = w.database AND f.relation = w.relation
              WHERE f.pid = $1 AND f.locktype = 'relation' AND f.granted AND f.mode = 'ExclusiveLock'
                AND w.locktype = 'relation' AND NOT w.granted AND w.mode = 'RowExclusiveLock'
                AND a.datname = current_database() AND a.usename = current_user
                AND a.backend_type = 'client backend' AND a.client_addr = $2::inet
                AND a.state = 'active' AND a.wait_event_type = 'Lock'
                -- A truncated per-record statement can look exactly like a sweep.
                AND pg_size_bytes(current_setting('track_activity_query_size')) >= 1024
                AND ((w.relation = 'public."VodInputPreviewTask"'::regclass AND a.query = ANY($3::text[]))
                  OR (w.relation = 'public."WebhookRegistration"'::regclass AND a.query = $4::text))
                AND f.pid = ANY(pg_blocking_pids(a.pid))`,
			[
				client.processID,
				address,
				previewSweeps,
				retire ? registrarPrune : null,
			],
		);
		await verify();
		if (rows.some((row) => !row.sent))
			throw new Error("PREVIEW_SWEEP_CANCEL_FAILED");
		return rows.length;
	}
	try {
		await client.query("BEGIN");
		await client.query(
			"LOCK TABLE " +
				tables.map((name) => `ONLY public."${name}"`).join(", ") +
				" IN EXCLUSIVE MODE NOWAIT",
		);
		await verify();
		return { verify, release, cancelPreviewSweep };
	} catch (e) {
		await release().catch(() => {});
		throw e;
	}
}
