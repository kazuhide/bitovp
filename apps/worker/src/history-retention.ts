import {
	type Env,
	parseRunHeartbeatSummary,
	RUN_HEARTBEAT_SUMMARY_VERSION,
} from "@bitovp/core";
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
	] as const;
}

/** A restart clears the summary of a revivable ERROR run. Keep those rows
 * until there is sticky provider terminal evidence. Lock the channel, run
 * and candidate samples through both validation and deletion. */
async function pruneStoppedHeartbeats(prisma: AppPrismaClient, org: string) {
	return prisma.$transaction(
		async (tx) => {
			const candidates = await tx.$queryRaw<
				{ id: string; liveChannelRunId: string | null; at: Date }[]
			>`
			SELECT h.id, h."liveChannelRunId", h."at" FROM "LiveHeartbeat" h
			WHERE h."organizationId" = ${org}::uuid
			  AND h."at" < (statement_timestamp() AT TIME ZONE 'UTC')
			        - ${HEARTBEAT_RETENTION_MS / DAY_MS}::integer * INTERVAL '1 day'
			  AND EXISTS (SELECT 1 FROM "LiveChannel" c
			    WHERE c.id = h."liveChannelId" AND c."organizationId" = h."organizationId"
			      AND (c.status = 'STOPPED' OR (c.status = 'ERROR' AND h."liveChannelRunId" IS NOT NULL))
			    FOR SHARE OF c SKIP LOCKED)
			  AND (h."liveChannelRunId" IS NULL OR EXISTS (
			    SELECT 1 FROM "LiveChannelRun" r WHERE r.id = h."liveChannelRunId"
			      AND r."organizationId" = h."organizationId" AND r."liveChannelId" = h."liveChannelId"
			      AND r."endedAt" IS NOT NULL
			      AND (r.status = 'STOPPED' OR (r.status = 'ERROR' AND r."providerTerminalAt" IS NOT NULL))
			      AND r."heartbeatSummaryAt" IS NOT NULL
			      AND r."heartbeatSummary"->>'version' = ${String(RUN_HEARTBEAT_SUMMARY_VERSION)}
			      AND r."heartbeatSummary"->>'rowsPruned' = 'false'
			      AND r."heartbeatSummary"->>'firstAt' IS NOT NULL
			      AND r."heartbeatSummary"->>'lastAt' IS NOT NULL
			    FOR SHARE OF r SKIP LOCKED))
			ORDER BY h."at", h.id LIMIT ${BATCH} FOR UPDATE OF h SKIP LOCKED
		`;
			if (!candidates.length) return 0;
			const ids = [
				...new Set(
					candidates.flatMap((row) =>
						row.liveChannelRunId ? [row.liveChannelRunId] : [],
					),
				),
			];
			// Decode each run once with the same contract as the run-health view.
			// Unknown versions, damaged summaries and uncovered samples stay put.
			const runs = ids.length
				? await tx.liveChannelRun.findMany({
						where: { organizationId: org, id: { in: ids } },
						select: { id: true, heartbeatSummary: true },
					})
				: [];
			const summaries = new Map(
				runs.map((run) => [
					run.id,
					parseRunHeartbeatSummary(run.heartbeatSummary),
				]),
			);
			const expired = candidates
				.filter(({ liveChannelRunId, at }) => {
					if (!liveChannelRunId) return true;
					const summary = summaries.get(liveChannelRunId);
					return (
						summary &&
						!summary.rowsPruned &&
						summary.sampleCount > 0 &&
						summary.firstAt &&
						summary.lastAt &&
						Date.parse(summary.firstAt) <= at.getTime() &&
						at.getTime() <= Date.parse(summary.lastAt)
					);
				})
				.map((row) => row.id);
			if (!expired.length) return 0;
			const { count } = await tx.liveHeartbeat.deleteMany({
				where: { organizationId: org, id: { in: expired } },
			});
			return count;
		},
		{ statementTimeoutMs: 2000 },
	);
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
	try {
		result.heartbeat = await pruneStoppedHeartbeats(prisma, org);
	} catch {
		failed.push("heartbeat");
	}
	if (failed.length) {
		console.error("[history] retention failed, will retry", failed);
		throw new Error("Tenant history retention failed");
	}
	return result;
}
