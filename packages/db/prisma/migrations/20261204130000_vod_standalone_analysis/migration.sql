BEGIN;

ALTER TABLE "VodClipOperation"
  ADD COLUMN "encodingJobId" UUID,
  ADD COLUMN "analysisMetadata" JSONB,
  ALTER COLUMN "contentId" DROP NOT NULL,
  ALTER COLUMN "contentRevisionId" DROP NOT NULL,
  DROP CONSTRAINT "VodClipOperation_state_check",
  ADD CONSTRAINT "VodClipOperation_state_check" CHECK (
    "state" IN ('WAITING_FOR_ENCODING', 'WAITING_FOR_ANALYSIS', 'QUEUED', 'CREATING',
      'START_PENDING', 'STARTING', 'RUNNING', 'READY', 'FINISHED', 'FAILED', 'UNCERTAIN')
  ),
  ADD CONSTRAINT "VodClipOperation_attachment_check" CHECK (
    ("contentId" IS NOT NULL AND "contentRevisionId" IS NOT NULL) OR
    ("contentId" IS NULL AND "contentRevisionId" IS NULL AND "encodingJobId" IS NOT NULL)
  ),
  ADD CONSTRAINT "VodClipOperation_metadata_check" CHECK (
    "analysisMetadata" IS NULL OR ("kind" = 'ANALYSIS' AND jsonb_typeof("analysisMetadata") = 'object')
  ),
  ADD CONSTRAINT "VodClipOperation_encoding_job_request_key"
    UNIQUE ("organizationId", "encodingJobId", "kind", "requestKey");

CREATE INDEX "VodClipOperation_encoding_job"
  ON "VodClipOperation" ("organizationId", "encodingJobId", "createdAt");

CREATE FUNCTION bitovp_keep_vod_clip_attachment() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."encodingJobId" IS DISTINCT FROM OLD."encodingJobId" OR
    (OLD."contentId" IS NOT NULL AND (
      NEW."contentId" IS DISTINCT FROM OLD."contentId" OR
      NEW."contentRevisionId" IS DISTINCT FROM OLD."contentRevisionId"
    )) THEN
    RAISE EXCEPTION 'VOD clip origin and established attachment are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "vod_clip_attachment_immutable"
  BEFORE UPDATE OF "encodingJobId", "contentId", "contentRevisionId" ON "VodClipOperation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_vod_clip_attachment();

-- Wait for the encoder's native resources, then seal their provider IDs
-- without permitting a different source, destination, or account binding.
CREATE OR REPLACE FUNCTION bitovp_vod_clip_output_credential_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."outputCredentialId" IS DISTINCT FROM OLD."outputCredentialId" OR (
      NEW."binding" IS DISTINCT FROM OLD."binding" AND (
        OLD."encodingJobId" IS NOT NULL
        AND OLD."binding" ->> 'kind' = 'ENCODING'
        AND OLD."binding" ->> 'encodingJobId' = OLD."encodingJobId"::text
        AND (
          (OLD."kind" = 'ANALYSIS' AND OLD."state" = 'WAITING_FOR_ENCODING') OR
          (OLD."kind" = 'CLIP' AND OLD."state" = 'WAITING_FOR_ANALYSIS')
        )
        AND NEW."state" = 'QUEUED'
        AND OLD."binding" #> '{source,id}' IS NULL
        AND OLD."binding" #> '{destination,id}' IS NULL
        AND jsonb_typeof(NEW."binding" #> '{source,id}') = 'string'
        AND jsonb_typeof(NEW."binding" #> '{destination,id}') = 'string'
        AND (NEW."binding" #>> '{source,id}')::uuid IS NOT NULL
        AND (NEW."binding" #>> '{destination,id}')::uuid IS NOT NULL
        AND (
          NEW."binding" #> '{source,captureReceiptId}' IS NULL OR (
            jsonb_typeof(NEW."binding" #> '{source,captureReceiptId}') = 'string'
            AND (NEW."binding" #>> '{source,captureReceiptId}')::uuid IS NOT NULL
          )
        )
        AND NEW."binding" #- '{source,id}' #- '{source,captureReceiptId}' #- '{destination,id}' = OLD."binding"
      ) IS NOT TRUE
    ) THEN
      RAISE EXCEPTION 'VOD clipping bindings are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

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

COMMIT;
