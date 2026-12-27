-- A missing handoff kind preserves historical rows and automatic VOD QC.

ALTER TABLE "StorageInspection"
  ADD COLUMN "slateSourceIdentity" JSONB,
  ADD COLUMN "handoffKind" TEXT,
  ADD COLUMN "handoffGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "handoffMissingSince" TIMESTAMP(3),
  ADD COLUMN "handoffFailure" TEXT;
CREATE INDEX "StorageInspection_handoff_scan"
  ON "StorageInspection" ("organizationId", "status", "id");

ALTER TABLE "VmafJob"
  ADD COLUMN "handoffKind" TEXT,
  ADD COLUMN "handoffGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "handoffMissingSince" TIMESTAMP(3),
  ADD COLUMN "handoffFailure" TEXT;
CREATE INDEX "VmafJob_handoff_scan"
  ON "VmafJob" ("organizationId", "mode", "status", "id");

-- Keep a tenant-scoped reference after a credential cascade or inspection pruning.
ALTER TABLE "CreateRequest"
  DROP CONSTRAINT "CreateRequest_kind_check",
  ADD CONSTRAINT "CreateRequest_kind_check"
    CHECK ("kind" IN ('VOD_JOB', 'LIVE_CHANNEL', 'LIBRARY_EDIT', 'FEEDER_ONCE', 'VOD_CLIP', 'SLATE_INSPECTION'));

ALTER TABLE "SlateNormalization" ADD COLUMN "inspectionReceipt" JSONB;
