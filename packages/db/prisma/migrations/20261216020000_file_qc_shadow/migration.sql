BEGIN;

CREATE TABLE "FileQcShadowRun" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "qcJobId" UUID NOT NULL,
    "committedFinishedAt" TIMESTAMP(3) NOT NULL,
    "committedAttempts" INTEGER NOT NULL,
    "targetSha256" CHAR(64) NOT NULL,
    "sourceIdentityDigest" CHAR(64) NOT NULL,
    "profileDigest" CHAR(64) NOT NULL,
    "shadowSchemaVer" INTEGER NOT NULL,
    "detectorVersions" JSONB NOT NULL,
    "detectorVersionsDigest" CHAR(64) NOT NULL,
    "payloadDigest" CHAR(64) NOT NULL,
    "overallStatus" VARCHAR(32) NOT NULL,
    "receiptsJson" JSONB NOT NULL,
    "reconciliationJson" JSONB NOT NULL,
    "byteStatsJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileQcShadowRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FileQcShadowPayload" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "shadowRunId" UUID NOT NULL,
    "detector" VARCHAR(16) NOT NULL,
    "streamIndex" INTEGER NOT NULL,
    "eventCount" INTEGER NOT NULL,
    "rawBytes" INTEGER NOT NULL,
    "storedBytes" INTEGER NOT NULL,
    "eventsJson" JSONB,
    "eventsGzip" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileQcShadowPayload_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FileQcShadowRun_qcJobId_key" ON "FileQcShadowRun"("qcJobId");

CREATE INDEX "FileQcShadowRun_organizationId_createdAt_idx" ON "FileQcShadowRun"("organizationId", "createdAt" DESC);

CREATE UNIQUE INDEX "FileQcShadowRun_organizationId_id_key" ON "FileQcShadowRun"("organizationId", "id");

CREATE UNIQUE INDEX "FileQcShadowRun_organizationId_qcJobId_key" ON "FileQcShadowRun"("organizationId", "qcJobId");

CREATE UNIQUE INDEX "FileQcShadowPayload_organizationId_id_key" ON "FileQcShadowPayload"("organizationId", "id");

CREATE UNIQUE INDEX "FileQcShadowPayload_organizationId_shadowRunId_detector_str_key" ON "FileQcShadowPayload"("organizationId", "shadowRunId", "detector", "streamIndex");

ALTER TABLE "FileQcShadowRun" ADD CONSTRAINT "FileQcShadowRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcShadowRun" ADD CONSTRAINT "FileQcShadowRun_qcJobId_fkey" FOREIGN KEY ("qcJobId") REFERENCES "FileQcJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FileQcShadowPayload" ADD CONSTRAINT "FileQcShadowPayload_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcShadowPayload" ADD CONSTRAINT "FileQcShadowPayload_shadowRunId_fkey" FOREIGN KEY ("shadowRunId") REFERENCES "FileQcShadowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cast the varchar operands before IN so pg_dump and pg_restore keep the
-- same text-array expression in both CHECK definitions.
ALTER TABLE "FileQcShadowRun"
  ADD CONSTRAINT "FileQcShadowRun_qcJobId_tenant_fkey"
    FOREIGN KEY ("organizationId","qcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT "FileQcShadowRun_receipt_check" CHECK (
    "committedAttempts" >= 1 AND "shadowSchemaVer" >= 1 AND
    "targetSha256" ~ '^[0-9a-f]{64}$' AND
    "sourceIdentityDigest" ~ '^[0-9a-f]{64}$' AND
    "profileDigest" ~ '^[0-9a-f]{64}$' AND
    "detectorVersionsDigest" ~ '^[0-9a-f]{64}$' AND
    "payloadDigest" ~ '^[0-9a-f]{64}$' AND
    "overallStatus"::text IN ('COMPLETE','TRUNCATED_AT_CAP','INVALID_OR_INCOMPLETE','NOT_APPLICABLE','NOT_SUPPORTED_BUILD') AND
    jsonb_typeof("detectorVersions") = 'object' AND
    jsonb_typeof("receiptsJson") = 'object' AND
    jsonb_typeof("reconciliationJson") = 'object' AND
    jsonb_typeof("byteStatsJson") = 'object'
  );

ALTER TABLE "FileQcShadowPayload"
  ADD CONSTRAINT "FileQcShadowPayload_shadowRunId_tenant_fkey"
    FOREIGN KEY ("organizationId","shadowRunId") REFERENCES "FileQcShadowRun"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT "FileQcShadowPayload_events_check" CHECK (
    "detector"::text IN ('VIDEOQC','AUDIOQC') AND "streamIndex" >= 0 AND
    "eventCount" BETWEEN 0 AND 3200 AND "rawBytes" BETWEEN 1 AND 2097152 AND "storedBytes" BETWEEN 1 AND 262144 AND (
      ("eventsJson" IS NOT NULL AND "eventsGzip" IS NULL AND "rawBytes" <= 32768 AND
       "rawBytes" = "storedBytes" AND jsonb_typeof("eventsJson") = 'array' AND jsonb_array_length("eventsJson") = "eventCount")
      OR ("eventsJson" IS NULL AND "eventsGzip" IS NOT NULL AND "rawBytes" > 32768 AND
          octet_length("eventsGzip") = "storedBytes")
    )
  );

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "FileQcShadowRun" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "FileQcShadowRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileQcShadowRun" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "FileQcShadowRun" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "FileQcShadowPayload" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "FileQcShadowPayload" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileQcShadowPayload" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "FileQcShadowPayload" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

COMMIT;
