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
