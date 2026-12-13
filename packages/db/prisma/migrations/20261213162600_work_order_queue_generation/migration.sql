-- Only new jobs can prove which enqueue the submitting page acknowledged.
-- Treat all pre-upgrade jobs as ineligible for that fast path. They can
-- still advance the batch through an observed worker state.
BEGIN;

-- A legacy handoff could be awaiting its first Redis enqueue. Marking it as
-- a later generation would disable recovery, while replaying an unknown
-- attempt as generation zero could resubmit a paid encode. Drain it first.
-- Retain the creator check when a rule or its history was removed. Legacy
-- deliveries carry no generation, including in-flight or QC-gated work.
-- Refuse a partial view under forced row security. Serialize this check
-- with both writers through commit, even if a worker is still connected.
SET LOCAL row_security = off;
LOCK TABLE "EncodingJob", "WatchedObject" IN ACCESS EXCLUSIVE MODE;
DO $watch_handoff$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "EncodingJob" AS job
    WHERE job.status IN ('QUEUED', 'RUNNING', 'AWAITING_QC')
      AND (
        job."createdBy" IN ('worker:watch-sweep', 'worker:watch')
        OR EXISTS (
          SELECT 1 FROM "WatchedObject" AS receipt
          WHERE receipt."encodingJobId" = job.id
            AND receipt."organizationId" = job."organizationId"
        )
      )
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Drain active Watch Folder jobs before upgrading queue generation';
  END IF;
END;
$watch_handoff$;

ALTER TABLE "EncodingJob" ADD COLUMN "queueGeneration" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "EncodingJob" ALTER COLUMN "queueGeneration" SET DEFAULT 0;
-- Only explicit Watch Folder retries and overrides require a rollback
-- target between the Web commit and the first worker claim. Existing
-- records have no pending Web delivery. Never infer one on upgrade.
ALTER TABLE "EncodingJob"
  ADD COLUMN "watchHandoff" TEXT,
  ADD COLUMN "watchContinuationId" UUID,
  ADD CONSTRAINT "EncodingJob_watchContinuationId_check" CHECK (
    "watchContinuationId" IS NULL OR
    ("queueGeneration" > 0 AND "watchHandoff" IS NULL)
  ),
  ADD CONSTRAINT "EncodingJob_watchHandoff_check" CHECK (
    "watchHandoff" IS NULL OR
    ("queueGeneration" > 0 AND "watchHandoff" IN ('RETRY', 'QC_OVERRIDE'))
  );
COMMIT;
