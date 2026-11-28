ALTER TABLE "NativeEncodingOperation"
  ADD COLUMN "cmafProtectionCandidate" JSONB,
  ADD CONSTRAINT "NativeEncodingOperation_cmaf_candidate_check" CHECK (
    "cmafProtectionCandidate" IS NULL OR "action" = 'create-cmaf-content-protection'
  );

-- Provider representation UUIDs identify the same resource across local account aliases.
CREATE UNIQUE INDEX "NativeEncodingOperation_unresolved_cmaf_target"
  ON "NativeEncodingOperation" ("targetId")
  WHERE "targetId" IS NOT NULL
    AND "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
    AND "state" IN ('PENDING', 'UNKNOWN');
