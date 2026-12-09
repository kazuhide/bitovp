-- Additional observations after the baseline security and archive tests.
-- The array order changes; a long sampling gap precedes the second receipt.
CREATE TABLE dashboard_stream_fixture_rows AS
WITH written AS (
INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(), r."organizationId", r."liveChannelId", r.id, observation.at, observation.at + interval '2 seconds',
       jsonb_build_object('timestamp', to_char(observation.at,'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
         'ingest', jsonb_build_object('streams', observation.streams, 'droppedPacketsVideo', observation.dropped)), '{}'
FROM public."LiveChannelRun" r
CROSS JOIN (VALUES
  (timestamp '2025-01-01 00:01:00', 3, '[{"mediaType":"VIDEO","streamId":"2","incomingBitrate":250000,"rate":25,"keyFrameIntervalAvg":2000},{"mediaType":"VIDEO","streamId":"3","incomingBitrate":500000,"rate":50,"keyFrameIntervalAvg":1000},{"mediaType":"AUDIO","incomingBitrate":12500}]'::jsonb),
  (timestamp '2025-01-01 00:11:00', 9, '[{"mediaType":"VIDEO","streamId":"3","incomingBitrate":625000,"rate":60,"keyFrameIntervalAvg":900},{"mediaType":"AUDIO","incomingBitrate":25000},{"mediaType":"VIDEO","streamId":"2","incomingBitrate":375000,"rate":30,"keyFrameIntervalAvg":1500}]'::jsonb),
  (timestamp '2025-01-01 00:12:00', 1, '[{"mediaType":"VIDEO","streamId":"private-string","incomingBitrate":125000},{"mediaType":"VIDEO","incomingBitrate":250000},{"mediaType":"AUDIO","streamId":"4"},{"mediaType":"AUDIO","streamId":"4"}]'::jsonb)
) AS observation(at,dropped,streams)
WHERE r."organizationId" = '00000000-0000-4000-8000-000000000001' RETURNING id
) SELECT id FROM written;

-- Preserve receipt, request and provider clocks even when a supplied stamp is invalid.
WITH written AS (
INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(), r."organizationId", r."liveChannelId", r.id,
       o.started_at, o.started_at + interval '9 seconds',
       o.clock || jsonb_build_object('ingest', jsonb_build_object('status', o.status),
         'events', jsonb_build_array(jsonb_build_object('time', '2025-01-01T00:05:00Z', 'eventType', o.event_type)),
         'output', jsonb_build_object('segments', jsonb_build_object('totalProcessingStatsMs', jsonb_build_object('max', 91)),
         'manifests', jsonb_build_object('hls', jsonb_build_array(jsonb_build_object('manifestUpdates',
           jsonb_build_array(jsonb_build_object('manifestUpdateWallClockTime','2025-01-01T00:05:00Z'))))))), '{}'
FROM public."LiveChannelRun" r
CROSS JOIN (VALUES
  (timestamp '2025-01-01 00:13:00','{}'::jsonb, 'DISCONNECTED', 'DISCONNECT'),
  (timestamp '2025-01-01 00:14:00','{"timestamp":"bad"}'::jsonb, 'ERROR', 'RECONNECT'),
  (timestamp '2025-01-01 00:15:00','{"timestamp":"2024-12-31T20:00:00Z"}'::jsonb, 'ERROR', 'RECONNECT'),
  (timestamp '2025-01-01 00:16:00','{"timestamp":"2025-01-01T01:00:00Z"}'::jsonb, 'ERROR', 'RECONNECT'),
  (timestamp '2025-01-01 00:17:00','{"timestamp":null}'::jsonb, 'ERROR', 'RECONNECT')
) AS o(started_at,clock,status,event_type)
WHERE r."organizationId" = '00000000-0000-4000-8000-000000000001' RETURNING id
) INSERT INTO dashboard_stream_fixture_rows SELECT id FROM written;

-- Distinct Push and Poll readings share a provider clock for the first
-- observation. The Poll interval ending at 00:18:30 partly overlaps Push
-- even though their end times differ. Later Push samples reset or omit
-- the counter, leaving an independent Poll interval available.
-- A Push without counters before these readings also preserves the
-- independent, longer Poll interval between 00:01 and 00:11.
CREATE TABLE dashboard_stream_fixture_push_rows AS
WITH readings AS (
  SELECT r.id, r."organizationId", r."liveChannelId", r."bitmovinEncodingId",
         timestamp '2025-01-01 00:18:00' + o.seconds * interval '1 second' AS at,
         o.source, o.receipt_delay, to_jsonb(o.payload) AS payload
  FROM public."LiveChannelRun" r
  CROSS JOIN (VALUES
    ('push', -1, 1, '{}'::jsonb),
    ('poll', 0, 3, '{"ingest":{"status":"DISCONNECTED","droppedPacketsVideo":100,"droppedPacketsAudio":50,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":250000,"rate":30,"keyFrameIntervalAvg":1200,"keyFrameIntervalMax":1800},{"mediaType":"VIDEO","streamId":"4","incomingBitrate":100000}]},"output":{"segments":{"totalProcessingStatsMs":{"min":10,"mean":20,"max":30}},"manifests":{"hls":[{"manifestUpdates":[{"manifestUpdateWallClockTime":"2025-01-01T00:17:59Z"}]}]}}}'::jsonb),
    ('push', 0, 2, '{"ingest":{"status":"CONNECTED","droppedPacketsVideo":5,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":187500,"keyFrameIntervalAvg":700}]},"output":{"segments":{"totalProcessingStatsMs":{"mean":100}}}}'),
    ('push', 0, 3, '{"ingest":{"streams":[{"mediaType":"VIDEO","streamId":"0"}]}}'),
    ('poll', 10, 3, '{"ingest":{"droppedPacketsVideo":102,"droppedPacketsAudio":51,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":300000,"rate":25}]}}'),
    ('push', 20, 2, '{"ingest":{"droppedPacketsVideo":9,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":0,"rate":0}]}}'),
    ('poll', 30, 3, '{"ingest":{"droppedPacketsVideo":105,"droppedPacketsAudio":54}}'),
    ('push', 35, 2, '{"ingest":{"droppedPacketsVideo":1}}'),
    ('poll', 40, 3, '{"ingest":{"droppedPacketsVideo":107,"droppedPacketsAudio":55}}'),
    ('push', 45, 2, '{"ingest":{}}'),
    ('push', 50, 2, '{"ingest":{"droppedPacketsVideo":7}}')
  ) AS o(source,seconds,receipt_delay,payload)
  WHERE r."organizationId" = '00000000-0000-4000-8000-000000000001'
), samples AS (
  SELECT *, payload || jsonb_build_object('timestamp', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) AS sample,
         at + receipt_delay * interval '1 second' AS received_at
  FROM readings
), poll AS (
  INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
  SELECT gen_random_uuid(), "organizationId", "liveChannelId", id, at, received_at, sample, '{}'
  FROM samples WHERE source = 'poll' RETURNING id
), staged_poll AS (
  INSERT INTO dashboard_stream_fixture_rows SELECT id FROM poll
), push AS (
  INSERT INTO public."WebhookEvent"(id,"organizationId","liveChannelRunId","eventType","receiverTokenHash","signatureValid",raw,"receivedAt")
  SELECT gen_random_uuid(), "organizationId", id, 'LIVE_ENCODING_HEARTBEAT', repeat('a',64), true,
    jsonb_build_object('eventType', 'LIVE_ENCODING_HEARTBEAT', 'webhookId', gen_random_uuid(),
      'encoding', jsonb_build_object('id', "bitmovinEncodingId"), 'value', sample), received_at
  FROM samples WHERE source = 'push' RETURNING id
) SELECT id FROM push;
