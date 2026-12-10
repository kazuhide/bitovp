\set ON_ERROR_STOP on
INSERT INTO public."LiveChannel"(id,"organizationId",name,plan,"updatedAt") VALUES
('00000000-0000-4000-8000-000000025000','00000000-0000-4000-8000-000000000001','Broadcast summary','{}',now()),
('00000000-0000-4000-8000-000000025100','00000000-0000-4000-8000-000000000001','Unstarted broadcast','{}',now()),
('00000000-0000-4000-8000-000000025200','00000000-0000-4000-8000-000000000002','Another organization','{}',now());

INSERT INTO public."LiveChannelRun" (id,"organizationId","liveChannelId",seq,status,"bitmovinEncodingId","outputPrefix","createdAt","endedAt","updatedAt")
SELECT f.id::uuid,c."organizationId",c.id,f.seq,f.status::public."LiveChannelStatus",
       CASE WHEN f.status IN ('STOPPED','RUNNING') THEN gen_random_uuid()::text END,
       '',timestamp '2025-01-01',f.ended_at::timestamp,now()
FROM (VALUES
('00000000-0000-4000-8000-000000025001','00000000-0000-4000-8000-000000025000',1,'STOPPED','2025-01-01 00:20:00'),
-- An existing run recovered after an ERROR and kept the old end time.
('00000000-0000-4000-8000-000000025002','00000000-0000-4000-8000-000000025000',2,'RUNNING','2025-01-01 00:00:02'),
('00000000-0000-4000-8000-000000025003','00000000-0000-4000-8000-000000025000',3,'ERROR','2025-01-01 00:01:00'),
-- A stopped run with no remaining raw heartbeat receipts after retention.
('00000000-0000-4000-8000-000000025004','00000000-0000-4000-8000-000000025000',4,'STOPPED','2025-01-01 00:22:00'),
('00000000-0000-4000-8000-000000025101','00000000-0000-4000-8000-000000025100',1,'CREATED',NULL),
('00000000-0000-4000-8000-000000025201','00000000-0000-4000-8000-000000025200',1,'RUNNING',NULL)
) f(id,channel_id,seq,status,ended_at) JOIN public."LiveChannel" c ON c.id=f.channel_id::uuid;

INSERT INTO public."LiveHeartbeat" (id,"organizationId","liveChannelId","liveChannelRunId",at,"createdAt",raw,deltas)
SELECT gen_random_uuid(),r."organizationId",r."liveChannelId",r.id,
       timestamp '2025-01-01 00:15:00',timestamp '2025-01-01 00:15:01',
       jsonb_build_object('timestamp','2025-01-01T00:15:00Z',
         'ingest','{"status":"CONNECTED","healthy":true,"streams":[{"mediaType":"VIDEO","streamId":"0","incomingBitrate":375000},{"mediaType":"AUDIO","streamId":"1","incomingBitrate":16000}]}'::jsonb,
         'events',jsonb_build_array(jsonb_build_object('time',f.event_at,'details',jsonb_build_object('eventType',f.kind)))),'{}'
FROM (VALUES
('00000000-0000-4000-8000-000000025001','2025-01-01T00:00:11Z','FIRST_CONNECT'),
('00000000-0000-4000-8000-000000025001','2025-01-01T00:00:03Z','FIRST_CONNECT'),
('00000000-0000-4000-8000-000000025001','2025-01-01T00:00:01Z','RECONNECT'),
('00000000-0000-4000-8000-000000025002','2025-01-01T00:00:05Z','FIRST_CONNECT'),
('00000000-0000-4000-8000-000000025003','2025-01-01T00:02:00Z','FIRST_CONNECT')
) f(run_id,event_at,kind) JOIN public."LiveChannelRun" r ON r.id=f.run_id::uuid;

INSERT INTO public."WebhookEvent"(id,"organizationId","liveChannelRunId","eventType","receiverTokenHash","signatureValid",raw,"receivedAt")
SELECT gen_random_uuid(),r."organizationId",r.id,'LIVE_ENCODING_HEARTBEAT',repeat('a',64),true,
       jsonb_build_object('eventType','LIVE_ENCODING_HEARTBEAT','webhookId',gen_random_uuid(),
         'encoding',jsonb_build_object('id',r."bitmovinEncodingId"),'value',h.raw),
       timestamp '2025-01-01 00:15:01.400'
FROM public."LiveChannelRun" r
JOIN public."LiveHeartbeat" h ON h."liveChannelRunId"=r.id
WHERE r.id='00000000-0000-4000-8000-000000025001'
  AND jsonb_path_exists(h.raw,'$.events[*] ? (@.time == "2025-01-01T00:00:03Z")');
