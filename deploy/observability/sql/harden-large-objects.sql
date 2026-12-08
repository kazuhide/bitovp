-- Include in the dedicated database's hardening transaction, or run with
-- psql --single-transaction. Requires authority over pg_catalog functions.
\set ON_ERROR_STOP on
SET LOCAL search_path = pg_catalog;
SELECT format('GRANT EXECUTE ON FUNCTION %1$s TO %2$I; REVOKE EXECUTE ON FUNCTION %1$s FROM PUBLIC',
              p.oid::regprocedure, :'runtime_role')
FROM pg_proc p
WHERE p.pronamespace='pg_catalog'::regnamespace
  AND p.proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')
  AND EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
              WHERE a.grantee=0 AND a.privilege_type='EXECUTE') \gexec
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE p.pronamespace='pg_catalog'::regnamespace AND p.proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')
      AND a.grantee=0 AND a.privilege_type='EXECUTE'
  ) THEN
    RAISE EXCEPTION 'The database administrator must revoke PUBLIC large-object creation grants';
  END IF;
END
$$;
