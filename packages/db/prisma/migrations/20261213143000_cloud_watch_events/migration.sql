ALTER TYPE "WatchTriggerMode" ADD VALUE 'GCS_PUBSUB';
ALTER TYPE "WatchTriggerMode" ADD VALUE 'AZURE_EVENT_GRID';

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
