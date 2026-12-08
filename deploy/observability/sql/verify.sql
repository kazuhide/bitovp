\set ON_ERROR_STOP on
-- This connection is authenticated as the actual Grafana datasource login.
DO $$
BEGIN
  IF NOT (SELECT count(*)=1 AND bool_and(organization_id='00000000-0000-4000-8000-000000000001') FROM bitovp_monitor.identity) THEN
    RAISE EXCEPTION 'unexpected reader organization';
  END IF;
  IF NOT (SELECT count(*)=1 AND min(channel_name)='main' FROM bitovp_monitor.runs) THEN
    RAISE EXCEPTION 'unexpected run scope';
  END IF;
  PERFORM set_config('bitovp.organization_id','00000000-0000-4000-8000-000000000002',false);
  IF NOT (SELECT count(*)=1 AND min(channel_name)='main' FROM bitovp_monitor.runs) THEN
    RAISE EXCEPTION 'caller-controlled setting changed run scope';
  END IF;
  IF NOT (SELECT count(*)=4 AND count(DISTINCT receipt_id)=4 AND count(sampled_at)=3 FROM bitovp_monitor.receipts) THEN
    RAISE EXCEPTION 'expected one poll, two verified deliveries and one malformed delivery';
  END IF;
  IF NOT EXISTS (SELECT FROM bitovp_monitor.receipts WHERE source='push' AND sampled_at IS NULL AND
    ingest_status IS NULL AND healthy IS NULL AND dropped_video IS NULL AND segment_max_ms IS NULL) THEN
    RAISE EXCEPTION 'malformed properties must remain missing';
  END IF;
  IF NOT (SELECT count(*)=3 FROM bitovp_monitor.receipts WHERE hls_updated_at = '2025-01-01T00:00:09Z'
          AND segment_max_ms=17 AND dropped_video=0 AND corrupt_audio IS NULL) THEN
    RAISE EXCEPTION 'measured zeros, nulls or output units changed';
  END IF;
  IF NOT (SELECT count(*)=3 AND bool_and(incoming_mbps=1 AND nominal_mbps IS NULL AND keyframe_avg_ms=1000)
          FROM bitovp_monitor.streams WHERE media_type='VIDEO') THEN
    RAISE EXCEPTION 'incorrect stream units or scope';
  END IF;
  IF NOT (SELECT count(*)=1 AND min(event_type)='FIRST_CONNECT' FROM bitovp_monitor.events) THEN
    RAISE EXCEPTION 'cumulative connection event repeated';
  END IF;
  IF has_schema_privilege(current_user,'public','USAGE')
    OR has_schema_privilege(current_user,'bitovp_monitor_private','USAGE')
    OR EXISTS (SELECT FROM pg_proc WHERE pronamespace='pg_catalog'::regnamespace
               AND proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')
               AND has_function_privilege(current_user,oid,'EXECUTE'))
    OR (SELECT bool_or(has_function_privilege(current_user,p.oid,'EXECUTE'))
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.prosecdef AND n.nspname='public')
    OR (SELECT bool_or(has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE'))
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r') THEN
    RAISE EXCEPTION 'reader can access underlying application data';
  END IF;
  IF EXISTS (SELECT FROM pg_proc WHERE pronamespace='pg_catalog'::regnamespace
             AND proname IN ('lo_creat','lo_create','lo_from_bytea','lo_import')
             AND has_function_privilege('bitovp_runtime',oid,'EXECUTE') <> (proname <> 'lo_import')) THEN
    RAISE EXCEPTION 'runtime large-object permissions changed';
  END IF;
END
$$;
SELECT 'Grafana tenant scope, ACLs, Push/Poll receipts, units, missing data and deduplicated events passed' AS result;
