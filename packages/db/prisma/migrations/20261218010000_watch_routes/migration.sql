BEGIN;

-- Existing event receivers are manual integrations, even in an AWS installation.
ALTER TABLE "WatchRule"
  ADD COLUMN "awsManagedEventRouting" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "configRevision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "syncVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "syncedVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastSyncedAt" TIMESTAMP(3),
  ADD COLUMN "lastSyncError" TEXT,
  ADD COLUMN "outputLocationPresetId" UUID,
  ADD COLUMN "outputCredentialId" UUID,
  ADD COLUMN "outputBucket" TEXT,
  ADD COLUMN "outputBasePrefix" TEXT,
  ADD COLUMN "outputAzureAccountName" TEXT,
  ADD CONSTRAINT "WatchRule_managed_s3" CHECK (NOT "awsManagedEventRouting" OR "triggerMode" = 'AWS_S3_EVENT'),
  ADD CONSTRAINT "WatchRule_outputLocationPresetId_fkey" FOREIGN KEY ("outputLocationPresetId") REFERENCES "StorageLocationPreset"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRule_outputLocationPresetId_tenant_fkey" FOREIGN KEY ("organizationId","outputLocationPresetId") REFERENCES "StorageLocationPreset"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT "WatchRule_outputCredentialId_fkey" FOREIGN KEY ("outputCredentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRule_outputCredentialId_tenant_fkey" FOREIGN KEY ("organizationId","outputCredentialId") REFERENCES "Credential"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "WatchedObject"
  ADD COLUMN "acceptedConfigRevision" INTEGER,
  ADD COLUMN "acceptedEventTime" TIMESTAMP(3),
  ADD COLUMN "holdReason" TEXT;

CREATE TABLE "WatchRuleEventWindow" (
  "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
  "id" UUID PRIMARY KEY,
  "watchRuleId" UUID NOT NULL,
  "configRevision" INTEGER NOT NULL,
  "enabledAt" TIMESTAMP(3) NOT NULL,
  "disabledAt" TIMESTAMP(3),
  CHECK ("disabledAt" IS NULL OR "disabledAt" >= "enabledAt")
);
CREATE INDEX "WatchRuleEventWindow_watchRuleId_enabledAt_idx" ON "WatchRuleEventWindow"("watchRuleId", "enabledAt");
CREATE UNIQUE INDEX "WatchRuleEventWindow_one_open" ON "WatchRuleEventWindow"("watchRuleId") WHERE "disabledAt" IS NULL;

CREATE TABLE "WatchRuleConfigRevision" (
  "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
  "id" UUID PRIMARY KEY,
  "watchRuleId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "presetId" UUID NOT NULL,
  "presetRevision" INTEGER NOT NULL,
  "presetName" TEXT NOT NULL,
  "extensions" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "outputCredentialId" UUID,
  "outputBucket" TEXT,
  "outputBasePrefix" TEXT,
  "outputPrefixTemplate" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "WatchRuleConfigRevision_watchRuleId_revision_key" ON "WatchRuleConfigRevision"("watchRuleId", "revision");

INSERT INTO "WatchRuleConfigRevision" ("organizationId", "id", "watchRuleId", "revision", "presetId", "presetRevision", "presetName", "extensions", "outputPrefixTemplate", "createdAt")
SELECT r."organizationId", gen_random_uuid(), r.id, 1, p.id, p.revision, p.name, r.extensions, r."outputPrefixTemplate", r."createdAt"
FROM "WatchRule" r JOIN "Preset" p ON p.id = r."presetId" AND p."organizationId" = r."organizationId";

CREATE UNIQUE INDEX "WatchRuleEventWindow_organizationId_id_key" ON "WatchRuleEventWindow"("organizationId", "id");
ALTER TABLE "WatchRuleEventWindow"
  ADD CONSTRAINT "WatchRuleEventWindow_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRuleEventWindow_watchRuleId_fkey" FOREIGN KEY ("watchRuleId") REFERENCES "WatchRule"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRuleEventWindow_watchRuleId_tenant_fkey" FOREIGN KEY ("organizationId","watchRuleId") REFERENCES "WatchRule"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "WatchRuleEventWindow" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "WatchRuleEventWindow" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WatchRuleEventWindow" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "WatchRuleEventWindow" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE UNIQUE INDEX "WatchRuleConfigRevision_organizationId_id_key" ON "WatchRuleConfigRevision"("organizationId", "id");
ALTER TABLE "WatchRuleConfigRevision"
  ADD CONSTRAINT "WatchRuleConfigRevision_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRuleConfigRevision_watchRuleId_fkey" FOREIGN KEY ("watchRuleId") REFERENCES "WatchRule"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "WatchRuleConfigRevision_watchRuleId_tenant_fkey" FOREIGN KEY ("organizationId","watchRuleId") REFERENCES "WatchRule"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "WatchRuleConfigRevision" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "WatchRuleConfigRevision" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WatchRuleConfigRevision" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "WatchRuleConfigRevision" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

COMMIT;
