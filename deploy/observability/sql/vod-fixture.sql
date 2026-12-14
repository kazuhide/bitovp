\set ON_ERROR_STOP on
INSERT INTO public."BitmovinAccount"(id,"organizationId",label,"encryptedApiKey","updatedAt")
VALUES ('00000000-0000-4000-8000-00000000a001','00000000-0000-4000-8000-000000000001','Fixture','fixture',now()),
       ('00000000-0000-4000-8000-00000000a002','00000000-0000-4000-8000-000000000001','Fixture','fixture',now()),
       ('00000000-0000-4000-8000-00000000b001','00000000-0000-4000-8000-000000000002','Foreign','fixture',now());

WITH jobs(status, submitted, finished, priority, vmaf_pass) AS (VALUES
  ('FINISHED', '2024-12-31 23:30', '2025-01-01 00:00', '90', NULL),
  ('FINISHED', '2025-01-01 00:00', '2025-01-01 00:15:00.500', '90', 'true'),
  ('FINISHED', '2025-01-01 00:05', '2025-01-01 00:20', '90.0', 'false'),
  ('FINISHED', '2025-01-01 00:15', '2025-01-01 00:20', '12', NULL),
  ('FINISHED', '2025-01-01 00:20', '2025-01-01 00:26', '"90"', '"true"'),
  ('FINISHED', '2025-01-01 00:22', '2025-01-01 00:24', '90.000000000000001', NULL),
  ('FINISHED', '2025-01-01 00:22', '2025-01-01 00:30', '101', NULL),
  ('FINISHED', '2025-01-01 00:23', NULL, NULL, NULL),
  ('FINISHED', '2025-01-01 00:23', '2025-01-01 00:21', NULL, NULL),
  ('ERROR', '2025-01-01 00:21', NULL, NULL, NULL),
  ('QC_FAILED', '2025-01-01 00:27', NULL, '0', 'false'),
  ('CANCELED', '2025-01-01 00:28', NULL, NULL, NULL),
  ('RUNNING', '2025-01-01 00:29', '2025-01-01 00:29:30', '-1', NULL),
  ('AWAITING_QC', '2025-01-01 00:29:10', NULL, '100', 'true'),
  ('FINISHED', '2025-01-01 00:30', '2025-01-01 00:36', '100', 'true'),
  ('DRAFT', '2025-01-01 00:22', NULL, '95', 'true'),
  ('FINISHED', '2025-01-03 00:03', '2025-01-03 00:10', '10', NULL)
)
INSERT INTO public."EncodingJob"(id,"organizationId",name,plan,status,"createdAt","finishedAt","updatedAt","qcVerdict")
SELECT gen_random_uuid(),'00000000-0000-4000-8000-000000000001','Private job',
       jsonb_build_object('bitmovin',jsonb_build_object('schedulingPriority',priority::jsonb)),
       status::public."EncodingJobStatus", submitted::timestamp, finished::timestamp, now(),
       jsonb_build_object('pass',vmaf_pass::jsonb)
FROM jobs;

INSERT INTO public."EncodingJob"(id,"organizationId",name,plan,status,"createdAt","finishedAt","updatedAt","qcVerdict")
VALUES (gen_random_uuid(),'00000000-0000-4000-8000-000000000002','Foreign job',
        '{"bitmovin":{"schedulingPriority":90}}','FINISHED','2025-01-01 00:01','2025-01-01 00:02',now(),'{"pass":true}');

INSERT INTO public."Credential"(id,"organizationId",label,provider,"encryptedSecret","updatedAt")
SELECT gen_random_uuid(), id, 'VOD fixture', 'AWS_S3', 'fixture', now() FROM public."Organization";

-- Label exactly one measured job and one of its QC requests. The label
-- itself, other labels and job names must never leave the VOD view.
UPDATE public."EncodingJob" SET labels=ARRAY['test', 'never-export']
WHERE name='Private job' AND "createdAt" = '2025-01-01 00:05';

WITH checks(direction, status, verdict, finished) AS (VALUES
  ('INTAKE','FINISHED','PASS','2025-01-01 00:07'),
  ('INTAKE','FINISHED','FAIL','2025-01-01 00:08'),
  ('INTAKE','FINISHED',NULL,'2025-01-01 00:08'),
  ('OUTPUT','FINISHED','PASS_WITH_WARNINGS','2025-01-01 00:12'),
  ('OUTPUT','FINISHED','NEEDS_REMEDIATION','2025-01-01 00:15'),
  ('OUTPUT','ANALYZING','PASS','2025-01-01 00:11'),
  ('OUTPUT','FINISHED','FAIL',NULL),
  ('OUTPUT','FINISHED','FAIL','2025-01-01 00:00')
)
INSERT INTO public."FileQcJob"(id,"organizationId","encodingJobId",direction,status,verdict,"credentialId","requestHash",
        "namespaceId",bucket,"objectKey","profileSnapshot","createdAt","finishedAt","updatedAt")
SELECT gen_random_uuid(),c."organizationId",
       CASE WHEN verdict='PASS' AND direction='INTAKE' THEN (SELECT j.id FROM public."EncodingJob" j
                                    WHERE j."organizationId"=c."organizationId" AND 'test'=ANY(j.labels)) END,
       direction::public."FileQcDirection",status::public."FileQcStatus",
       verdict::public."FileQcVerdict",c.id,repeat('a',64),'fixture','fixture','stored/private.mxf',
       '{}','2025-01-01 00:01',finished::timestamp,now()
FROM checks CROSS JOIN public."Credential" c WHERE c.label='VOD fixture';

WITH usage(account_id, org, day, kind, fetched_at, breakdown) AS (VALUES
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-01','VOD','2025-01-01 05:00','{"buckets":{"SD":-2,"HD":16,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-02','VOD','2025-01-02 05:00','{"buckets":{"SD":1e-11,"HD":-1e-11,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-03','LIVE','2025-01-03 05:00','{"buckets":{"SD":99,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-04','VOD','2025-01-04 05:00','{"buckets":{"SD":"99","HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-05','VOD','2025-01-04 05:00','{"buckets":{"SD":99,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-06','VOD','2025-01-06 06:00','{"buckets":{"SD":-2.5,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000a001',1,'2025-01-07','VOD','2025-01-07 07:00','{"buckets":{"SD":1e308,"HD":1e308,"UHD":0,"AUDIO":0,"UNKNOWN":0}}'),
  ('00000000-0000-4000-8000-00000000b001',2,'2025-01-01','VOD','2025-01-01 05:00','{"buckets":{"SD":30,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}}')
)
INSERT INTO public."UsageDailyStatistic"(id,"organizationId","bitmovinAccountId",date,kind,"fetchedAt",breakdown,"billableMinutes","timeEncodedS")
SELECT gen_random_uuid(),
       CASE WHEN org=1 THEN '00000000-0000-4000-8000-000000000001'::uuid ELSE '00000000-0000-4000-8000-000000000002'::uuid END,
       account_id::uuid,day::date,kind::public."UsageStatisticKind",fetched_at::timestamp,breakdown::jsonb,9999,9000
FROM usage;

-- A dated response with encoded bytes but omitted billableEncodingMinutes
-- becomes this all-zero bucket vector in the current usage writer.
INSERT INTO public."UsageDailyStatistic"(id,"organizationId","bitmovinAccountId",date,kind,
        "fetchedAt","bytesEncoded","timeEncodedS","billableMinutes",breakdown)
VALUES (gen_random_uuid(),'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-00000000a001',
        '2025-01-03','VOD','2025-01-03 06:00',12000000,9000,0,
        '{"buckets":{"SD":0,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0},"encodingClasses":[],"transmuxingMinutes":0,"featureMinutes":0,"streams":[],"features":[],"egress":[]}');

-- The same zero bucket totals can carry confirmed cancellation or inconsistent
-- class evidence. Only the cancellation within each named bucket proves zero.
WITH snapshots(day, classes) AS (VALUES
  ('2025-01-08', '[{"codec":"H264","resolution":"HD","billableMinutes":2},{"codec":"H265","resolution":"HD","billableMinutes":-2}]'),
  ('2025-01-09', '[{"codec":"H264","resolution":"HD","billableMinutes":2},{"codec":"H265","resolution":"SD","billableMinutes":-2}]'),
  ('2025-01-10', '[{"codec":"H264","resolution":"HD","billableMinutes":2},{"codec":"H265","resolution":"HD","billableMinutes":-2},{"codec":"H264","resolution":"HD","billableMinutes":"-1"}]')
)
INSERT INTO public."UsageDailyStatistic"(id,"organizationId","bitmovinAccountId",date,kind,
        "fetchedAt","billableMinutes",breakdown)
SELECT gen_random_uuid(),'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-00000000a001',
       day::date,'VOD',day::date + interval '6 hours',0,
       jsonb_build_object('buckets','{"SD":0,"HD":0,"UHD":0,"AUDIO":0,"UNKNOWN":0}'::jsonb, 'encodingClasses',classes::jsonb)
FROM snapshots;
