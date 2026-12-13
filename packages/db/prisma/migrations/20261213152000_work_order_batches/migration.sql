-- Generation zero is the only enqueue a Work Order launch can acknowledge.
-- Retry and QC override advance this in the same write that reopens the job.
ALTER TABLE "EncodingJob" ADD COLUMN "queueGeneration" INTEGER NOT NULL DEFAULT 0;

-- Preserve the idempotency namespace through reset and resource deletion,
-- alongside the existing CreateRequest acceptance records.
CREATE TABLE "WorkOrderBatch" (
    "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
    "scopeHash" CHAR(64) NOT NULL,
    "seed" CHAR(32) NOT NULL,
    "submitted" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkOrderBatch_pkey" PRIMARY KEY ("organizationId", "scopeHash"),
    CONSTRAINT "WorkOrderBatch_identity_check" CHECK ("scopeHash" ~ '^[0-9a-f]{64}$' AND "seed" ~ '^[0-9a-f]{32}$'),
    CONSTRAINT "WorkOrderBatch_submitted_check" CHECK (jsonb_typeof("submitted") = 'object'),
    CONSTRAINT "WorkOrderBatch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "WorkOrderBatch_organizationId_seed_key" ON "WorkOrderBatch"("organizationId", "seed");
CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "WorkOrderBatch" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "WorkOrderBatch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WorkOrderBatch" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "WorkOrderBatch" USING ("organizationId" = (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)) WITH CHECK ("organizationId" = (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid));
