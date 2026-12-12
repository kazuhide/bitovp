BEGIN;

ALTER TABLE "EncodingJob"
  ADD COLUMN "activeFileQcStagingCredentialId" uuid,
  ADD COLUMN "activeFileQcDestinationCredentialId" uuid,
  ADD COLUMN "activeFileQcIntakeReportId" uuid;

-- Active publications retain both credentials and the intake report used to
-- authorize staging. The publication context keeps their audit IDs afterward.
CREATE FUNCTION bitovp_file_qc_publication_active_references() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW."fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING') THEN
    NEW."activeFileQcStagingCredentialId" :=
      (NEW."fileQcPublicationContext" #>> '{staging,credentialId}')::uuid;
    NEW."activeFileQcDestinationCredentialId" :=
      (NEW."fileQcPublicationContext" #>> '{destination,credentialId}')::uuid;
    NEW."activeFileQcIntakeReportId" :=
      (NEW."fileQcPublicationContext" #>> '{referenceReportId}')::uuid;
  ELSE
    NEW."activeFileQcStagingCredentialId" := NULL;
    NEW."activeFileQcDestinationCredentialId" := NULL;
    NEW."activeFileQcIntakeReportId" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_qc_publication_active_references
  BEFORE INSERT OR UPDATE OF "fileQcPublicationPhase", "fileQcPublicationContext",
    "activeFileQcStagingCredentialId", "activeFileQcDestinationCredentialId",
    "activeFileQcIntakeReportId"
  ON "EncodingJob" FOR EACH ROW
  EXECUTE FUNCTION bitovp_file_qc_publication_active_references();

UPDATE "EncodingJob"
SET "fileQcPublicationPhase" = "fileQcPublicationPhase"
WHERE "fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING');

ALTER TABLE "EncodingJob"
  ADD CONSTRAINT "EncodingJob_file_qc_publication_active_references_shape" CHECK (
    CASE WHEN "fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING')
      THEN "activeFileQcStagingCredentialId" IS NOT NULL
        AND "activeFileQcDestinationCredentialId" IS NOT NULL
        AND "activeFileQcIntakeReportId" IS NOT NULL
      ELSE "activeFileQcStagingCredentialId" IS NULL
        AND "activeFileQcDestinationCredentialId" IS NULL
        AND "activeFileQcIntakeReportId" IS NULL
    END
  ),
  ADD CONSTRAINT "EncodingJob_activeFileQcStagingCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeFileQcStagingCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "EncodingJob_activeFileQcDestinationCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeFileQcDestinationCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "EncodingJob_activeFileQcIntakeReportId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeFileQcIntakeReportId")
    REFERENCES "FileQcJob"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE INDEX "EncodingJob_activeFileQcStagingCredentialId_idx"
  ON "EncodingJob" ("organizationId", "activeFileQcStagingCredentialId");
CREATE INDEX "EncodingJob_activeFileQcDestinationCredentialId_idx"
  ON "EncodingJob" ("organizationId", "activeFileQcDestinationCredentialId");
CREATE INDEX "EncodingJob_activeFileQcIntakeReportId_idx"
  ON "EncodingJob" ("organizationId", "activeFileQcIntakeReportId");

COMMIT;
