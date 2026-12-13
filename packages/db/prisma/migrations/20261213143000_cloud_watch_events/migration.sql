ALTER TYPE "WatchTriggerMode" ADD VALUE 'GCS_PUBSUB';
ALTER TYPE "WatchTriggerMode" ADD VALUE 'AZURE_EVENT_GRID';

-- Bind this job to the rendered directory, including its actual date and UUID.
-- The templates of pre-upgrade encodings may have changed. Leave those unknown.
ALTER TABLE "WatchedObject" ADD COLUMN "watchOutputPrefix" TEXT;

-- Keep creator attribution intact even on older jobs with no Watch marker.
-- There is no evidence from which to reconstruct previously deleted links.
ALTER TABLE "EncodingJob" ADD COLUMN "watchSourceDetached" BOOLEAN NOT NULL DEFAULT false;

-- Keep old pollers disarmed on every event rule, including during rollout.
ALTER TABLE "WatchRule" ADD COLUMN "azureAccountName" TEXT,
  DROP CONSTRAINT "WatchRule_trigger_arming_check",
  ADD CONSTRAINT "WatchRule_trigger_arming_check" CHECK (
    ("triggerMode" = 'POLL' AND NOT "eventEnabled")
    OR ("triggerMode" <> 'POLL' AND NOT enabled)
  );

DROP TRIGGER bitovp_watch_rule_enabled ON "WatchRule";
CREATE TRIGGER bitovp_watch_rule_enabled AFTER UPDATE ON "WatchRule"
  FOR EACH ROW WHEN (
    NEW."triggerMode" <> 'POLL' AND NEW."eventEnabled"
    AND (NOT OLD."eventEnabled" OR NEW."maxConcurrentJobs" > OLD."maxConcurrentJobs")
  ) EXECUTE FUNCTION bitovp_watch_rule_updated();

-- A polling admission now commits its link before contacting Redis too.
-- Preserve the existing HTTP 409 contract for a queued handoff. Deferring
-- the check still permits a reset that also removes the job at commit.
CREATE CONSTRAINT TRIGGER "WatchedObject_pendingPollHandoff_fkey"
  AFTER DELETE ON "WatchedObject" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD."s3Event" IS NULL AND OLD."encodingJobId" IS NOT NULL)
  EXECUTE FUNCTION bitovp_watch_require_queued_receipt();

-- Updating the link can remove exactly the same evidence as a DELETE.
-- The initial admission from NULL to an encoding is not a detachment.
CREATE CONSTRAINT TRIGGER "WatchedObject_detachHandoff_fkey"
  AFTER UPDATE ON "WatchedObject" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (
    OLD."encodingJobId" IS NOT NULL
    AND NEW."encodingJobId" IS DISTINCT FROM OLD."encodingJobId"
  ) EXECUTE FUNCTION bitovp_watch_require_queued_receipt();

-- A gated encoding can still publish its deferred manifests. Keep its slot
-- until QC and delivery finish. A manual retry can re-activate a linked
-- error receipt without changing the original submission history.
CREATE OR REPLACE FUNCTION bitovp_watch_encoding_released() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM bitovp_notify_watch_rule(object."organizationId", object."watchRuleId")
    FROM public."WatchedObject" AS object
    WHERE object."organizationId" = NEW."organizationId"
      AND object."encodingJobId" = NEW.id
      AND object.state IN ('SUBMITTED', 'ERROR') AND object."s3Event" IS NOT NULL;
  RETURN NULL;
END;
$$;

DROP TRIGGER bitovp_watch_encoding_capacity ON "EncodingJob";
CREATE TRIGGER bitovp_watch_encoding_capacity AFTER UPDATE ON "EncodingJob"
  FOR EACH ROW WHEN (
    OLD.status IN ('QUEUED', 'RUNNING', 'AWAITING_QC')
    AND NEW.status NOT IN ('QUEUED', 'RUNNING', 'AWAITING_QC')
  ) EXECUTE FUNCTION bitovp_watch_encoding_released();

-- The receipt is still the source of truth during the worker's pre-START
-- check and full-reference QC. Both the original S3 constraint trigger
-- and its polling counterpart run this function at commit. Keep the old
-- constraint name so older consoles still recognize the conflict.
CREATE OR REPLACE FUNCTION bitovp_watch_require_queued_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  parent_status public."EncodingJobStatus";
BEGIN
  -- Always take ownership first, even for a FINISHED encoding with no
  -- visible report yet. A separate statement gets a fresh READ COMMITTED
  -- snapshot after waiting for a concurrent start. Both writers also
  -- advance the parent row version so a fixed snapshot must retry a conflict.
  -- Commit the loss of evidence with the deletion, including for a legacy
  -- job whose only Watch marker was this receipt. Never overwrite its actor.
  UPDATE public."EncodingJob" AS job SET "watchSourceDetached" = true
    WHERE job.id = OLD."encodingJobId" AND job."organizationId" = OLD."organizationId"
    RETURNING job.status INTO parent_status;
  IF NOT FOUND THEN
    RETURN NULL; -- the same reset may retire the parent
  END IF;
  IF parent_status IN ('QUEUED', 'RUNNING', 'AWAITING_QC') OR EXISTS (
    SELECT 1 FROM public."VmafJob" AS report
    WHERE report."organizationId" = OLD."organizationId"
      AND report."encodingJobId" = OLD."encodingJobId"
      AND report.mode = 'VOD' AND report.status IN ('PENDING', 'RUNNING')
  ) THEN
    RAISE foreign_key_violation USING
      CONSTRAINT = 'WatchedObject_pendingS3Handoff_fkey',
      MESSAGE = 'Deleting this receipt violates foreign key constraint "WatchedObject_pendingS3Handoff_fkey" for active Watch Folder work';
  END IF;
  RETURN NULL;
END;
$$;

-- Automatic, Lab and retry measurements start with a new VOD row.
-- Serialize that insert with the deferred receipt check above. Old jobs
-- may have only their creator marker, or only the still-linked receipt.
CREATE FUNCTION bitovp_watch_measurement_start() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  parent_status public."EncodingJobStatus";
  source_detached boolean;
BEGIN
  UPDATE public."EncodingJob" AS job SET "createdBy" = job."createdBy"
    WHERE job.id = NEW."encodingJobId" AND job."organizationId" = NEW."organizationId"
      AND (
        job."createdBy" IN ('worker:watch-sweep', 'worker:watch')
        OR job."watchSourceDetached"
        OR NEW.params ? 'watchQueueGeneration'
        OR EXISTS (
          SELECT 1 FROM public."WatchedObject" AS receipt
          WHERE receipt."organizationId" = job."organizationId" AND receipt."encodingJobId" = job.id
        )
      )
    RETURNING job.status, job."watchSourceDetached" INTO parent_status, source_detached;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- Standalone CAMBI reads only outputs. A parked gate still needs the
  -- receipt for its subsequent delivery, even for output-only scoring.
  IF parent_status = 'FINISHED' AND NEW.params->>'kind' = 'BANDING' THEN
    RETURN NEW;
  END IF;
  IF source_detached OR NOT (
    SELECT count(*) = 1 AND bool_and(receipt.state IN ('SUBMITTED', 'ERROR'))
    FROM public."WatchedObject" AS receipt
    WHERE receipt."organizationId" = NEW."organizationId" AND receipt."encodingJobId" = NEW."encodingJobId"
  ) THEN
    RAISE foreign_key_violation USING
      CONSTRAINT = 'VmafJob_watchReceipt_fkey',
      MESSAGE = 'Starting this measurement violates foreign key constraint "VmafJob_watchReceipt_fkey" for Watch Folder history';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "VmafJob_watchReceipt_fkey"
  BEFORE INSERT ON "VmafJob"
  FOR EACH ROW WHEN (
    NEW.mode = 'VOD' AND NEW."encodingJobId" IS NOT NULL AND NEW.status IN ('PENDING', 'RUNNING')
  ) EXECUTE FUNCTION bitovp_watch_measurement_start();

-- An active measurement needs its parent even when the parent has
-- finished. A terminal automatic report may still be the only evidence
-- authorizing a continuation. Preserve the latter until commit so an
-- explicit reset may retire an idle parent together with its verdict.
CREATE FUNCTION bitovp_require_vod_measurement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."encodingJobId" IS NOT DISTINCT FROM OLD."encodingJobId" THEN
      RETURN NULL;
    END IF;
  END IF;
  IF OLD.status IN ('PENDING', 'RUNNING') THEN
    RAISE foreign_key_violation USING
      CONSTRAINT = 'VmafJob_activeMeasurement_fkey',
      MESSAGE = 'Removing the active VOD measurement violates foreign key constraint "VmafJob_activeMeasurement_fkey"';
  END IF;
  IF OLD."triggerKey" = 'vod-auto:' || OLD."encodingJobId"::text AND EXISTS (
    SELECT 1 FROM public."EncodingJob" AS job
    WHERE job.id = OLD."encodingJobId"
      AND job."organizationId" = OLD."organizationId"
      AND job.status IN ('QUEUED', 'RUNNING', 'AWAITING_QC', 'QC_FAILED', 'ERROR')
    FOR UPDATE OF job
  ) THEN
    RAISE foreign_key_violation USING
      CONSTRAINT = 'VmafJob_requiredReport_fkey',
      MESSAGE = 'Removing the current VOD verdict violates foreign key constraint "VmafJob_requiredReport_fkey"';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "VmafJob_retainMeasurement"
  AFTER DELETE OR UPDATE OF "encodingJobId" ON "VmafJob"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.mode = 'VOD' AND OLD."encodingJobId" IS NOT NULL)
  EXECUTE FUNCTION bitovp_require_vod_measurement();

-- A finished encoding's QC outputs stay reserved while a VOD measurement
-- waits or runs. Wake event consumers when that reservation is released,
-- including a superseded PENDING report retired without ever scoring.
-- Do not first check for STABLE rows or other reports: a concurrent commit
-- may still see this reservation, and the worker rechecks admission on wake.
CREATE FUNCTION bitovp_watch_measurement_released() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM bitovp_notify_watch_rule(rule."organizationId", rule.id)
    FROM public."WatchedObject" AS receipt
    JOIN public."WatchRule" AS rule ON rule.id = receipt."watchRuleId"
      AND rule."organizationId" = receipt."organizationId"
    WHERE receipt."organizationId" = OLD."organizationId"
      AND receipt."encodingJobId" = OLD."encodingJobId"
      AND rule."triggerMode" <> 'POLL';
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_watch_measurement_capacity AFTER UPDATE OF status ON "VmafJob"
  FOR EACH ROW WHEN (
    OLD.mode = 'VOD' AND OLD."encodingJobId" IS NOT NULL
    AND OLD.status IN ('PENDING', 'RUNNING') AND NEW.status IN ('FINISHED', 'ERROR')
  ) EXECUTE FUNCTION bitovp_watch_measurement_released();
