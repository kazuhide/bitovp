-- Optional, explicit operator step. Read README.md before applying this file.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
\ir harden-large-objects.sql
GRANT USAGE ON SCHEMA public TO :"runtime_role";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
-- Preserve existing runtime access to callable elevated routines across
-- migrations. Other applications needing these privileges need explicit grants.
SELECT format('GRANT EXECUTE ON FUNCTION %s TO %I', p.oid::regprocedure, :'runtime_role')
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.prosecdef AND p.prokind='f'
  AND EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
              WHERE a.grantee=0 AND a.privilege_type='EXECUTE') \gexec
SELECT format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', p.oid::regprocedure)
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.prosecdef AND p.prokind='f' \gexec
-- New functions otherwise default to EXECUTE for PUBLIC. PostgreSQL needs
-- the global default revoked; a per-schema revoke cannot override it.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO :"runtime_role";
COMMIT;
