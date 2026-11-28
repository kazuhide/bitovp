-- A collection DELETE can outlive its request and transaction. The provider
-- encoding key is global across BitOVP aliases, while the row and token remain
-- tenant-scoped. Local account or run removal must not cascade to this fence.
CREATE TABLE "DnsMappingWriteFence" (
  "organizationId" UUID NOT NULL DEFAULT (NULLIF(current_setting('bitovp.organization_id', true), '')::uuid),
  "encodingId" UUID NOT NULL,
  "token" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DnsMappingWriteFence_pkey" PRIMARY KEY ("encodingId")
);
CREATE TRIGGER "organization_immutable" BEFORE UPDATE ON "DnsMappingWriteFence" FOR EACH ROW EXECUTE FUNCTION bitovp_keep_organization();
ALTER TABLE "DnsMappingWriteFence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DnsMappingWriteFence" FORCE ROW LEVEL SECURITY;
CREATE POLICY "organization_scope" ON "DnsMappingWriteFence" USING ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid)
  WITH CHECK ("organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid);
