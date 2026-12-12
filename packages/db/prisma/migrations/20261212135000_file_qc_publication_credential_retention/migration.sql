BEGIN;

ALTER TABLE "EncodingJob"
  ADD COLUMN "activeFileQcStagingCredentialId" uuid,
  ADD COLUMN "activeFileQcDestinationCredentialId" uuid;

-- Active publications retain both credentials through the promotion receipt.
-- The immutable publication context retains the audit IDs after release.
CREATE FUNCTION bitovp_file_qc_publication_active_credentials() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW."fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING') THEN
    NEW."activeFileQcStagingCredentialId" :=
      (NEW."fileQcPublicationContext" #>> '{staging,credentialId}')::uuid;
    NEW."activeFileQcDestinationCredentialId" :=
      (NEW."fileQcPublicationContext" #>> '{destination,credentialId}')::uuid;
  ELSE
    NEW."activeFileQcStagingCredentialId" := NULL;
    NEW."activeFileQcDestinationCredentialId" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_qc_publication_active_credentials
  BEFORE INSERT OR UPDATE OF "fileQcPublicationPhase", "fileQcPublicationContext",
    "activeFileQcStagingCredentialId", "activeFileQcDestinationCredentialId"
  ON "EncodingJob" FOR EACH ROW
  EXECUTE FUNCTION bitovp_file_qc_publication_active_credentials();

UPDATE "EncodingJob"
SET "fileQcPublicationPhase" = "fileQcPublicationPhase"
WHERE "fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING');

ALTER TABLE "EncodingJob"
  ADD CONSTRAINT "EncodingJob_file_qc_publication_active_credentials_shape" CHECK (
    CASE WHEN "fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING')
      THEN "activeFileQcStagingCredentialId" IS NOT NULL
        AND "activeFileQcDestinationCredentialId" IS NOT NULL
      ELSE "activeFileQcStagingCredentialId" IS NULL
        AND "activeFileQcDestinationCredentialId" IS NULL
    END
  ),
  ADD CONSTRAINT "EncodingJob_activeFileQcStagingCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeFileQcStagingCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "EncodingJob_activeFileQcDestinationCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeFileQcDestinationCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE INDEX "EncodingJob_activeFileQcStagingCredentialId_idx"
  ON "EncodingJob" ("organizationId", "activeFileQcStagingCredentialId");
CREATE INDEX "EncodingJob_activeFileQcDestinationCredentialId_idx"
  ON "EncodingJob" ("organizationId", "activeFileQcDestinationCredentialId");

COMMIT;
