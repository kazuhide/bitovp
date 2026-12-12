ALTER TABLE "FileQcJob" ADD COLUMN "referenceSnapshot" JSONB,
  ADD CONSTRAINT "FileQcJob_reference_snapshot_check" CHECK (
    "referenceSnapshot" IS NULL OR (
      "direction" = 'OUTPUT' AND "mode" = 'FULL' AND "referenceQcJobId" IS NOT NULL
      AND jsonb_typeof("referenceSnapshot") = 'object'
      AND "referenceSnapshot"->>'reportId' IS NOT DISTINCT FROM "referenceQcJobId"::text
      AND "profileSnapshot"->'rules'->>'standardProfile' IS NOT DISTINCT FROM 'STRICT_DUAL_FULL'
    )
  );

CREATE FUNCTION bitovp_keep_file_qc_reference_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW."referenceSnapshot" IS DISTINCT FROM OLD."referenceSnapshot" THEN
    RAISE EXCEPTION 'File QC reference snapshot is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'FileQcJob_reference_snapshot_immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER keep_file_qc_reference_snapshot
  BEFORE UPDATE OF "referenceSnapshot" ON "FileQcJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_file_qc_reference_snapshot();

ALTER TABLE "FileQcFinding"
  ADD COLUMN "confirmedIntentional" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "FileQcFinding_confirmed_intentional_check" CHECK (
    NOT "confirmedIntentional" OR (
      "reviewStatus" = 'CONFIRMED'
      AND "severity" IN ('WARN', 'ERROR')
      AND "reviewedAt" IS NOT NULL AND "reviewedBy" IS NOT NULL
      AND "reviewNote" IS NOT NULL AND length(btrim("reviewNote")) > 0
      AND "streamIndex" >= 0 AND "streamIndex" IS NOT NULL
      AND "startSec" IS NOT NULL AND "endSec" IS NOT NULL
      AND "startSec" >= 0 AND "startSec" < "endSec"
      AND ((("ruleId" = 'VIDEO_BLACK') AND "category" = 'VIDEO_DEFECT')
        OR (("ruleId" = 'AUDIO_SILENCE') AND "category" = 'AUDIO_DEFECT'))
    )
  );
