\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION 'Install as the trusted BitOVP migration owner with BYPASSRLS';
  END IF;
END
$$;
CREATE SCHEMA bitovp_monitor;
CREATE SCHEMA bitovp_monitor_private;
REVOKE ALL ON SCHEMA bitovp_monitor, bitovp_monitor_private FROM PUBLIC;

-- Recreating a login with the same name must not restore its old tenant binding.
CREATE TABLE bitovp_monitor_private.reader (
  login_oid oid PRIMARY KEY,
  login_name name NOT NULL UNIQUE,
  organization_id uuid NOT NULL REFERENCES public."Organization"(id) ON DELETE CASCADE
);

\ir views.sql
COMMIT;
