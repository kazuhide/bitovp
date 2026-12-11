CREATE TYPE "WatchTriggerMode" AS ENUM ('POLL', 'AWS_S3_EVENT');

ALTER TABLE "WatchRule"
  ADD COLUMN "triggerMode" "WatchTriggerMode" NOT NULL DEFAULT 'POLL',
  ADD COLUMN "eventEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "s3EventTokenHash" TEXT,
  ADD CONSTRAINT "WatchRule_trigger_arming_check" CHECK (
    ("triggerMode" = 'POLL' AND NOT "eventEnabled")
    OR ("triggerMode" = 'AWS_S3_EVENT' AND NOT enabled)
  );

ALTER TABLE "WatchedObject" ADD COLUMN "s3Event" JSONB;
CREATE INDEX "WatchedObject_encodingJobId_idx" ON "WatchedObject" ("encodingJobId");

-- The committed STABLE rows are the durable inbox. A notification only wakes
-- the worker, which also recovers outstanding rows after connecting.
CREATE FUNCTION bitovp_notify_watch_rule(org_id uuid, rule_id uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, public AS $$
  SELECT pg_notify('bitovp_watch_folder', jsonb_build_object(
    'organizationId', org_id, 'eventId', rule_id
  )::text);
$$;

CREATE FUNCTION bitovp_watch_object_inserted() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM bitovp_notify_watch_rule(NEW."organizationId", NEW."watchRuleId");
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_watch_object_ready AFTER INSERT ON "WatchedObject"
  FOR EACH ROW WHEN (NEW."s3Event" IS NOT NULL AND NEW.state = 'STABLE')
  EXECUTE FUNCTION bitovp_watch_object_inserted();

-- A released claim can free a slot without an EncodingJob. These hints
-- do not check for outstanding uploads in this transaction: an upload
-- may be about to commit and see the old capacity when it wakes the worker.
CREATE TRIGGER bitovp_watch_object_capacity AFTER UPDATE ON "WatchedObject"
  FOR EACH ROW WHEN (
    NEW."s3Event" IS NOT NULL AND (
      NEW."encodingJobId" IS DISTINCT FROM OLD."encodingJobId"
      OR (OLD.state = 'SUBMITTED' AND NEW.state <> 'SUBMITTED')
      OR (NEW.state = 'STABLE' AND OLD.state <> 'STABLE')
      OR (OLD.state = 'STABLE' AND NEW.state IN ('SKIPPED', 'ERROR'))
    )
  ) EXECUTE FUNCTION bitovp_watch_object_inserted();

CREATE FUNCTION bitovp_watch_encoding_released() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM bitovp_notify_watch_rule(object."organizationId", object."watchRuleId")
    FROM public."WatchedObject" AS object
    WHERE object."organizationId" = NEW."organizationId"
      AND object."encodingJobId" = NEW.id
      AND object.state = 'SUBMITTED' AND object."s3Event" IS NOT NULL;
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_watch_encoding_capacity AFTER UPDATE ON "EncodingJob"
  FOR EACH ROW WHEN (
    OLD.status IN ('QUEUED', 'RUNNING') AND NEW.status NOT IN ('QUEUED', 'RUNNING')
  ) EXECUTE FUNCTION bitovp_watch_encoding_released();

CREATE FUNCTION bitovp_watch_rule_updated() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM bitovp_notify_watch_rule(NEW."organizationId", NEW.id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_watch_rule_enabled AFTER UPDATE ON "WatchRule"
  FOR EACH ROW WHEN (
    NEW."triggerMode" = 'AWS_S3_EVENT' AND NEW."eventEnabled"
    AND (NOT OLD."eventEnabled" OR NEW."maxConcurrentJobs" > OLD."maxConcurrentJobs")
  ) EXECUTE FUNCTION bitovp_watch_rule_updated();

CREATE FUNCTION bitovp_watch_organization_resumed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  -- An org-wide hint uses the organization ID in both fields.
  PERFORM pg_notify('bitovp_watch_folder', jsonb_build_object(
    'organizationId', NEW.id, 'eventId', NEW.id
  )::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_watch_organization_active AFTER UPDATE ON "Organization"
  FOR EACH ROW WHEN (NEW.active AND NOT OLD.active)
  EXECUTE FUNCTION bitovp_watch_organization_resumed();

-- A QUEUED job may have committed before it reached Redis. The receipt is
-- the worker's recovery record. Check at commit so a reset that also deletes
-- the job can clear the receipt in either order.
CREATE FUNCTION bitovp_watch_require_queued_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public."EncodingJob" AS job
    WHERE job.id = OLD."encodingJobId"
      AND job."organizationId" = OLD."organizationId"
      AND job.status = 'QUEUED'
  ) THEN
    -- Prisma's PostgreSQL engine reads the quoted constraint from the message.
    RAISE foreign_key_violation USING
      CONSTRAINT = 'WatchedObject_pendingS3Handoff_fkey',
      MESSAGE = 'Deleting this receipt violates foreign key constraint "WatchedObject_pendingS3Handoff_fkey" for a queued S3 watch-folder job';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "WatchedObject_pendingS3Handoff_fkey"
  AFTER DELETE ON "WatchedObject" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD."s3Event" IS NOT NULL AND OLD."encodingJobId" IS NOT NULL)
  EXECUTE FUNCTION bitovp_watch_require_queued_receipt();
