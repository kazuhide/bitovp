-- Only new jobs can prove which enqueue the submitting page acknowledged.
-- Treat all pre-upgrade jobs as ineligible for that fast path. They can
-- still advance the batch through an observed worker state.
BEGIN;
ALTER TABLE "EncodingJob" ADD COLUMN "queueGeneration" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "EncodingJob" ALTER COLUMN "queueGeneration" SET DEFAULT 0;
COMMIT;
