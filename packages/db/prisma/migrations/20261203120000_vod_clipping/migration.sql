CREATE TABLE "VodClipOperation" (
  "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
  "id" UUID NOT NULL,
  "contentId" UUID NOT NULL,
  "contentRevisionId" UUID NOT NULL,
  "analysisTaskId" UUID,
  "kind" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'QUEUED',
  "settingsVersion" UUID NOT NULL,
  "requestKey" VARCHAR(64) NOT NULL,
  "requestHash" CHAR(64) NOT NULL,
  "binding" JSONB NOT NULL,
  "prompt" TEXT,
  "subtitles" BOOLEAN,
  "providerId" TEXT,
  "providerEncodingId" TEXT,
  "preparedSource" JSONB,
  "renders" JSONB NOT NULL DEFAULT '[]',
  "leaseToken" UUID,
  "leaseUntil" TIMESTAMP(3),
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VodClipOperation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VodClipOperation_organizationId_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "VodClipOperation_request_key" UNIQUE ("organizationId", "contentId", "kind", "requestKey"),
  CONSTRAINT "VodClipOperation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "VodClipOperation_contentId_fkey" FOREIGN KEY ("contentId") REFERENCES "Content"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "VodClipOperation_contentRevisionId_fkey" FOREIGN KEY ("contentRevisionId") REFERENCES "ContentRevision"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "VodClipOperation_contentId_tenant_fkey" FOREIGN KEY ("organizationId","contentId") REFERENCES "Content"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "VodClipOperation_contentRevisionId_tenant_fkey" FOREIGN KEY ("organizationId","contentRevisionId") REFERENCES "ContentRevision"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "VodClipOperation_analysisTaskId_fkey" FOREIGN KEY ("analysisTaskId") REFERENCES "VodClipOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "VodClipOperation_analysisTaskId_tenant_fkey" FOREIGN KEY ("organizationId","analysisTaskId") REFERENCES "VodClipOperation"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "VodClipOperation_kind_check" CHECK (
    ("kind" = 'ANALYSIS' AND "analysisTaskId" IS NULL AND "prompt" IS NULL AND "subtitles" IS NULL) OR
    ("kind" = 'CLIP' AND "analysisTaskId" IS NOT NULL AND "prompt" IS NOT NULL AND "subtitles" IS NOT NULL)
  ),
  CONSTRAINT "VodClipOperation_state_check" CHECK ("state" IN ('QUEUED','CREATING','START_PENDING','STARTING','RUNNING','READY','FINISHED','FAILED','UNCERTAIN')),
  CONSTRAINT "VodClipOperation_lease_check" CHECK (("leaseToken" IS NULL) = ("leaseUntil" IS NULL)),
  CONSTRAINT "VodClipOperation_json_check" CHECK (jsonb_typeof("binding") = 'object' AND jsonb_typeof("renders") = 'array')
);

CREATE INDEX "VodClipOperation_due" ON "VodClipOperation" ("organizationId", "state", "availableAt");
CREATE INDEX "VodClipOperation_content" ON "VodClipOperation" ("organizationId", "contentId", "createdAt");
CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "VodClipOperation" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "VodClipOperation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "VodClipOperation" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "VodClipOperation" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);
