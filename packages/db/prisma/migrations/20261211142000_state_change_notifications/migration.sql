-- These channels carry invalidation hints only. NOTIFY is visible after commit
-- and identical hints inside a transaction are coalesced by PostgreSQL.
CREATE FUNCTION bitovp_notify_activity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  row_data record;
  kind text := TG_ARGV[1];
  channel_id uuid;
  run_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_data := OLD;
  ELSE
    row_data := NEW;
  END IF;

  IF TG_TABLE_NAME = 'LiveChannel' THEN
    channel_id := row_data.id;
  ELSIF TG_TABLE_NAME = 'LiveChannelRun' THEN
    channel_id := row_data."liveChannelId";
    run_id := row_data.id;
  ELSIF TG_ARGV[0] = 'live' THEN
    channel_id := row_data."liveChannelId";
    IF TG_TABLE_NAME IN ('LiveSchedule', 'LiveHeartbeat') THEN
      run_id := row_data."liveChannelRunId";
    END IF;
  END IF;

  PERFORM pg_notify('bitovp_activity', jsonb_strip_nulls(jsonb_build_object(
    'organizationId', row_data."organizationId",
    'area', TG_ARGV[0],
    'kind', kind,
    'channelId', channel_id,
    'runId', run_id
  ))::text);

  IF TG_TABLE_NAME = 'VodClipOperation' THEN
    IF row_data."encodingJobId" IS NOT NULL THEN
      PERFORM pg_notify('bitovp_activity', jsonb_build_object(
        'organizationId', row_data."organizationId", 'area', 'vod'
      )::text);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- Do not invalidate for lease renewals, housekeeping timestamps, or identical
-- writes. The browser follows progress and result fields on the listed records.
-- Use flat comparisons so pg_dump restores the same trigger predicates.
CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EncodingJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('vod');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "EncodingJob"
  FOR EACH ROW WHEN (
    OLD."name" IS DISTINCT FROM NEW."name"
    OR OLD."labels" IS DISTINCT FROM NEW."labels"
    OR OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."libraryCaptureSuppressed" IS DISTINCT FROM NEW."libraryCaptureSuppressed"
    OR OLD."region" IS DISTINCT FROM NEW."region"
    OR OLD."doneSteps" IS DISTINCT FROM NEW."doneSteps"
    OR OLD."totalSteps" IS DISTINCT FROM NEW."totalSteps"
    OR OLD."plan" IS DISTINCT FROM NEW."plan"
    OR OLD."stepLog" IS DISTINCT FROM NEW."stepLog"
    OR OLD."bitmovinEncodingId" IS DISTINCT FROM NEW."bitmovinEncodingId"
    OR OLD."cancelRequested" IS DISTINCT FROM NEW."cancelRequested"
    OR OLD."snapshots" IS DISTINCT FROM NEW."snapshots"
    OR OLD."qcVerdict" IS DISTINCT FROM NEW."qcVerdict"
    OR OLD."qcOverriddenAt" IS DISTINCT FROM NEW."qcOverriddenAt"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."finishedAt" IS DISTINCT FROM NEW."finishedAt"
  ) EXECUTE FUNCTION bitovp_notify_activity('vod');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ManifestJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('vod');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "ManifestJob"
  FOR EACH ROW WHEN (
    OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."bitmovinManifestId" IS DISTINCT FROM NEW."bitmovinManifestId"
    OR OLD."snapshot" IS DISTINCT FROM NEW."snapshot"
  ) EXECUTE FUNCTION bitovp_notify_activity('vod');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveChannel"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveChannel"
  FOR EACH ROW WHEN (
    OLD."name" IS DISTINCT FROM NEW."name"
    OR OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."purpose" IS DISTINCT FROM NEW."purpose"
    OR OLD."originPlayback" IS DISTINCT FROM NEW."originPlayback"
    OR OLD."plan" IS DISTINCT FROM NEW."plan"
    OR OLD."stepLog" IS DISTINCT FROM NEW."stepLog"
    OR OLD."bitmovinEncodingId" IS DISTINCT FROM NEW."bitmovinEncodingId"
    OR OLD."encoderIp" IS DISTINCT FROM NEW."encoderIp"
    OR OLD."streamKey" IS DISTINCT FROM NEW."streamKey"
    OR OLD."liveToVod" IS DISTINCT FROM NEW."liveToVod"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."maxRunMinutes" IS DISTINCT FROM NEW."maxRunMinutes"
    OR OLD."programStartAt" IS DISTINCT FROM NEW."programStartAt"
    OR OLD."programEndAt" IS DISTINCT FROM NEW."programEndAt"
    OR OLD."runningSince" IS DISTINCT FROM NEW."runningSince"
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveChannelRun"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveChannelRun"
  FOR EACH ROW WHEN (
    OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."cancelRequested" IS DISTINCT FROM NEW."cancelRequested"
    OR OLD."bitmovinEncodingId" IS DISTINCT FROM NEW."bitmovinEncodingId"
    OR OLD."aisaAnalysisId" IS DISTINCT FROM NEW."aisaAnalysisId"
    OR OLD."aisaStatus" IS DISTINCT FROM NEW."aisaStatus"
    OR OLD."aisaSnapshot" IS DISTINCT FROM NEW."aisaSnapshot"
    OR OLD."aisaFinalization" IS DISTINCT FROM NEW."aisaFinalization"
    OR OLD."aisaObservedAt" IS DISTINCT FROM NEW."aisaObservedAt"
    OR OLD."stepLog" IS DISTINCT FROM NEW."stepLog"
    OR OLD."encoderIp" IS DISTINCT FROM NEW."encoderIp"
    OR OLD."streamKey" IS DISTINCT FROM NEW."streamKey"
    OR OLD."outputPrefix" IS DISTINCT FROM NEW."outputPrefix"
    OR OLD."originObservation" IS DISTINCT FROM NEW."originObservation"
    OR OLD."ingestMedia" IS DISTINCT FROM NEW."ingestMedia"
    OR OLD."ingestMediaRecordedAt" IS DISTINCT FROM NEW."ingestMediaRecordedAt"
    OR OLD."queueSeconds" IS DISTINCT FROM NEW."queueSeconds"
    OR OLD."runningSince" IS DISTINCT FROM NEW."runningSince"
    OR OLD."endedAt" IS DISTINCT FROM NEW."endedAt"
    OR OLD."programStartAt" IS DISTINCT FROM NEW."programStartAt"
    OR OLD."programEndAt" IS DISTINCT FROM NEW."programEndAt"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."liveToVod" IS DISTINCT FROM NEW."liveToVod"
    OR OLD."providerStatus" IS DISTINCT FROM NEW."providerStatus"
    OR OLD."providerStatusObservedAt" IS DISTINCT FROM NEW."providerStatusObservedAt"
    OR OLD."providerUnknownSince" IS DISTINCT FROM NEW."providerUnknownSince"
    OR OLD."providerTerminalAt" IS DISTINCT FROM NEW."providerTerminalAt"
    OR OLD."heartbeatSummaryAt" IS DISTINCT FROM NEW."heartbeatSummaryAt"
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');

CREATE TRIGGER bitovp_observation_update AFTER UPDATE ON "LiveChannelRun"
  FOR EACH ROW WHEN (
    OLD."moqObservations" IS DISTINCT FROM NEW."moqObservations"
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'observation');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveHeartbeat"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'heartbeat');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "AlertEvent"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'alerts');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "AlertEvent"
  FOR EACH ROW WHEN (
    OLD."resolvedAt" IS DISTINCT FROM NEW."resolvedAt"
    OR OLD."context" IS DISTINCT FROM NEW."context"
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'alerts');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveSchedule"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'schedule');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveSchedule"
  FOR EACH ROW WHEN (
    OLD."action" IS DISTINCT FROM NEW."action"
    OR OLD."fireAt" IS DISTINCT FROM NEW."fireAt"
    OR OLD."airAt" IS DISTINCT FROM NEW."airAt"
    OR OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."firedAt" IS DISTINCT FROM NEW."firedAt"
    OR OLD."dispatchedAt" IS DISTINCT FROM NEW."dispatchedAt"
    OR OLD."note" IS DISTINCT FROM NEW."note"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."outcome" IS DISTINCT FROM NEW."outcome"
    OR OLD."outcomeAt" IS DISTINCT FROM NEW."outcomeAt"
    OR OLD."outcomeNote" IS DISTINCT FROM NEW."outcomeNote"
    OR OLD."outcomeEvidenceKind" IS DISTINCT FROM NEW."outcomeEvidenceKind"
    OR OLD."outcomeEvidenceAt" IS DISTINCT FROM NEW."outcomeEvidenceAt"
    OR OLD."stagedAt" IS DISTINCT FROM NEW."stagedAt"
    OR OLD."readyAt" IS DISTINCT FROM NEW."readyAt"
    OR OLD."switchSeamMs" IS DISTINCT FROM NEW."switchSeamMs"
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'schedule');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VmafJob"
  FOR EACH ROW WHEN (
    OLD."params" IS DISTINCT FROM NEW."params"
    OR OLD."gateVerdict" IS DISTINCT FROM NEW."gateVerdict"
    OR OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."totalUnits" IS DISTINCT FROM NEW."totalUnits"
    OR OLD."doneUnits" IS DISTINCT FROM NEW."doneUnits"
  ) EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafComputeTask"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VmafComputeTask"
  FOR EACH ROW WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."receipt" IS DISTINCT FROM NEW."receipt"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."attempt" IS DISTINCT FROM NEW."attempt"
    OR OLD."progress" IS DISTINCT FROM NEW."progress"
  ) EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafResult"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "Content"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "Content"
  FOR EACH ROW WHEN (
    OLD."title" IS DISTINCT FROM NEW."title"
    OR OLD."description" IS DISTINCT FROM NEW."description"
    OR OLD."locale" IS DISTINCT FROM NEW."locale"
    OR OLD."revision" IS DISTINCT FROM NEW."revision"
    OR OLD."archived" IS DISTINCT FROM NEW."archived"
    OR OLD."tags" IS DISTINCT FROM NEW."tags"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ContentRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ContentDerivation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibrarySource"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibrarySource"
  FOR EACH ROW WHEN (
    OLD."jobId" IS DISTINCT FROM NEW."jobId"
    OR OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."snapshot" IS DISTINCT FROM NEW."snapshot"
    OR OLD."attempts" IS DISTINCT FROM NEW."attempts"
    OR OLD."error" IS DISTINCT FROM NEW."error"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "SceneAnalysisRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryAnalysisBinding"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryMediaVersion"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibraryMediaVersion"
  FOR EACH ROW WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."storage" IS DISTINCT FROM NEW."storage"
    OR OLD."durationUs" IS DISTINCT FROM NEW."durationUs"
    OR OLD."width" IS DISTINCT FROM NEW."width"
    OR OLD."height" IS DISTINCT FROM NEW."height"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryMediaTask"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibraryMediaTask"
  FOR EACH ROW WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."phase" IS DISTINCT FROM NEW."phase"
    OR OLD."progress" IS DISTINCT FROM NEW."progress"
    OR OLD."result" IS DISTINCT FROM NEW."result"
    OR OLD."attempts" IS DISTINCT FROM NEW."attempts"
    OR OLD."cancelRequestedAt" IS DISTINCT FROM NEW."cancelRequestedAt"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."startedAt" IS DISTINCT FROM NEW."startedAt"
    OR OLD."finishedAt" IS DISTINCT FROM NEW."finishedAt"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EditProject"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "EditProject"
  FOR EACH ROW WHEN (
    OLD."title" IS DISTINCT FROM NEW."title"
    OR OLD."variant" IS DISTINCT FROM NEW."variant"
    OR OLD."draft" IS DISTINCT FROM NEW."draft"
    OR OLD."draftRevision" IS DISTINCT FROM NEW."draftRevision"
    OR OLD."currentRevisionId" IS DISTINCT FROM NEW."currentRevisionId"
    OR OLD."archived" IS DISTINCT FROM NEW."archived"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EditRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "RenderRun"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "RenderRun"
  FOR EACH ROW WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."attempts" IS DISTINCT FROM NEW."attempts"
    OR OLD."cancelRequestedAt" IS DISTINCT FROM NEW."cancelRequestedAt"
    OR OLD."error" IS DISTINCT FROM NEW."error"
    OR OLD."startedAt" IS DISTINCT FROM NEW."startedAt"
    OR OLD."finishedAt" IS DISTINCT FROM NEW."finishedAt"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "RenderArtifact"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "RenderArtifact"
  FOR EACH ROW WHEN (
    OLD."qc" IS DISTINCT FROM NEW."qc"
    OR OLD."reviewState" IS DISTINCT FROM NEW."reviewState"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VodClipOperation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VodClipOperation"
  FOR EACH ROW WHEN (
    OLD."state" IS DISTINCT FROM NEW."state"
    OR OLD."providerId" IS DISTINCT FROM NEW."providerId"
    OR OLD."providerEncodingId" IS DISTINCT FROM NEW."providerEncodingId"
    OR OLD."analysisMetadata" IS DISTINCT FROM NEW."analysisMetadata"
    OR OLD."preparedSource" IS DISTINCT FROM NEW."preparedSource"
    OR OLD."renders" IS DISTINCT FROM NEW."renders"
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

-- WebhookEvent is the durable inbox. A lost connection cannot erase it.
-- Marking a row processed does not fire this INSERT trigger.
CREATE FUNCTION bitovp_notify_webhook_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  channel_id uuid;
BEGIN
  IF NEW."processedAt" IS NULL THEN
    PERFORM pg_notify('bitovp_inbound_webhook', jsonb_build_object(
      'organizationId', NEW."organizationId", 'eventId', NEW.id
    )::text);
  END IF;

  IF NEW."eventType" = 'LIVE_ENCODING_HEARTBEAT' AND NEW."liveChannelRunId" IS NOT NULL THEN
    SELECT "liveChannelId" INTO channel_id FROM public."LiveChannelRun"
      WHERE id = NEW."liveChannelRunId" AND "organizationId" = NEW."organizationId";
    IF FOUND THEN
      PERFORM pg_notify('bitovp_activity', jsonb_build_object(
        'organizationId', NEW."organizationId", 'area', 'live',
        'kind', 'heartbeat', 'channelId', channel_id, 'runId', NEW."liveChannelRunId"
      )::text);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_webhook_insert AFTER INSERT ON "WebhookEvent"
  FOR EACH ROW WHEN (NEW."signatureValid" AND NEW.source = 'bitmovin')
  EXECUTE FUNCTION bitovp_notify_webhook_insert();

-- Promotion is possible when an early receipt arrives before the provider's
-- registration response. The registrar binds the exact token, run and hook.
CREATE TRIGGER bitovp_webhook_promote AFTER UPDATE ON "WebhookEvent"
  FOR EACH ROW WHEN (
    NEW."signatureValid" AND NEW.source = 'bitmovin'
    AND NEW."eventType" = 'LIVE_ENCODING_HEARTBEAT'
    AND OLD."liveChannelRunId" IS NULL AND NEW."liveChannelRunId" IS NOT NULL
    AND OLD."processedAt" IS NOT NULL AND NEW."processedAt" IS NULL
  ) EXECUTE FUNCTION bitovp_notify_webhook_insert();

-- Close the long-lived UI streams when access policy changes. A new stream is
-- authorized by the same request gate as the ordinary snapshot API.
CREATE FUNCTION bitovp_reauthorize_activity_streams() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM pg_notify('bitovp_activity', 'reauthorize');
  RETURN NULL;
END;
$$;

CREATE TRIGGER bitovp_activity_access_update AFTER UPDATE ON "User"
  FOR EACH ROW WHEN (
    OLD.active IS DISTINCT FROM NEW.active
    OR OLD."mustChangePassword" IS DISTINCT FROM NEW."mustChangePassword"
    OR OLD."sessionGeneration" IS DISTINCT FROM NEW."sessionGeneration"
    OR OLD."sessionsValidFrom" IS DISTINCT FROM NEW."sessionsValidFrom"
    OR OLD."platformOwner" IS DISTINCT FROM NEW."platformOwner"
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_update AFTER UPDATE ON "Membership"
  FOR EACH ROW WHEN (
    OLD.active IS DISTINCT FROM NEW.active
    OR OLD.role IS DISTINCT FROM NEW.role
    OR OLD."organizationId" IS DISTINCT FROM NEW."organizationId"
    OR OLD."userId" IS DISTINCT FROM NEW."userId"
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_delete AFTER DELETE ON "Membership"
  FOR EACH ROW EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_update AFTER UPDATE ON "Organization"
  FOR EACH ROW WHEN (
    OLD.active IS DISTINCT FROM NEW.active
    OR OLD."allowedIpCidrs" IS DISTINCT FROM NEW."allowedIpCidrs"
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();
