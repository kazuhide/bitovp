import type { Env } from "@bitovp/core";
import { type AppPrismaClient, dbSql, tenantOrganizationId } from "@bitovp/db";
import { HEARTBEAT_RETENTION_MS } from "./heartbeat-cadence";

const BATCH = 500;
const DAY_MS = 86_400_000;

type Policy = Pick<
	Env,
	| "ACCESS_EVENT_RETENTION_DAYS"
	| "AUDIT_READ_RETENTION_DAYS"
	| "ALERT_EVENT_RETENTION_DAYS"
	| "STARTUP_SAMPLE_RETENTION_DAYS"
>;

// Identifiers here are fixed SQL literals. Only the retention period and
// organization come from outside. Keep write evidence available indefinitely:
// alerts use POLICY markers, and Live reads provider provenance from POSTs.
function policies(env: Policy) {
	return [
		{
			name: "access",
			table: dbSql`"AccessEvent"`,
			at: dbSql`"createdAt"`,
			days: env.ACCESS_EVENT_RETENTION_DAYS,
			eligible: dbSql`TRUE`,
		},
		{
			name: "audit",
			table: dbSql`"AuditLog"`,
			at: dbSql`"at"`,
			days: env.AUDIT_READ_RETENTION_DAYS,
			eligible: dbSql`h.method IN ('GET','HEAD') AND h.path NOT LIKE 'worker:alert-default-seed%'`,
		},
		{
			name: "alert",
			table: dbSql`"AlertEvent"`,
			at: dbSql`"resolvedAt"`,
			days: env.ALERT_EVENT_RETENTION_DAYS,
			eligible: dbSql`h."resolvedAt" IS NOT NULL`,
		},
		{
			name: "startup",
			table: dbSql`"StartupSample"`,
			at: dbSql`"observedAt"`,
			days: env.STARTUP_SAMPLE_RETENTION_DAYS,
			// A sample deliberately survives deletion of the channel and run.
			eligible: dbSql`h."cleanupError" IS NULL AND (
					NOT EXISTS (SELECT 1 FROM "LiveChannelRun" r WHERE r.id = h."liveChannelRunId")
					OR EXISTS (SELECT 1 FROM "LiveChannelRun" r WHERE r.id = h."liveChannelRunId"
					  AND r."endedAt" IS NOT NULL AND r.status IN ('STOPPED','ERROR')
					  FOR SHARE OF r SKIP LOCKED))`,
		},
		{
			name: "heartbeat",
			table: dbSql`"LiveHeartbeat"`,
			at: dbSql`"at"`,
			days: HEARTBEAT_RETENTION_MS / DAY_MS,
			// A revive clears the summary. Hold a row lock on both the channel and
			// the summarized run until the corresponding delete commits.
			eligible: dbSql`EXISTS (SELECT 1 FROM "LiveChannel" c
					 WHERE c.id = h."liveChannelId" AND c.status IN ('STOPPED','ERROR')
					 FOR SHARE OF c SKIP LOCKED)
					AND (h."liveChannelRunId" IS NULL OR EXISTS (
					 SELECT 1 FROM "LiveChannelRun" r WHERE r.id = h."liveChannelRunId"
					  AND r."liveChannelId" = h."liveChannelId"
					  AND r."endedAt" IS NOT NULL AND r.status IN ('STOPPED','ERROR')
					  AND r."heartbeatSummaryAt" IS NOT NULL AND r."heartbeatSummary" IS NOT NULL
					  FOR SHARE OF r SKIP LOCKED))`,
		},
	] as const;
}

/** Short transactions keep unrelated tables and tenants independent on failure. */
export async function pruneTenantHistory(prisma: AppPrismaClient, env: Policy) {
	const org = tenantOrganizationId(prisma);
	if (!org) throw new Error("History retention requires tenant context");
	const result: Record<string, number> = {};
	const failed: string[] = [];
	for (const { name, table, at, days, eligible } of policies(env)) {
		if (!days) continue;
		try {
			result[name] = await prisma.$transaction(
				(tx) => tx.$executeRaw`
					WITH stale AS (
					 SELECT h.id FROM ${table} h
					 WHERE h."organizationId" = ${org}::uuid
					 AND h.${at} < (statement_timestamp() AT TIME ZONE 'UTC') - ${days}::integer * INTERVAL '1 day'
					 AND ${eligible}
					 ORDER BY h.${at}, h.id LIMIT ${BATCH}
					 FOR UPDATE OF h SKIP LOCKED
					)
					DELETE FROM ${table} AS expired USING stale
					WHERE expired.id = stale.id AND expired."organizationId" = ${org}::uuid`,
				{ statementTimeoutMs: 2000 },
			);
		} catch {
			failed.push(name);
		}
	}
	if (failed.length) {
		console.error("[history] retention failed, will retry", failed);
		throw new Error("Tenant history retention failed");
	}
	return result;
}
