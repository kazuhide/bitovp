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
