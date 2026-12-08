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
