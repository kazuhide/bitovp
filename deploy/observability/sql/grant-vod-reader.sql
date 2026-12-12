\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
-- Role creation, rename and drop write this catalog. Hold the name-to-OID
-- mapping stable through the name-based GRANT statements.
LOCK TABLE pg_catalog.pg_authid IN SHARE MODE NOWAIT;

-- Require the caller to confirm the exact already-provisioned login and
-- organization. Never create or rebind a role as part of this grant.
SELECT set_config('bitovp_monitor.vod_login', :'reader', true),
       set_config('bitovp_monitor.vod_organization', :'org', true);
DO $$
BEGIN
  PERFORM 1
    FROM pg_roles r
    JOIN bitovp_monitor_private.reader m ON m.login_oid = r.oid AND m.login_name = r.rolname
    JOIN public."Organization" o ON o.id = m.organization_id AND o.active
    WHERE r.rolname = current_setting('bitovp_monitor.vod_login')
      AND o.id = current_setting('bitovp_monitor.vod_organization')::uuid
      AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole)
    FOR SHARE OF m, o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active direct Grafana reader for this login and organization';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA bitovp_monitor_vod TO :"reader";
GRANT SELECT ON bitovp_monitor_vod.jobs, bitovp_monitor_vod.file_qc,
                bitovp_monitor_vod.accounts, bitovp_monitor_vod.usage_days TO :"reader";
COMMIT;
