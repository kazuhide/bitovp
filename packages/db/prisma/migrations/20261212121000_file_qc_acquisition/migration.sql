BEGIN;

CREATE TYPE "FileQcMode" AS ENUM ('FULL', 'FAST_STRUCTURAL');

ALTER TABLE "FileQcJob"
  ADD COLUMN "mode" "FileQcMode" NOT NULL DEFAULT 'FULL',
  ADD COLUMN "acquisition" jsonb,
  ADD CONSTRAINT "FileQcJob_acquisition_check" CHECK (
    ("mode" = 'FULL' AND "acquisition" IS NULL)
    OR (
      "mode" = 'FAST_STRUCTURAL'
      AND "encodingJobId" IS NULL AND "referenceQcJobId" IS NULL
      AND "presetId" IS NULL AND "presetRevision" IS NULL
      AND "qcProfileId" IS NULL AND "qcProfileRevision" IS NULL
      AND "sourceIdentity" IS NOT NULL
      AND verdict IS NULL AND "targetSha256" IS NULL AND "targetBytes" IS NULL
      AND "signalSummary" IS NULL AND "recommendedActions" IS NULL AND "findingCounts" IS NULL
      AND (
        (status <> 'FINISHED' AND "acquisition" IS NULL AND provenance IS NULL AND "structuralProbe" IS NULL)
        OR (
          status = 'FINISHED' AND "finishedAt" IS NOT NULL AND "leaseToken" IS NULL
          AND "acquisition" IS NOT NULL AND jsonb_typeof("acquisition") = 'object'
          AND "structuralProbe" IS NOT NULL AND jsonb_typeof("structuralProbe") = 'object'
          AND provenance IS NOT NULL AND jsonb_typeof(provenance) = 'object'
          AND (provenance->>'mode') IS NOT DISTINCT FROM 'FAST_STRUCTURAL'
          AND NOT (provenance ? 'target')
        )
      )
    )
  );

CREATE FUNCTION bitovp_keep_file_qc_acquisition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.mode IS DISTINCT FROM OLD.mode OR (
    OLD.mode = 'FAST_STRUCTURAL' AND OLD.status = 'FINISHED' AND
    ROW(NEW.status, NEW."finishedAt", NEW."acquisition", NEW."structuralProbe") IS DISTINCT FROM
    ROW(OLD.status, OLD."finishedAt", OLD."acquisition", OLD."structuralProbe")
  ) THEN
    RAISE EXCEPTION 'File QC acquisition mode and completed structural evidence are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'FileQcJob_acquisition_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "file_qc_acquisition_immutable" BEFORE UPDATE ON "FileQcJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_keep_file_qc_acquisition();

CREATE FUNCTION bitovp_require_full_qc_reference() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW."referenceQcJobId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM public."FileQcJob" AS reference
    WHERE reference."organizationId" = NEW."organizationId"
      AND reference.id = NEW."referenceQcJobId"
      AND reference.mode = 'FAST_STRUCTURAL'
  ) THEN
    RAISE EXCEPTION 'A structural inspection cannot serve as a File QC reference'
      USING ERRCODE = '23514', CONSTRAINT = 'FileQcJob_full_reference';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "FileQcJob_full_reference"
  AFTER INSERT OR UPDATE OF "referenceQcJobId" ON "FileQcJob"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION bitovp_require_full_qc_reference();

COMMIT;
