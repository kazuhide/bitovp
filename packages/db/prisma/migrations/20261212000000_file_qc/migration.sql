BEGIN;

ALTER TABLE "EncodingJob" ADD COLUMN "deliveryWarnings" JSONB;

CREATE TYPE "FileQcDirection" AS ENUM ('INTAKE', 'OUTPUT');

CREATE TYPE "FileQcStatus" AS ENUM ('PENDING', 'STAGING', 'PROBING', 'ANALYZING', 'EVALUATING', 'FINISHED', 'ERROR', 'CANCELED');

CREATE TYPE "FileQcVerdict" AS ENUM ('PASS', 'PASS_WITH_WARNINGS', 'NEEDS_REMEDIATION', 'FAIL');

CREATE TYPE "FileQcSeverity" AS ENUM ('INFO', 'WARN', 'ERROR', 'FATAL');

CREATE TYPE "FileQcCategory" AS ENUM ('CONTAINER', 'VIDEO_TECH', 'VIDEO_DEFECT', 'HDR_COLOR', 'AUDIO_TECH', 'AUDIO_LOUDNESS', 'AUDIO_DEFECT', 'ARTIFACT_SPEC');

CREATE TYPE "FileQcReviewStatus" AS ENUM ('OPEN', 'CONFIRMED', 'WAIVED', 'FALSE_POSITIVE');

CREATE TYPE "RemediationStatus" AS ENUM ('PENDING', 'RUNNING', 'VERIFYING', 'FINISHED', 'ERROR', 'CANCELED');

CREATE TABLE "QcProfile" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "slug" VARCHAR(80) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "direction" "FileQcDirection" NOT NULL DEFAULT 'INTAKE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "isBuiltIn" BOOLEAN NOT NULL DEFAULT false,
    "rules" JSONB NOT NULL,
    "remediationPolicy" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QcProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FileQcJob" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "direction" "FileQcDirection" NOT NULL,
    "status" "FileQcStatus" NOT NULL DEFAULT 'PENDING',
    "verdict" "FileQcVerdict",
    "triggerKey" VARCHAR(200),
    "requestHash" CHAR(64) NOT NULL,
    "encodingJobId" UUID,
    "presetId" UUID,
    "presetRevision" INTEGER,
    "qcProfileId" UUID,
    "qcProfileRevision" INTEGER,
    "referenceQcJobId" UUID,
    "credentialId" UUID NOT NULL,
    "namespaceId" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "sourceIdentity" JSONB,
    "targetSha256" CHAR(64),
    "targetBytes" BIGINT,
    "profileSnapshot" JSONB NOT NULL,
    "provenance" JSONB,
    "structuralProbe" JSONB,
    "signalSummary" JSONB,
    "recommendedActions" JSONB,
    "findingCounts" JSONB,
    "progressPct" INTEGER NOT NULL DEFAULT 0,
    "currentStage" VARCHAR(40),
    "leaseToken" UUID,
    "leaseUntil" TIMESTAMP(3),
    "cancelRequestedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FileQcJob_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FileQcFinding" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "qcJobId" UUID NOT NULL,
    "ruleId" VARCHAR(80) NOT NULL,
    "category" "FileQcCategory" NOT NULL,
    "severity" "FileQcSeverity" NOT NULL,
    "ignoredByRegion" BOOLEAN NOT NULL DEFAULT false,
    "streamIndex" INTEGER,
    "startSec" DOUBLE PRECISION,
    "endSec" DOUBLE PRECISION,
    "durationSec" DOUBLE PRECISION,
    "startFrame" INTEGER,
    "endFrame" INTEGER,
    "timecodeStart" VARCHAR(20),
    "timecodeEnd" VARCHAR(20),
    "measured" JSONB NOT NULL,
    "expected" JSONB,
    "message" TEXT NOT NULL,
    "evidenceThumbnailKey" TEXT,
    "reviewStatus" "FileQcReviewStatus" NOT NULL DEFAULT 'OPEN',
    "reviewNote" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileQcFinding_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FileQcTimeSeries" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "qcJobId" UUID NOT NULL,
    "streamTag" VARCHAR(16) NOT NULL,
    "metric" VARCHAR(32) NOT NULL,
    "intervalMs" INTEGER NOT NULL,
    "samplesJson" JSONB,
    "samplesGzip" BYTEA,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileQcTimeSeries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RemediationJob" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "id" UUID NOT NULL,
    "sourceQcJobId" UUID NOT NULL,
    "outputQcJobId" UUID,
    "status" "RemediationStatus" NOT NULL DEFAULT 'PENDING',
    "recipes" JSONB NOT NULL,
    "srcCredentialId" UUID NOT NULL,
    "srcNamespaceId" TEXT NOT NULL,
    "srcBucket" TEXT NOT NULL,
    "srcKey" TEXT NOT NULL,
    "srcSha256" CHAR(64) NOT NULL,
    "dstCredentialId" UUID NOT NULL,
    "dstNamespaceId" TEXT NOT NULL,
    "dstBucket" TEXT NOT NULL,
    "dstKey" TEXT NOT NULL,
    "dstSha256" CHAR(64),
    "pass1Stats" JSONB,
    "redactedArgv" JSONB,
    "leaseToken" UUID,
    "leaseUntil" TIMESTAMP(3),
    "cancelRequestedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 1,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "RemediationJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "QcProfile_organizationId_direction_idx" ON "QcProfile"("organizationId", "direction");

CREATE UNIQUE INDEX "QcProfile_organizationId_id_key" ON "QcProfile"("organizationId", "id");

CREATE UNIQUE INDEX "QcProfile_organizationId_slug_key" ON "QcProfile"("organizationId", "slug");

CREATE INDEX "FileQcJob_organizationId_status_createdAt_idx" ON "FileQcJob"("organizationId", "status", "createdAt" DESC);

CREATE INDEX "FileQcJob_organizationId_status_leaseUntil_idx" ON "FileQcJob"("organizationId", "status", "leaseUntil");

CREATE INDEX "FileQcJob_organizationId_encodingJobId_idx" ON "FileQcJob"("organizationId", "encodingJobId");

CREATE INDEX "FileQcJob_organizationId_presetId_idx" ON "FileQcJob"("organizationId", "presetId");

CREATE INDEX "FileQcJob_organizationId_qcProfileId_idx" ON "FileQcJob"("organizationId", "qcProfileId");

CREATE INDEX "FileQcJob_organizationId_referenceQcJobId_idx" ON "FileQcJob"("organizationId", "referenceQcJobId");

CREATE INDEX "FileQcJob_organizationId_credentialId_createdAt_idx" ON "FileQcJob"("organizationId", "credentialId", "createdAt" DESC);

CREATE UNIQUE INDEX "FileQcJob_organizationId_id_key" ON "FileQcJob"("organizationId", "id");

CREATE UNIQUE INDEX "FileQcJob_organizationId_triggerKey_key" ON "FileQcJob"("organizationId", "triggerKey");

CREATE INDEX "FileQcFinding_organizationId_qcJobId_severity_startSec_idx" ON "FileQcFinding"("organizationId", "qcJobId", "severity", "startSec");

CREATE INDEX "FileQcFinding_organizationId_ruleId_createdAt_idx" ON "FileQcFinding"("organizationId", "ruleId", "createdAt" DESC);

CREATE UNIQUE INDEX "FileQcFinding_organizationId_id_key" ON "FileQcFinding"("organizationId", "id");

CREATE UNIQUE INDEX "FileQcTimeSeries_organizationId_id_key" ON "FileQcTimeSeries"("organizationId", "id");

CREATE UNIQUE INDEX "FileQcTimeSeries_organizationId_qcJobId_streamTag_metric_key" ON "FileQcTimeSeries"("organizationId", "qcJobId", "streamTag", "metric");

CREATE INDEX "RemediationJob_organizationId_sourceQcJobId_idx" ON "RemediationJob"("organizationId", "sourceQcJobId");

CREATE INDEX "RemediationJob_organizationId_outputQcJobId_idx" ON "RemediationJob"("organizationId", "outputQcJobId");

CREATE INDEX "RemediationJob_organizationId_srcCredentialId_idx" ON "RemediationJob"("organizationId", "srcCredentialId");

CREATE INDEX "RemediationJob_organizationId_dstCredentialId_idx" ON "RemediationJob"("organizationId", "dstCredentialId");

CREATE INDEX "RemediationJob_organizationId_status_createdAt_idx" ON "RemediationJob"("organizationId", "status", "createdAt" DESC);

CREATE INDEX "RemediationJob_organizationId_status_leaseUntil_idx" ON "RemediationJob"("organizationId", "status", "leaseUntil");

CREATE UNIQUE INDEX "RemediationJob_organizationId_id_key" ON "RemediationJob"("organizationId", "id");

ALTER TABLE "QcProfile" ADD CONSTRAINT "QcProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_encodingJobId_fkey" FOREIGN KEY ("encodingJobId") REFERENCES "EncodingJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_presetId_fkey" FOREIGN KEY ("presetId") REFERENCES "Preset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_qcProfileId_fkey" FOREIGN KEY ("qcProfileId") REFERENCES "QcProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcFinding" ADD CONSTRAINT "FileQcFinding_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcFinding" ADD CONSTRAINT "FileQcFinding_qcJobId_fkey" FOREIGN KEY ("qcJobId") REFERENCES "FileQcJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FileQcTimeSeries" ADD CONSTRAINT "FileQcTimeSeries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FileQcTimeSeries" ADD CONSTRAINT "FileQcTimeSeries_qcJobId_fkey" FOREIGN KEY ("qcJobId") REFERENCES "FileQcJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_sourceQcJobId_fkey" FOREIGN KEY ("sourceQcJobId") REFERENCES "FileQcJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Validation evidence stays pinned immediately. The composite FK below also checks tenant ownership.
ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_outputQcJobId_fkey" FOREIGN KEY ("outputQcJobId") REFERENCES "FileQcJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_srcCredentialId_fkey" FOREIGN KEY ("srcCredentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_dstCredentialId_fkey" FOREIGN KEY ("dstCredentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Deferred tenant checks preserve the Prisma relations' referential actions.
ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_encodingJobId_tenant_fkey" FOREIGN KEY ("organizationId","encodingJobId") REFERENCES "EncodingJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_presetId_tenant_fkey" FOREIGN KEY ("organizationId","presetId") REFERENCES "Preset"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_qcProfileId_tenant_fkey" FOREIGN KEY ("organizationId","qcProfileId") REFERENCES "QcProfile"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_referenceQcJobId_tenant_fkey" FOREIGN KEY ("organizationId","referenceQcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcJob" ADD CONSTRAINT "FileQcJob_credentialId_tenant_fkey" FOREIGN KEY ("organizationId","credentialId") REFERENCES "Credential"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcFinding" ADD CONSTRAINT "FileQcFinding_qcJobId_tenant_fkey" FOREIGN KEY ("organizationId","qcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "FileQcTimeSeries" ADD CONSTRAINT "FileQcTimeSeries_qcJobId_tenant_fkey" FOREIGN KEY ("organizationId","qcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_sourceQcJobId_tenant_fkey" FOREIGN KEY ("organizationId","sourceQcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_outputQcJobId_tenant_fkey" FOREIGN KEY ("organizationId","outputQcJobId") REFERENCES "FileQcJob"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_srcCredentialId_tenant_fkey" FOREIGN KEY ("organizationId","srcCredentialId") REFERENCES "Credential"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "RemediationJob" ADD CONSTRAINT "RemediationJob_dstCredentialId_tenant_fkey" FOREIGN KEY ("organizationId","dstCredentialId") REFERENCES "Credential"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "QcProfile"
  ADD CONSTRAINT "QcProfile_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "QcProfile_rules_check" CHECK (
    jsonb_typeof("rules") = 'object' AND
    ("remediationPolicy" IS NULL OR jsonb_typeof("remediationPolicy") = 'object')
  );

ALTER TABLE "FileQcJob"
  ADD CONSTRAINT "FileQcJob_lease_check" CHECK (("leaseToken" IS NULL) = ("leaseUntil" IS NULL)),
  ADD CONSTRAINT "FileQcJob_progress_check" CHECK ("progressPct" >= 0 AND "progressPct" <= 100 AND "attempts" >= 0),
  ADD CONSTRAINT "FileQcJob_digest_check" CHECK (
    "requestHash" ~ '^[0-9a-f]{64}$' AND
    ("targetSha256" IS NULL OR "targetSha256" ~ '^[0-9a-f]{64}$') AND
    ("targetBytes" IS NULL OR "targetBytes" >= 0)
  ),
  ADD CONSTRAINT "FileQcJob_identity_check" CHECK (
    length(btrim("namespaceId")) > 0 AND length(btrim("bucket")) > 0 AND length(btrim("objectKey")) > 0 AND
    ("sourceIdentity" IS NULL OR jsonb_typeof("sourceIdentity") = 'object')
  ),
  ADD CONSTRAINT "FileQcJob_profile_snapshot_check" CHECK (
    jsonb_typeof("profileSnapshot") = 'object' AND
    ("presetId" IS NULL OR "presetRevision" IS NOT NULL) AND
    ("qcProfileId" IS NULL OR "qcProfileRevision" IS NOT NULL) AND
    ("presetRevision" IS NULL OR "presetRevision" >= 1) AND
    ("qcProfileRevision" IS NULL OR "qcProfileRevision" >= 1)
  ),
  ADD CONSTRAINT "FileQcJob_reference_check" CHECK (
    "referenceQcJobId" IS NULL OR ("direction" = 'OUTPUT' AND "referenceQcJobId" <> id)
  );

ALTER TABLE "FileQcFinding"
  ADD CONSTRAINT "FileQcFinding_position_check" CHECK (
    ("streamIndex" IS NULL OR "streamIndex" >= 0) AND
    ("startSec" IS NULL OR "startSec" >= 0 AND "startSec" < 'Infinity'::double precision) AND
    ("endSec" IS NULL OR "endSec" >= 0 AND "endSec" < 'Infinity'::double precision) AND
    ("durationSec" IS NULL OR "durationSec" >= 0 AND "durationSec" < 'Infinity'::double precision) AND
    ("startSec" IS NULL OR "endSec" IS NULL OR "startSec" <= "endSec") AND
    ("startFrame" IS NULL OR "startFrame" >= 0) AND
    ("endFrame" IS NULL OR "endFrame" >= 0) AND
    ("startFrame" IS NULL OR "endFrame" IS NULL OR "startFrame" <= "endFrame")
  ),
  ADD CONSTRAINT "FileQcFinding_waive_audit_check" CHECK (
    "reviewStatus" <> 'WAIVED' OR (
      NULLIF(btrim("reviewNote"), '') IS NOT NULL AND
      NULLIF(btrim("reviewedBy"), '') IS NOT NULL AND
      "reviewedAt" IS NOT NULL
    )
  );

ALTER TABLE "FileQcTimeSeries"
  ADD CONSTRAINT "FileQcTimeSeries_samples_check" CHECK (
    "intervalMs" > 0 AND (
      ("samplesJson" IS NOT NULL AND jsonb_typeof("samplesJson") IN ('array', 'object') AND "samplesGzip" IS NULL)
      OR ("samplesJson" IS NULL AND "samplesGzip" IS NOT NULL AND octet_length("samplesGzip") > 0)
    )
  );

ALTER TABLE "RemediationJob"
  ADD CONSTRAINT "RemediationJob_lease_check" CHECK (("leaseToken" IS NULL) = ("leaseUntil" IS NULL)),
  ADD CONSTRAINT "RemediationJob_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= "maxAttempts"),
  ADD CONSTRAINT "RemediationJob_digest_check" CHECK (
    "srcSha256" ~ '^[0-9a-f]{64}$' AND
    ("dstSha256" IS NULL OR "dstSha256" ~ '^[0-9a-f]{64}$')
  ),
  ADD CONSTRAINT "RemediationJob_destination_check" CHECK (
    length(btrim("srcNamespaceId")) > 0 AND length(btrim("dstNamespaceId")) > 0 AND
    length(btrim("srcBucket")) > 0 AND length(btrim("srcKey")) > 0 AND
    length(btrim("dstBucket")) > 0 AND length(btrim("dstKey")) > 0 AND
    ROW("srcNamespaceId", "srcBucket", "srcKey") <> ROW("dstNamespaceId", "dstBucket", "dstKey")
  ),
  ADD CONSTRAINT "RemediationJob_output_qc_check" CHECK (
    "outputQcJobId" IS NULL OR "outputQcJobId" <> "sourceQcJobId"
  ),
  ADD CONSTRAINT "RemediationJob_recipes_check" CHECK (jsonb_typeof("recipes") = 'array');

CREATE FUNCTION bitovp_keep_file_qc_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF ROW(NEW.id, NEW."direction", NEW."triggerKey", NEW."requestHash",
         NEW."credentialId", NEW."namespaceId", NEW.bucket, NEW."objectKey",
         NEW."profileSnapshot", NEW."presetRevision", NEW."qcProfileRevision")
     IS DISTINCT FROM
     ROW(OLD.id, OLD."direction", OLD."triggerKey", OLD."requestHash",
         OLD."credentialId", OLD."namespaceId", OLD.bucket, OLD."objectKey",
         OLD."profileSnapshot", OLD."presetRevision", OLD."qcProfileRevision")
     -- The FK's SET NULL runs after the parent is deleted. Keep live attribution.
     OR (NEW."encodingJobId" IS DISTINCT FROM OLD."encodingJobId" AND (
       NEW."encodingJobId" IS NOT NULL OR EXISTS (
         SELECT 1 FROM public."EncodingJob" AS encoding
         WHERE encoding."organizationId" = OLD."organizationId" AND encoding.id = OLD."encodingJobId"
       )
     ))
     OR (NEW."presetId" IS DISTINCT FROM OLD."presetId" AND (
       NEW."presetId" IS NOT NULL OR EXISTS (
         SELECT 1 FROM public."Preset" AS preset
         WHERE preset."organizationId" = OLD."organizationId" AND preset.id = OLD."presetId"
       )
     ))
     OR (NEW."qcProfileId" IS DISTINCT FROM OLD."qcProfileId" AND (
       NEW."qcProfileId" IS NOT NULL OR EXISTS (
         SELECT 1 FROM public."QcProfile" AS profile
         WHERE profile."organizationId" = OLD."organizationId" AND profile.id = OLD."qcProfileId"
       )
     ))
     OR (OLD."referenceQcJobId" IS NOT NULL AND NEW."referenceQcJobId" IS DISTINCT FROM OLD."referenceQcJobId")
     OR (OLD."sourceIdentity" IS NOT NULL AND NEW."sourceIdentity" IS DISTINCT FROM OLD."sourceIdentity")
     OR (OLD."targetSha256" IS NOT NULL AND NEW."targetSha256" IS DISTINCT FROM OLD."targetSha256")
     OR (OLD."targetBytes" IS NOT NULL AND NEW."targetBytes" IS DISTINCT FROM OLD."targetBytes")
     OR (OLD.provenance IS NOT NULL AND NEW.provenance IS DISTINCT FROM OLD.provenance)
  THEN
    RAISE EXCEPTION 'File QC request and recorded evidence are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'FileQcJob_evidence_immutable';
  END IF;

  IF NEW."targetSha256" IS DISTINCT FROM OLD."targetSha256" AND EXISTS (
    SELECT 1 FROM public."RemediationJob" AS remediation
    WHERE remediation."organizationId" = NEW."organizationId"
      AND remediation."outputQcJobId" = NEW.id
      AND remediation."dstSha256" <> NEW."targetSha256"
  ) THEN
    RAISE EXCEPTION 'Remediation validation SHA-256 does not match the stored output'
      USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_output_digest_check';
  END IF;

  IF ROW(NEW.status, NEW.verdict) IS DISTINCT FROM ROW(OLD.status, OLD.verdict)
     AND (NEW.status <> 'FINISHED' OR NEW.verdict IS DISTINCT FROM 'PASS')
     AND EXISTS (
       SELECT 1 FROM public."RemediationJob" AS remediation
       WHERE remediation."organizationId" = NEW."organizationId"
         AND remediation."outputQcJobId" = NEW.id
         AND remediation.status = 'FINISHED'
     )
  THEN
    RAISE EXCEPTION 'A finished remediation requires its recorded QC pass'
      USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_completed_qc_check';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "file_qc_evidence_immutable" BEFORE UPDATE ON "FileQcJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_file_qc_evidence();

CREATE FUNCTION bitovp_bind_file_qc_remediation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  check_output boolean := true;
  validation_status "FileQcStatus";
  validation_verdict "FileQcVerdict";
  validation_sha char(64);
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public."FileQcJob" AS source
    WHERE source."organizationId" = NEW."organizationId"
      AND source.id = NEW."sourceQcJobId"
      AND source.status = 'FINISHED'
      AND source."credentialId" = NEW."srcCredentialId"
      AND source."namespaceId" = NEW."srcNamespaceId"
      AND source.bucket = NEW."srcBucket"
      AND source."objectKey" = NEW."srcKey"
      AND source."targetSha256" = NEW."srcSha256"
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Remediation source does not match completed QC evidence'
        USING ERRCODE = '23503', CONSTRAINT = 'RemediationJob_source_binding';
    END IF;
  ELSE
    IF ROW(NEW.id, NEW."sourceQcJobId", NEW.recipes, NEW."maxAttempts",
           NEW."srcCredentialId", NEW."srcNamespaceId", NEW."srcBucket", NEW."srcKey", NEW."srcSha256",
           NEW."dstCredentialId", NEW."dstNamespaceId", NEW."dstBucket", NEW."dstKey")
       IS DISTINCT FROM
       ROW(OLD.id, OLD."sourceQcJobId", OLD.recipes, OLD."maxAttempts",
           OLD."srcCredentialId", OLD."srcNamespaceId", OLD."srcBucket", OLD."srcKey", OLD."srcSha256",
           OLD."dstCredentialId", OLD."dstNamespaceId", OLD."dstBucket", OLD."dstKey")
    THEN
      RAISE EXCEPTION 'Remediation request targets and retry limit are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_request_immutable';
    END IF;
    check_output := ROW(NEW."outputQcJobId", NEW."dstSha256", NEW.status)
      IS DISTINCT FROM ROW(OLD."outputQcJobId", OLD."dstSha256", OLD.status);
    IF OLD.status = 'FINISHED' AND check_output THEN
      RAISE EXCEPTION 'Finished remediation status and validation evidence are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_completion_immutable';
    END IF;
  END IF;

  IF check_output AND NEW."outputQcJobId" IS NOT NULL THEN
    -- Advance the row version so a snapshot predating this binding cannot
    -- publish a digest or verdict without seeing the new remediation fence.
    UPDATE public."FileQcJob" AS output
    SET status = output.status
    WHERE output."organizationId" = NEW."organizationId"
      AND output.id = NEW."outputQcJobId"
      AND output."credentialId" = NEW."dstCredentialId"
      AND output."namespaceId" = NEW."dstNamespaceId"
      AND output.bucket = NEW."dstBucket"
      AND output."objectKey" = NEW."dstKey"
    RETURNING output.status, output.verdict, output."targetSha256"
      INTO validation_status, validation_verdict, validation_sha;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Remediation validation does not match the configured destination'
        USING ERRCODE = '23503', CONSTRAINT = 'RemediationJob_output_binding';
    END IF;
    IF validation_sha <> NEW."dstSha256" THEN
      RAISE EXCEPTION 'Remediation validation SHA-256 does not match the stored output'
        USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_output_digest_check';
    END IF;
    -- The output row lock serializes digest commitments even before QC measures it.
    IF NEW."dstSha256" IS NOT NULL AND EXISTS (
      SELECT 1 FROM public."RemediationJob" AS other
      WHERE other."organizationId" = NEW."organizationId"
        AND other."outputQcJobId" = NEW."outputQcJobId"
        AND other.id <> NEW.id
        AND other."dstSha256" <> NEW."dstSha256"
    ) THEN
      RAISE EXCEPTION 'Remediation validation has a different output SHA-256 commitment'
        USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_output_digest_check';
    END IF;
  END IF;

  IF check_output AND NEW.status = 'FINISHED' AND (
    NEW."dstSha256" IS NULL OR validation_sha IS DISTINCT FROM NEW."dstSha256"
    OR validation_status IS DISTINCT FROM 'FINISHED' OR validation_verdict IS DISTINCT FROM 'PASS'
  ) THEN
    RAISE EXCEPTION 'Remediation completion requires a matching completed QC pass'
      USING ERRCODE = '23514', CONSTRAINT = 'RemediationJob_completed_qc_check';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "remediation_request_binding" BEFORE INSERT OR UPDATE ON "RemediationJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_bind_file_qc_remediation();

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "QcProfile" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "QcProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "QcProfile" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "QcProfile" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "FileQcJob" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "FileQcJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileQcJob" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "FileQcJob" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "FileQcFinding" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "FileQcFinding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileQcFinding" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "FileQcFinding" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "FileQcTimeSeries" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "FileQcTimeSeries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FileQcTimeSeries" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "FileQcTimeSeries" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "RemediationJob" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "RemediationJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RemediationJob" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "RemediationJob" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);

COMMIT;
