ALTER TABLE "DnsMappingWriteFence"
  ADD COLUMN "reservationExpiresAt" TIMESTAMPTZ(3),
  ADD COLUMN "authorizedAt" TIMESTAMPTZ(3);

-- Older collection fences may already guard an unseen provider effect.
UPDATE "DnsMappingWriteFence" SET "authorizedAt" = "createdAt";
ALTER TABLE "DnsMappingWriteFence"
  ALTER COLUMN "authorizedAt" SET DEFAULT CURRENT_TIMESTAMP,
  ADD CONSTRAINT "DnsMappingWriteFence_phase_check" CHECK (
    ("authorizedAt" IS NULL) = ("reservationExpiresAt" IS NOT NULL)
  );

-- One physical encoding can be reached through accounts in different app
-- organizations. Reclaim only expired unarmed rows without disclosing any
-- owner, token, time or previous phase to the next writer.
CREATE FUNCTION bitovp_reserve_dns_mapping_write(p_encoding uuid, p_token uuid, p_ms integer)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp SET row_security = off AS $$
DECLARE scope_id uuid := NULLIF(current_setting('bitovp.organization_id', true), '')::uuid;
BEGIN
  IF scope_id IS NULL OR p_encoding IS NULL OR p_token IS NULL
     OR p_ms IS NULL OR p_ms < 1 OR p_ms > 15000 THEN
    RETURN FALSE;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('bitovp:dns-mapping-write:' || p_encoding::text, 0)) THEN
    RETURN FALSE;
  END IF;
  DELETE FROM public."DnsMappingWriteFence"
    WHERE "encodingId" = p_encoding AND "authorizedAt" IS NULL
      AND "reservationExpiresAt" <= clock_timestamp();
  INSERT INTO public."DnsMappingWriteFence" (
    "organizationId", "encodingId", "token", "authorizedAt", "reservationExpiresAt"
  ) VALUES (
    scope_id, p_encoding, p_token, NULL, clock_timestamp() + p_ms * interval '1 millisecond'
  ) ON CONFLICT ("encodingId") DO NOTHING;
  RETURN FOUND;
END;
$$;
