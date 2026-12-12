\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION 'Install as the trusted bitovp migration owner with BYPASSRLS';
  END IF;
END
$$;

-- Opt-in extension to the organization-bound direct reader. Keep the Live
-- installer usable without VOD migrations and the archive reader Live-only.
CREATE SCHEMA IF NOT EXISTS bitovp_monitor_vod;
REVOKE ALL ON SCHEMA bitovp_monitor_vod FROM PUBLIC;

CREATE OR REPLACE VIEW bitovp_monitor_vod.jobs WITH (security_barrier=true) AS
SELECT j.status::text AS status,
       j."createdAt" AS submitted_at_utc,
       CASE WHEN j.status = 'FINISHED' AND isfinite(j."finishedAt") AND j."finishedAt" >= j."createdAt"
            THEN j."finishedAt" END AS finished_at_utc,
       CASE WHEN p.value BETWEEN 0 AND 100 AND p.value = trunc(p.value)
            THEN p.value::int END AS submitted_priority,
       CASE WHEN jsonb_typeof(j."qcVerdict"->'pass') = 'boolean'
            THEN (j."qcVerdict"->'pass')::boolean END AS vmaf_pass
FROM public."EncodingJob" j
JOIN bitovp_monitor.identity m ON m.organization_id = j."organizationId"
CROSS JOIN LATERAL (
  SELECT bitovp_monitor_private.number_value(j.plan #> '{bitmovin,schedulingPriority}') AS value
) p
WHERE j.status <> 'DRAFT' AND isfinite(j."createdAt");

CREATE OR REPLACE VIEW bitovp_monitor_vod.file_qc WITH (security_barrier=true) AS
SELECT q.direction::text AS direction, q."createdAt" AS submitted_at_utc,
       CASE WHEN q.status = 'FINISHED' AND isfinite(q."finishedAt") AND q."finishedAt" >= q."createdAt"
            THEN q.verdict::text END AS verdict
FROM public."FileQcJob" q
JOIN bitovp_monitor.identity m ON m.organization_id = q."organizationId"
WHERE isfinite(q."createdAt");

CREATE OR REPLACE VIEW bitovp_monitor_vod.accounts WITH (security_barrier=true) AS
SELECT a.id AS account_id, a.label AS account_label
FROM public."BitmovinAccount" a
JOIN bitovp_monitor.identity m ON m.organization_id = a."organizationId";

CREATE OR REPLACE VIEW bitovp_monitor_vod.usage_days WITH (security_barrier=true) AS
SELECT u."bitmovinAccountId" AS account_id, u.date AS usage_day, u."fetchedAt" AS fetched_at_utc,
       CASE WHEN b.valid_buckets = 5 AND b.has_recorded_minutes
                 AND abs(b.bucket_minutes) <= 1.7976931348623157e308
            THEN b.bucket_minutes END AS encoding_minutes
FROM public."UsageDailyStatistic" u
JOIN public."BitmovinAccount" a
  ON a.id = u."bitmovinAccountId" AND a."organizationId" = u."organizationId"
JOIN bitovp_monitor.identity m ON m.organization_id = u."organizationId"
CROSS JOIN LATERAL (
  -- Keep finite signed provider corrections, as in bitovp's usage screen.
  -- The usage writer initializes every bucket to zero even when the
  -- provider omits its billing fields. An all-zero vector has no proof of zero.
  SELECT count(*) AS valid_buckets, sum(parsed.amount) AS bucket_minutes,
         bool_or(parsed.amount <> 0) AS has_recorded_minutes
  FROM (VALUES ('SD'), ('HD'), ('UHD'), ('AUDIO'), ('UNKNOWN')) AS key(bucket)
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_typeof(u.breakdown->'buckets'->key.bucket) = 'number'
                THEN (u.breakdown->'buckets'->key.bucket)::numeric END AS amount
  ) parsed
  WHERE abs(parsed.amount) <= 1.7976931348623157e308
) b
WHERE u.kind = 'VOD' AND isfinite(u.date) AND isfinite(u."fetchedAt") AND u."fetchedAt" >= u.date;

REVOKE ALL ON bitovp_monitor_vod.jobs, bitovp_monitor_vod.file_qc,
              bitovp_monitor_vod.accounts, bitovp_monitor_vod.usage_days FROM PUBLIC;
COMMIT;
