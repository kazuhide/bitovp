\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
SELECT set_config('bitovp_monitor.new_login', :'reader', true);
DO $$
BEGIN
  IF current_setting('bitovp_monitor.new_login') !~ '^bitovp_grafana(_[a-z0-9]+)*$'
     OR length(current_setting('bitovp_monitor.new_login')) > 63 THEN
    RAISE EXCEPTION 'Use a fresh lowercase reader name starting with bitovp_grafana';
  END IF;
END
$$;
-- No existing role is ever adopted or rebound. Passwords are set separately.
CREATE ROLE :"reader" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION CONNECTION LIMIT 4;
SELECT current_database() AS db \gset
GRANT CONNECT ON DATABASE :"db" TO :"reader";
GRANT USAGE ON SCHEMA bitovp_monitor TO :"reader";
GRANT SELECT ON bitovp_monitor.identity, bitovp_monitor.runs, bitovp_monitor.receipts, bitovp_monitor.streams, bitovp_monitor.events TO :"reader";
GRANT EXECUTE ON FUNCTION bitovp_monitor_private.number_value(jsonb), bitovp_monitor_private.sample_time(text) TO :"reader";
ALTER ROLE :"reader" SET statement_timeout = '10s';
ALTER ROLE :"reader" SET search_path = pg_catalog, bitovp_monitor;
INSERT INTO bitovp_monitor_private.reader (login_oid, login_name, organization_id)
VALUES (:'reader'::regrole::oid, :'reader', :'org'::uuid);

-- A dedicated login is insufficient if PUBLIC confers access elsewhere.
-- Fail the transaction rather than changing permissions on a customer DB.
DO $$
DECLARE
  reader_oid oid := current_setting('bitovp_monitor.new_login')::regrole::oid;
BEGIN
  IF has_database_privilege(reader_oid, current_database(), 'CREATE')
     OR EXISTS (
        SELECT FROM pg_namespace n
        WHERE n.nspname NOT IN ('pg_catalog','information_schema','bitovp_monitor')
          AND n.nspname !~ '^pg_(toast|temp)(_|$)'
          AND has_schema_privilege(reader_oid,n.oid,'USAGE,CREATE'))
     OR has_schema_privilege(reader_oid, 'bitovp_monitor', 'CREATE')
     OR EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
        WHERE n.nspname='bitovp_monitor' AND (
          c.relname NOT IN ('identity','runs','receipts','streams','events')
          OR has_table_privilege(reader_oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')))
     OR EXISTS (
        SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
        WHERE ((n.nspname NOT IN ('pg_catalog','information_schema') AND p.prosecdef)
            OR (n.nspname='pg_catalog' AND p.proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')))
          AND has_function_privilege(reader_oid,p.oid,'EXECUTE')) THEN
    RAISE EXCEPTION 'Reader inherited unsafe PUBLIC privileges. See the SQL provisioning guide.';
  END IF;
END
$$;
COMMIT;
