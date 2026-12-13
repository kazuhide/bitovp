-- Tenant-scoped, oldest-first retention passes.
CREATE INDEX "AuditLog_organizationId_at_id_idx" ON "AuditLog" ("organizationId", "at", "id");
CREATE INDEX "StartupSample_organizationId_observedAt_id_idx" ON "StartupSample" ("organizationId", "observedAt", "id");
CREATE INDEX "AlertEvent_organizationId_resolvedAt_id_idx" ON "AlertEvent" ("organizationId", "resolvedAt", "id");
CREATE INDEX "LiveHeartbeat_organizationId_at_id_idx" ON "LiveHeartbeat" ("organizationId", "at", "id");
