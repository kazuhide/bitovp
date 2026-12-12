BEGIN;

-- Keep immutable credential IDs on reports, while only work that can still
-- access storage holds a foreign key. PostgreSQL serializes admission and
-- credential deletion through these references in either lock order.
ALTER TABLE "FileQcJob" ADD COLUMN "activeCredentialId" uuid;
ALTER TABLE "RemediationJob"
  ADD COLUMN "activeSrcCredentialId" uuid,
  ADD COLUMN "activeDstCredentialId" uuid;

UPDATE "FileQcJob" SET "activeCredentialId" = "credentialId"
WHERE status NOT IN ('FINISHED', 'ERROR', 'CANCELED');
UPDATE "RemediationJob" SET
  "activeSrcCredentialId" = "srcCredentialId",
  "activeDstCredentialId" = "dstCredentialId"
WHERE status NOT IN ('FINISHED', 'ERROR', 'CANCELED');

ALTER TABLE "FileQcJob"
  DROP CONSTRAINT "FileQcJob_credentialId_fkey",
  DROP CONSTRAINT "FileQcJob_credentialId_tenant_fkey",
  ADD CONSTRAINT "FileQcJob_activeCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "RemediationJob"
  DROP CONSTRAINT "RemediationJob_srcCredentialId_fkey",
  DROP CONSTRAINT "RemediationJob_srcCredentialId_tenant_fkey",
  DROP CONSTRAINT "RemediationJob_dstCredentialId_fkey",
  DROP CONSTRAINT "RemediationJob_dstCredentialId_tenant_fkey",
  ADD CONSTRAINT "RemediationJob_activeSrcCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeSrcCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "RemediationJob_activeDstCredentialId_tenant_fkey"
    FOREIGN KEY ("organizationId", "activeDstCredentialId")
    REFERENCES "Credential"("organizationId", id) ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE INDEX "FileQcJob_organizationId_activeCredentialId_idx"
  ON "FileQcJob" ("organizationId", "activeCredentialId");
CREATE INDEX "RemediationJob_organizationId_activeSrcCredentialId_idx"
  ON "RemediationJob" ("organizationId", "activeSrcCredentialId");
CREATE INDEX "RemediationJob_organizationId_activeDstCredentialId_idx"
  ON "RemediationJob" ("organizationId", "activeDstCredentialId");

-- A direct historical insert must still start from an existing same-tenant
-- credential. A retained terminal row needs no credential for later reads.
CREATE FUNCTION bitovp_check_qc_credential(organization_id uuid, credential_id uuid, constraint_name text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM 1 FROM public."Credential"
  WHERE "organizationId" = organization_id AND id = credential_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The QC credential is unavailable'
      USING ERRCODE = '23503', CONSTRAINT = constraint_name;
  END IF;
END;
$$;

CREATE FUNCTION bitovp_file_qc_active_credential() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status IN ('FINISHED', 'ERROR', 'CANCELED') THEN
    NEW."activeCredentialId" := NULL;
    IF TG_OP = 'INSERT' THEN
      PERFORM public.bitovp_check_qc_credential(
        NEW."organizationId", NEW."credentialId", 'FileQcJob_activeCredentialId_tenant_fkey'
      );
    END IF;
  ELSE
    NEW."activeCredentialId" := NEW."credentialId";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER file_qc_active_credential
  BEFORE INSERT OR UPDATE OF status, "credentialId", "activeCredentialId" ON "FileQcJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_file_qc_active_credential();

CREATE FUNCTION bitovp_remediation_active_credentials() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status IN ('FINISHED', 'ERROR', 'CANCELED') THEN
    NEW."activeSrcCredentialId" := NULL;
    NEW."activeDstCredentialId" := NULL;
    IF TG_OP = 'INSERT' THEN
      PERFORM public.bitovp_check_qc_credential(
        NEW."organizationId", NEW."srcCredentialId", 'RemediationJob_activeSrcCredentialId_tenant_fkey'
      );
      PERFORM public.bitovp_check_qc_credential(
        NEW."organizationId", NEW."dstCredentialId", 'RemediationJob_activeDstCredentialId_tenant_fkey'
      );
    END IF;
  ELSE
    NEW."activeSrcCredentialId" := NEW."srcCredentialId";
    NEW."activeDstCredentialId" := NEW."dstCredentialId";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER remediation_active_credentials
  BEFORE INSERT OR UPDATE OF status, "srcCredentialId", "dstCredentialId", "activeSrcCredentialId", "activeDstCredentialId"
  ON "RemediationJob" FOR EACH ROW EXECUTE FUNCTION bitovp_remediation_active_credentials();

COMMIT;
