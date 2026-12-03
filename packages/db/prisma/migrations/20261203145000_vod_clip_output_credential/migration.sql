BEGIN;

ALTER TABLE "VodClipOperation" ADD COLUMN "outputCredentialId" UUID;

-- The sealed locator is the authority. Require its existing tenant credential
-- and provider kind before backfilling the relational reference.
UPDATE "VodClipOperation" operation
SET "outputCredentialId" = credential."id"
FROM "Credential" credential
WHERE credential."organizationId" = operation."organizationId"
  AND credential."id"::text = lower(operation."binding" #>> '{destination,credentialId}')
  AND credential."provider"::text = CASE operation."binding" #>> '{destination,kind}'
    WHEN 'S3' THEN 'AWS_S3'
    WHEN 'GCS_SERVICE_ACCOUNT' THEN 'GCS_SERVICE_ACCOUNT'
  END;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "VodClipOperation" WHERE "outputCredentialId" IS NULL) THEN
    RAISE EXCEPTION 'VOD_CLIP_OUTPUT_CREDENTIAL_UNVERIFIED';
  END IF;
END $$;

ALTER TABLE "VodClipOperation" ALTER COLUMN "outputCredentialId" SET NOT NULL;
CREATE INDEX "VodClipOperation_outputCredentialId_idx" ON "VodClipOperation"("outputCredentialId");
ALTER TABLE "VodClipOperation" ADD CONSTRAINT "VodClipOperation_outputCredentialId_fkey"
  FOREIGN KEY ("outputCredentialId") REFERENCES "Credential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VodClipOperation" ADD CONSTRAINT "VodClipOperation_outputCredentialId_tenant_fkey"
  FOREIGN KEY ("organizationId","outputCredentialId") REFERENCES "Credential"("organizationId","id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "VodClipOperation" ADD CONSTRAINT "VodClipOperation_output_locator_check"
  CHECK ((lower("binding" #>> '{destination,credentialId}') = "outputCredentialId"::text) IS TRUE);

CREATE FUNCTION bitovp_vod_clip_output_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."binding" IS DISTINCT FROM OLD."binding"
       OR NEW."outputCredentialId" IS DISTINCT FROM OLD."outputCredentialId" THEN
      RAISE EXCEPTION 'VOD clipping bindings are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Serialize acceptance against an update of the credential's provider.
  PERFORM 1 FROM "Credential" credential
  WHERE credential."organizationId" = NEW."organizationId"
    AND credential."id" = NEW."outputCredentialId"
    AND credential."provider"::text = CASE NEW."binding" #>> '{destination,kind}'
      WHEN 'S3' THEN 'AWS_S3'
      WHEN 'GCS_SERVICE_ACCOUNT' THEN 'GCS_SERVICE_ACCOUNT'
    END
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VOD clipping output credential is unavailable'
      USING ERRCODE = '23503', CONSTRAINT = 'VodClipOperation_outputCredentialId_tenant_fkey';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER vod_clip_output_credential_guard
  BEFORE INSERT OR UPDATE OF "binding", "outputCredentialId" ON "VodClipOperation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_vod_clip_output_credential_guard();

CREATE FUNCTION bitovp_keep_vod_clip_credential_provider() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."provider" IS DISTINCT FROM OLD."provider" AND EXISTS (
    SELECT 1 FROM "VodClipOperation" operation
    WHERE operation."organizationId" = OLD."organizationId"
      AND operation."outputCredentialId" = OLD."id"
  ) THEN
    RAISE EXCEPTION 'VOD clipping output credential provider is retained'
      USING ERRCODE = '23503', CONSTRAINT = 'VodClipOperation_outputCredential_in_use';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_vod_clip_credential_provider
  BEFORE UPDATE OF "provider" ON "Credential"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_vod_clip_credential_provider();

COMMIT;
