\set ON_ERROR_STOP on
DO $$
BEGIN
  PERFORM set_config('bitovp.organization_id','00000000-0000-4000-8000-000000000002',false);
  IF NOT (SELECT count(*)=16 AND count(*) FILTER (WHERE status='FINISHED')=11 FROM bitovp_monitor_vod.jobs)
     OR NOT (SELECT count(*)=8 AND count(*) FILTER (WHERE is_test)=1 FROM bitovp_monitor_vod.file_qc)
     OR NOT (SELECT count(*)=1 FROM bitovp_monitor_vod.jobs WHERE is_test)
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='bitovp_monitor_vod'
                        AND column_name IN ('labels', 'name', 'objectKey', 'plan'))
     OR NOT (SELECT count(*)=2 AND bool_and(account_label='Fixture') FROM bitovp_monitor_vod.accounts)
     OR NOT (SELECT count(*)=9 AND count(encoding_minutes)=4 FROM bitovp_monitor_vod.usage_days) THEN
    RAISE EXCEPTION 'VOD view tenant binding or evidence domain changed';
  END IF;
  IF NOT EXISTS (SELECT FROM bitovp_monitor.runs WHERE channel_name='Broadcast summary')
    OR EXISTS (SELECT FROM bitovp_monitor.runs WHERE channel_name='Another organization') THEN
    RAISE EXCEPTION 'VOD grant changed Live reader scope';
  END IF;
  IF has_schema_privilege(current_user,'public','USAGE')
    OR has_schema_privilege(current_user,'bitovp_monitor_private','USAGE')
    OR EXISTS (
      SELECT FROM pg_class c
      WHERE c.relnamespace='bitovp_monitor_vod'::regnamespace AND (
        c.relname NOT IN ('jobs','file_qc','accounts','usage_days')
        OR has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      )
    ) THEN
    RAISE EXCEPTION 'VOD reader has unexpected privileges';
  END IF;
END
$$;
SELECT 'VOD scope, account provenance and read-only privileges passed' AS result;
