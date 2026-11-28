ALTER TABLE "NativeEncodingOperation" ADD COLUMN "cmafDispatchAuthorizedAt" TIMESTAMPTZ(3);

-- Old unresolved receipts cannot prove whether a write was sent.
UPDATE "NativeEncodingOperation"
SET "cmafDispatchAuthorizedAt" = "createdAt"
WHERE "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
  AND "state" IN ('PENDING', 'UNKNOWN');

-- Representation UUIDs are provider-wide. An alias can release an expired, unsent
-- reservation even when RLS hides its receipt. This function returns no receipt data.
CREATE FUNCTION public.bitovp_reap_unsent_cmaf(p_target uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
  UPDATE public."NativeEncodingOperation"
  SET "state" = 'REJECTED', "updatedAt" = clock_timestamp()
  WHERE NULLIF(current_setting('bitovp.organization_id', true), '') IS NOT NULL
    AND "targetId" = p_target
    AND "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
    AND "state" = 'PENDING'
    AND "cmafDispatchAuthorizedAt" IS NULL AND "cmafProtectionCandidate" IS NULL
    AND "createdAt" + interval '60 seconds' <= clock_timestamp()
$$;

CREATE FUNCTION public.bitovp_guard_unresolved_cmaf_account() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."tenantOrgId" IS NOT DISTINCT FROM OLD."tenantOrgId"
    AND (NEW."tenantOrgId" IS NOT NULL OR NEW."encryptedApiKey" IS NOT DISTINCT FROM OLD."encryptedApiKey")
    THEN RETURN NEW; END IF;

  -- The account DML holds a row lock incompatible with the claimant's FOR SHARE.
  UPDATE public."NativeEncodingOperation"
  SET "state" = 'REJECTED', "updatedAt" = clock_timestamp()
  WHERE "organizationId" = OLD."organizationId" AND "bitmovinAccountId" = OLD."id"
    AND "scopeVersion" = OLD."resourceScopeVersion"
    AND "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
    AND "state" = 'PENDING'
    AND "cmafDispatchAuthorizedAt" IS NULL AND "cmafProtectionCandidate" IS NULL
    AND "createdAt" + interval '60 seconds' <= clock_timestamp();

  IF EXISTS (SELECT FROM public."NativeEncodingOperation"
    WHERE "organizationId" = OLD."organizationId" AND "bitmovinAccountId" = OLD."id"
      AND "scopeVersion" = OLD."resourceScopeVersion"
      AND "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
      AND "state" IN ('PENDING', 'UNKNOWN'))
  THEN
    RAISE EXCEPTION 'Resolve the pending CMAF operation before changing the original account scope'
      USING ERRCODE='23503', CONSTRAINT='NativeEncodingOperation_account_pending';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bitovp_guard_unresolved_cmaf_account
BEFORE DELETE OR UPDATE OF "tenantOrgId", "encryptedApiKey" ON "BitmovinAccount"
FOR EACH ROW EXECUTE FUNCTION public.bitovp_guard_unresolved_cmaf_account();
