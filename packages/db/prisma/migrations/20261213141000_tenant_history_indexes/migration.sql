-- Tenant-scoped, oldest-first retention passes.
-- Keep retained writes out of every bounded scan. Match the literal
-- predicate in history-retention.ts even when using a generic plan.
CREATE INDEX "AuditLog_expirable_reads_idx" ON "AuditLog" ("organizationId", "at", "id")
  WHERE method IN ('GET', 'HEAD') AND path NOT LIKE 'worker:alert-default-seed%';
CREATE INDEX "StartupSample_organizationId_observedAt_id_idx" ON "StartupSample" ("organizationId", "observedAt", "id");
CREATE INDEX "AlertEvent_organizationId_resolvedAt_id_idx" ON "AlertEvent" ("organizationId", "resolvedAt", "id");
CREATE INDEX "LiveHeartbeat_organizationId_at_id_idx" ON "LiveHeartbeat" ("organizationId", "at", "id");
