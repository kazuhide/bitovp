BEGIN;
-- Keep retained writes out of every bounded scan. Match the literal
-- predicate in history-retention.ts even when using a generic plan.
CREATE INDEX "AuditLog_expirable_reads_idx" ON "AuditLog" ("organizationId", "at", "id")
  WHERE method IN ('GET', 'HEAD') AND path NOT LIKE 'worker:alert-default-seed%';
DROP INDEX "AuditLog_organizationId_at_id_idx";
COMMIT;
