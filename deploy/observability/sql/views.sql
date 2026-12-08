-- The view owner can read through forced RLS. Every root of this view graph
-- constrains the organization using the authenticated session identity.
CREATE VIEW bitovp_monitor.identity WITH (security_barrier=true) AS
SELECT m.organization_id
FROM bitovp_monitor_private.reader m
JOIN public."Organization" o ON o.id = m.organization_id AND o.active
WHERE m.login_oid = session_user::regrole::oid AND m.login_name = session_user;

CREATE VIEW bitovp_monitor.runs WITH (security_barrier=true) AS
SELECT c.id AS channel_id, c.name AS channel_name, r.id AS run_id, r.seq,
       r.status::text AS status, r."bitmovinEncodingId" AS encoding_id,
       r."createdAt" AT TIME ZONE 'UTC' AS created_at, r."endedAt" AT TIME ZONE 'UTC' AS ended_at
FROM public."LiveChannelRun" r
JOIN public."LiveChannel" c ON c.id = r."liveChannelId" AND c."organizationId" = r."organizationId"
JOIN bitovp_monitor.identity m ON m.organization_id = r."organizationId";

-- Typed helpers consume only individual allowlisted fields. A malformed
-- value in one historic receipt must not abort a query over an entire run.
CREATE FUNCTION bitovp_monitor_private.number_value(value jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'number'
    THEN CASE WHEN value::numeric BETWEEN 0 AND 1.7976931348623157e308 THEN value::numeric END END
$$;

CREATE FUNCTION bitovp_monitor_private.sample_time(value text) RETURNS timestamptz
LANGUAGE sql STABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
                   AND pg_input_is_valid(value, 'timestamptz') THEN value::timestamptz END
$$;

CREATE VIEW bitovp_monitor_private.bound_samples WITH (security_barrier=true) AS
SELECT r.run_id, h.id AS receipt_id, 'poll'::text AS source, h."createdAt" AT TIME ZONE 'UTC' AS received_at,
       r.created_at, h.at AT TIME ZONE 'UTC' AS poll_started_at, h.raw AS value
FROM bitovp_monitor.runs r
JOIN public."LiveHeartbeat" h ON h."liveChannelRunId" = r.run_id AND h."liveChannelId" = r.channel_id
JOIN bitovp_monitor.identity m ON m.organization_id = h."organizationId"
UNION ALL
SELECT r.run_id, e.id, 'push', e."receivedAt" AT TIME ZONE 'UTC', r.created_at,
       NULL::timestamptz, e.raw->'value'
FROM bitovp_monitor.runs r
JOIN public."WebhookEvent" e ON e."liveChannelRunId" = r.run_id
JOIN bitovp_monitor.identity m ON m.organization_id = e."organizationId"
WHERE e.source = 'bitmovin' AND e."signatureValid" AND e."eventType" = 'LIVE_ENCODING_HEARTBEAT'
  -- Only the verified hb receiver sets this hash. A job receiver can also
  -- bind a run; it must never be treated as a heartbeat receiver. Requiring
  -- the persisted receiver identity survives provider hook cleanup/rotation.
  AND e."receiverTokenHash" IS NOT NULL
  AND e.raw->>'eventType' = 'LIVE_ENCODING_HEARTBEAT' AND jsonb_typeof(e.raw->'value') = 'object'
  AND e.raw->>'webhookId' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
  AND e.raw #>> '{encoding,id}' = r.encoding_id
  AND e."receivedAt" AT TIME ZONE 'UTC' >= r.created_at;

CREATE VIEW bitovp_monitor_private.samples WITH (security_barrier=true) AS
-- Poll.at stamps the start of the API request. Its sample may be newer
-- than the request but cannot be newer than the stored response. Using
-- the immutable observation boundary also makes snapshots reproducible.
SELECT b.*, t.sampled_at, CASE
    WHEN t.sampled_at IS NOT NULL THEN t.sampled_at
    WHEN b.source='poll' AND jsonb_typeof(b.value)='object' AND NOT (b.value ? 'timestamp')
      AND b.poll_started_at BETWEEN b.created_at AND b.received_at THEN b.poll_started_at
  END AS observed_at
FROM bitovp_monitor_private.bound_samples b
CROSS JOIN LATERAL (SELECT bitovp_monitor_private.sample_time(b.value->>'timestamp') AS stamp) parsed
CROSS JOIN LATERAL (SELECT CASE WHEN parsed.stamp BETWEEN b.created_at AND b.received_at
                                THEN parsed.stamp END AS sampled_at) t;

CREATE VIEW bitovp_monitor.receipts WITH (security_barrier=true) AS
SELECT s.run_id, s.receipt_id, s.source, s.received_at, s.poll_started_at, s.sampled_at, s.observed_at,
       CASE WHEN i.ingest->>'status' IN ('CONNECTED','DISCONNECTED','WAITING_FOR_FIRST_CONNECT','ERROR','UNKNOWN')
            THEN i.ingest->>'status' END AS ingest_status,
       CASE WHEN jsonb_typeof(i.ingest->'healthy') = 'boolean' THEN (i.ingest->'healthy')::boolean END AS healthy,
       bitovp_monitor_private.number_value(i.ingest->'droppedPacketsVideo') AS dropped_video,
       bitovp_monitor_private.number_value(i.ingest->'droppedPacketsAudio') AS dropped_audio,
       bitovp_monitor_private.number_value(i.ingest->'corruptPacketsVideo') AS corrupt_video,
       bitovp_monitor_private.number_value(i.ingest->'corruptPacketsAudio') AS corrupt_audio,
       (SELECT max(stamp) FROM (
          SELECT bitovp_monitor_private.sample_time(u #>> '{}') AS stamp
          FROM jsonb_path_query(s.value, 'strict $.output.manifests.hls[*].manifestUpdates[*].manifestUpdateWallClockTime', '{}', true) u
        ) times WHERE stamp BETWEEN s.created_at AND s.observed_at) AS hls_updated_at,
       bitovp_monitor_private.number_value(i.segments->'min') AS segment_min_ms,
       bitovp_monitor_private.number_value(i.segments->'mean') AS segment_mean_ms,
       bitovp_monitor_private.number_value(i.segments->'max') AS segment_max_ms
FROM bitovp_monitor_private.samples s
CROSS JOIN LATERAL (SELECT s.value->'ingest' AS ingest, s.value #> '{output,segments,totalProcessingStatsMs}' AS segments) i;

CREATE VIEW bitovp_monitor.streams WITH (security_barrier=true) AS
SELECT s.run_id, s.receipt_id, s.source, s.received_at, s.poll_started_at, s.sampled_at, s.observed_at, st.idx::int AS stream_index,
       -- Provider stream IDs are decimal strings (also stored as id in older polls).
       CASE WHEN coalesce(st.data->>'streamId', st.data->>'id') ~ '^[0-9]{1,10}$'
            THEN coalesce(st.data->>'streamId', st.data->>'id') END AS stream_id,
       CASE WHEN upper(st.data->>'mediaType') IN ('AUDIO','VIDEO') THEN upper(st.data->>'mediaType') END AS media_type,
       bitovp_monitor_private.number_value(st.data->'incomingBitrate') * 8 / 1000000 AS incoming_mbps,
       bitovp_monitor_private.number_value(st.data->'bitrate') / 1000000 AS nominal_mbps,
       bitovp_monitor_private.number_value(st.data->'rate') AS rate,
       bitovp_monitor_private.number_value(st.data->'keyFrameIntervalAvg') AS keyframe_avg_ms,
       bitovp_monitor_private.number_value(st.data->'keyFrameIntervalMax') AS keyframe_max_ms
FROM bitovp_monitor_private.samples s
CROSS JOIN LATERAL jsonb_path_query(s.value, 'strict $.ingest.streams[*]', '{}', true)
  WITH ORDINALITY st(data, idx)
WHERE jsonb_typeof(st.data) = 'object';

CREATE VIEW bitovp_monitor.events WITH (security_barrier=true) AS
SELECT DISTINCT s.run_id, ev.event_at, ev.event_type
FROM bitovp_monitor_private.samples s
CROSS JOIN LATERAL jsonb_path_query(s.value, 'strict $.events[*]', '{}', true) entry
CROSS JOIN LATERAL (SELECT bitovp_monitor_private.sample_time(coalesce(entry->>'time', entry->>'timestamp')) AS event_at,
   coalesce(entry #>> '{details,eventType}',entry->>'eventType',entry->>'type') AS event_type) ev
WHERE ev.event_type IN ('FIRST_CONNECT','DISCONNECT','RECONNECT')
  AND ev.event_at BETWEEN s.created_at AND s.observed_at;
