\set ON_ERROR_STOP on
CREATE ROLE bitovp_runtime;
INSERT INTO public."Organization"(id,name,slug) VALUES ('00000000-0000-4000-8000-000000000002','Secondary','second');
INSERT INTO public."LiveChannel"(id,"organizationId",name,plan,"updatedAt")
SELECT gen_random_uuid(), id, slug, '{}', now() FROM public."Organization";

INSERT INTO public."LiveChannelRun"(id,"organizationId","liveChannelId",seq,"bitmovinEncodingId","outputPrefix","createdAt","updatedAt")
SELECT gen_random_uuid(),"organizationId",id,1,gen_random_uuid()::text,'',timestamp '2025-01-01',now() FROM public."LiveChannel";

INSERT INTO public."LiveHeartbeat"(id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(),"organizationId","liveChannelId",id,timestamp '2025-01-01 00:00:11', timestamp '2025-01-01 00:00:14',
'{"timestamp":"2025-01-01T00:00:10Z","ingest":{"status":"CONNECTED","healthy":true,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":125000,"keyFrameIntervalAvg":1000}],"droppedPacketsVideo":0},"output":{"segments":{"totalProcessingStatsMs":{"max":17}},"manifests":{"hls":[{"manifestUpdates":[{"manifestUpdateWallClockTime":"2025-01-01T00:00:09Z"}]}]}},"events":[{"time":"2025-01-01T00:00:05Z","details":{"eventType":"FIRST_CONNECT","message":"private"}}],"extra":"private"}',
'{}' FROM public."LiveChannelRun";

INSERT INTO public."WebhookEvent"(id,"organizationId","liveChannelRunId","eventType","receiverTokenHash","signatureValid",raw,"receivedAt")
SELECT gen_random_uuid(), r."organizationId",r.id,'LIVE_ENCODING_HEARTBEAT',
CASE WHEN k IN ('unbound','job') THEN NULL ELSE repeat('a',64) END, k <> 'unverified',
jsonb_build_object('eventType','LIVE_ENCODING_HEARTBEAT','webhookId',gen_random_uuid(),
'encoding', jsonb_build_object('id',CASE WHEN k='foreign' THEN gen_random_uuid()::text ELSE r."bitmovinEncodingId" END),
'value',CASE WHEN k='malformed' THEN '{"timestamp":"2025-02-30T12:00:00Z","ingest":{"streams":false,"healthy":"true","status":"private","droppedPacketsVideo":"7"},"output":{"segments":{"totalProcessingStatsMs":{"max":-50}}}}'::jsonb
ELSE h.raw END), timestamp '2025-01-01 00:00:12'
FROM public."LiveChannelRun" r JOIN public."LiveHeartbeat" h ON h."liveChannelRunId"=r.id
CROSS JOIN unnest(ARRAY['ok','retry','malformed','unverified','job','unbound','foreign']) k;
