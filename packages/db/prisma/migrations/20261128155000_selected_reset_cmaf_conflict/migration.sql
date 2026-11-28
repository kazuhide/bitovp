-- Ordinary Prisma deletion drops the constraint name from the mapped error.
-- Capture the exact account guard result in the statement that observed it.
CREATE FUNCTION public.bitovp_reset_saved_accounts()
RETURNS TABLE (deleted integer, cmaf_blocked boolean)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  violated_constraint text;
BEGIN
  DELETE FROM public."BitmovinAccount"
  WHERE "organizationId" = NULLIF(current_setting('bitovp.organization_id', true), '')::uuid;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  cmaf_blocked := false;
  RETURN NEXT;
EXCEPTION WHEN foreign_key_violation THEN
  GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
  IF violated_constraint IS DISTINCT FROM 'NativeEncodingOperation_account_pending' THEN
    RAISE;
  END IF;
  deleted := 0;
  cmaf_blocked := true;
  RETURN NEXT;
END;
$$;
