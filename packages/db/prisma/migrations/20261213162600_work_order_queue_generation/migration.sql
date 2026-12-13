-- Only new jobs can prove which enqueue the submitting page acknowledged.
-- Treat all pre-upgrade jobs as ineligible for that fast path. They can
-- still advance the batch through an observed worker state.
BEGIN;

-- A legacy handoff could be awaiting its first Redis enqueue. Marking it as
-- a later generation would disable recovery, while replaying an unknown
-- attempt as generation zero could resubmit a paid encode. Drain it first.
-- Refuse a partial view under forced row security. Serialize this check
-- with both writers through commit, even if a worker is still connected.
SET LOCAL row_security = off;
LOCK TABLE "EncodingJob", "WatchedObject" IN ACCESS EXCLUSIVE MODE;
DO $watch_handoff$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "WatchedObject" AS receipt
    JOIN "EncodingJob" AS job ON job.id = receipt."encodingJobId"
      AND job."organizationId" = receipt."organizationId"
    WHERE job.status = 'QUEUED'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Drain queued Watch Folder jobs before upgrading queue generation';
  END IF;
END;
$watch_handoff$;

ALTER TABLE "EncodingJob" ADD COLUMN "queueGeneration" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "EncodingJob" ALTER COLUMN "queueGeneration" SET DEFAULT 0;
COMMIT;
