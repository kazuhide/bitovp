CREATE TYPE "FileQcPublicationPhase" AS ENUM ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING', 'PUBLISHED', 'BLOCKED', 'CANCELED');

ALTER TABLE "EncodingJob"
  ADD COLUMN "fileQcPublicationPhase" "FileQcPublicationPhase",
  ADD COLUMN "fileQcPublicationContext" JSONB,
  ADD COLUMN "fileQcPublicationReportId" UUID,
  ADD COLUMN "fileQcPromotionIntent" JSONB,
  ADD COLUMN "fileQcPublicationReceipt" JSONB,
  ADD CONSTRAINT "EncodingJob_fileQcPublicationReportId_fkey"
    FOREIGN KEY ("fileQcPublicationReportId") REFERENCES "FileQcJob"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "EncodingJob_fileQcPublicationReportId_tenant_fkey"
    FOREIGN KEY ("organizationId", "fileQcPublicationReportId") REFERENCES "FileQcJob"("organizationId", id)
    ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT "EncodingJob_file_qc_publication_shape" CHECK (
    (
      "fileQcPublicationPhase" IS NULL
      AND "fileQcPublicationContext" IS NULL
      AND "fileQcPublicationReportId" IS NULL
      AND "fileQcPromotionIntent" IS NULL
      AND "fileQcPublicationReceipt" IS NULL
    ) OR (
      "fileQcPublicationPhase" IS NOT NULL
      AND jsonb_typeof("fileQcPublicationContext") IS NOT DISTINCT FROM 'object'
      AND ("fileQcPublicationPhase" <> 'ADMITTED' OR "fileQcPublicationReportId" IS NULL)
      AND CASE WHEN "fileQcPublicationPhase" IN ('PROMOTING', 'PUBLISHED')
        THEN jsonb_typeof("fileQcPromotionIntent") IS NOT DISTINCT FROM 'object'
        WHEN "fileQcPublicationPhase" = 'BLOCKED' AND "fileQcPromotionIntent" IS NOT NULL
        THEN jsonb_typeof("fileQcPromotionIntent") IS NOT DISTINCT FROM 'object'
          AND status = 'QC_FAILED' AND "attemptClaimedAt" IS NULL
        ELSE "fileQcPromotionIntent" IS NULL END
      AND CASE WHEN "fileQcPublicationPhase" = 'PUBLISHED'
        THEN jsonb_typeof("fileQcPublicationReceipt") IS NOT DISTINCT FROM 'object'
          AND status = 'FINISHED' AND "finishedAt" IS NOT NULL AND "attemptClaimedAt" IS NULL
        ELSE "fileQcPublicationReceipt" IS NULL AND status <> 'FINISHED' END
      AND ("fileQcPublicationPhase" <> 'PROMOTING' OR (
        "fileQcPublicationReportId" IS NOT NULL
        AND NOT "cancelRequested" AND status = 'RUNNING' AND "qcOverriddenAt" IS NULL
      ))
    )
  );

CREATE INDEX "EncodingJob_file_qc_publication_report_idx" ON "EncodingJob"("organizationId", "fileQcPublicationReportId");

CREATE FUNCTION bitovp_lock_file_qc_publication_active_org() RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public AS $$
  SELECT COALESCE((
    SELECT true FROM public."Organization" AS org
    WHERE org.id = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid
      AND org.active
    FOR SHARE
  ), false)
$$;

CREATE FUNCTION bitovp_keep_file_qc_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  first_write_refused boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."fileQcPublicationPhase" = 'PROMOTING' THEN
      RAISE EXCEPTION 'File QC publication is awaiting delivery confirmation'
        USING ERRCODE = '23514', CONSTRAINT = 'EncodingJob_file_qc_publication_transition';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' OR OLD."fileQcPublicationPhase" IS NULL THEN
    IF NEW."fileQcPublicationPhase" IS NULL OR NEW."fileQcPublicationPhase" = 'ADMITTED' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'File QC publication must start at admission'
      USING ERRCODE = '23514', CONSTRAINT = 'EncodingJob_file_qc_publication_transition';
  END IF;

  IF OLD."fileQcPublicationPhase" = 'PROMOTING' AND NEW."fileQcPublicationPhase" = 'BLOCKED' THEN
    -- A first conditional refusal can release reservations only with the audit
    -- evidence inserted by this transaction for the original promotion intent.
    first_write_refused :=
      OLD."fileQcPublicationReceipt" IS NULL AND NEW."fileQcPublicationReceipt" IS NULL
      AND OLD."attemptClaimedAt" IS NOT NULL AND NEW."attemptClaimedAt" IS NULL
      AND NEW.status = 'QC_FAILED'
      AND NEW."fileQcPublicationReportId" = OLD."fileQcPublicationReportId"
      AND EXISTS (
        SELECT 1 FROM public."AuditLog" AS audit
        WHERE audit."organizationId" = OLD."organizationId" AND audit.xmin = pg_current_xact_id()::xid
          AND audit.actor = 'worker:file-qc-publication' AND audit.method = 'BLOCK'
          AND audit.path = 'worker:file-qc-publication'
          AND audit.request->>'encodingJobId' = OLD.id::text
          AND audit.response->>'phase' = 'BLOCKED'
          AND audit.response->>'reason' = 'FIRST_CONDITIONAL_CREATE_CONFLICT'
          AND audit.response->>'reportId' = OLD."fileQcPublicationReportId"::text
          AND audit.response->>'firstCreateTokenSha256' = OLD."fileQcPromotionIntent"->>'firstCreateTokenSha256'
          AND audit.response->>'firstCreateTokenSha256' ~ '^[0-9a-f]{64}$'
          AND jsonb_typeof(audit.response->'observedVersionId') = 'string'
          AND octet_length(audit.response->>'observedVersionId') BETWEEN 1 AND 1024
          AND btrim(audit.response->>'observedVersionId') NOT IN ('', 'null')
      );
  END IF;

  IF NEW."fileQcPublicationPhase" IS NULL
     OR (NEW."fileQcPublicationPhase" IS DISTINCT FROM OLD."fileQcPublicationPhase" AND NOT (
       (OLD."fileQcPublicationPhase" = 'ADMITTED' AND NEW."fileQcPublicationPhase" IN ('AWAITING_FILE_QC', 'BLOCKED', 'CANCELED'))
       OR (OLD."fileQcPublicationPhase" = 'AWAITING_FILE_QC' AND NEW."fileQcPublicationPhase" IN ('PROMOTING', 'BLOCKED', 'CANCELED'))
       OR (OLD."fileQcPublicationPhase" = 'PROMOTING' AND (
         NEW."fileQcPublicationPhase" = 'PUBLISHED' OR first_write_refused IS TRUE
       ))
     ))
     OR NEW."fileQcPublicationContext" IS DISTINCT FROM OLD."fileQcPublicationContext"
     OR NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW."presetRevision" IS DISTINCT FROM OLD."presetRevision"
     OR (OLD."fileQcPromotionIntent" IS NULL AND NEW."fileQcPromotionIntent" IS NOT NULL
       AND NOT (OLD."fileQcPublicationPhase" = 'AWAITING_FILE_QC' AND NEW."fileQcPublicationPhase" = 'PROMOTING'))
     OR (OLD."fileQcPromotionIntent" IS NOT NULL AND NEW."fileQcPromotionIntent" IS DISTINCT FROM OLD."fileQcPromotionIntent")
     OR (OLD."fileQcPublicationReceipt" IS NOT NULL AND NEW."fileQcPublicationReceipt" IS DISTINCT FROM OLD."fileQcPublicationReceipt")
  THEN
    RAISE EXCEPTION 'File QC publication state and recorded evidence cannot be replaced'
      USING ERRCODE = '23514', CONSTRAINT = 'EncodingJob_file_qc_publication_transition';
  END IF;

  IF NEW."fileQcPublicationReportId" IS DISTINCT FROM OLD."fileQcPublicationReportId" AND NOT (
    (
      OLD."fileQcPublicationPhase" = 'ADMITTED' AND NEW."fileQcPublicationPhase" = 'AWAITING_FILE_QC'
      AND EXISTS (
        SELECT 1 FROM public."FileQcJob" AS report
        WHERE report."organizationId" = NEW."organizationId" AND report.id = NEW."fileQcPublicationReportId"
          AND report."encodingJobId" = NEW.id AND report.direction = 'OUTPUT'
          AND report."referenceQcJobId"::text = NEW."fileQcPublicationContext"->>'referenceReportId'
      )
    ) OR (
      NEW."fileQcPublicationReportId" IS NULL AND OLD."fileQcPublicationPhase" <> 'PROMOTING'
      AND NOT EXISTS (
        SELECT 1 FROM public."FileQcJob" AS report
        WHERE report."organizationId" = OLD."organizationId" AND report.id = OLD."fileQcPublicationReportId"
      )
    )
  ) THEN
    RAISE EXCEPTION 'The retained File QC publication report cannot be replaced'
      USING ERRCODE = '23514', CONSTRAINT = 'EncodingJob_file_qc_publication_transition';
  END IF;

  IF OLD."fileQcPublicationPhase" = 'ADMITTED' AND NEW."fileQcPublicationPhase" = 'AWAITING_FILE_QC'
     AND NEW."fileQcPublicationReportId" IS NULL
  THEN
    RAISE EXCEPTION 'File QC publication requires its retained output report'
      USING ERRCODE = '23514', CONSTRAINT = 'EncodingJob_file_qc_publication_transition';
  END IF;
  -- Serialize the first write authorization with deactivation. An existing
  -- promotion retains its authority to confirm the storage outcome.
  IF OLD."fileQcPublicationPhase" = 'AWAITING_FILE_QC'
     AND NEW."fileQcPublicationPhase" = 'PROMOTING'
     AND NOT bitovp_lock_file_qc_publication_active_org()
  THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "file_qc_publication_state" BEFORE INSERT OR UPDATE OR DELETE ON "EncodingJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_file_qc_publication();
