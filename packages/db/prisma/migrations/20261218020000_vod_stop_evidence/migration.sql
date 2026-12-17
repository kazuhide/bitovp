-- Provider evidence belongs to one attempt. A retried run may reuse encoding IDs.
ALTER TABLE "EncodingJob"
  ADD COLUMN "confirmedTerminalEncodingIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "confirmedNeverStartedEncodingIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
