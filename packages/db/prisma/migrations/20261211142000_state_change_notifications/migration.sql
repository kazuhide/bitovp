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
CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EncodingJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('vod');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "EncodingJob"
  FOR EACH ROW WHEN (
    ROW(OLD."name", OLD."labels", OLD."status", OLD."libraryCaptureSuppressed", OLD."region",
        OLD."doneSteps", OLD."totalSteps", OLD."plan", OLD."stepLog",
        OLD."bitmovinEncodingId", OLD."cancelRequested", OLD."snapshots", OLD."qcVerdict",
        OLD."qcOverriddenAt", OLD."error", OLD."finishedAt")
    IS DISTINCT FROM
    ROW(NEW."name", NEW."labels", NEW."status", NEW."libraryCaptureSuppressed", NEW."region",
        NEW."doneSteps", NEW."totalSteps", NEW."plan", NEW."stepLog",
        NEW."bitmovinEncodingId", NEW."cancelRequested", NEW."snapshots", NEW."qcVerdict",
        NEW."qcOverriddenAt", NEW."error", NEW."finishedAt")
  ) EXECUTE FUNCTION bitovp_notify_activity('vod');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ManifestJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('vod');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "ManifestJob"
  FOR EACH ROW WHEN (
    ROW(OLD."status", OLD."bitmovinManifestId", OLD."snapshot")
    IS DISTINCT FROM
    ROW(NEW."status", NEW."bitmovinManifestId", NEW."snapshot")
  ) EXECUTE FUNCTION bitovp_notify_activity('vod');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveChannel"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveChannel"
  FOR EACH ROW WHEN (
    ROW(OLD."name", OLD."status", OLD."purpose", OLD."originPlayback",
        OLD."plan", OLD."stepLog", OLD."bitmovinEncodingId", OLD."encoderIp",
        OLD."streamKey", OLD."liveToVod", OLD."error", OLD."maxRunMinutes",
        OLD."programStartAt", OLD."programEndAt", OLD."runningSince")
    IS DISTINCT FROM
    ROW(NEW."name", NEW."status", NEW."purpose", NEW."originPlayback",
        NEW."plan", NEW."stepLog", NEW."bitmovinEncodingId", NEW."encoderIp",
        NEW."streamKey", NEW."liveToVod", NEW."error", NEW."maxRunMinutes",
        NEW."programStartAt", NEW."programEndAt", NEW."runningSince")
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveChannelRun"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveChannelRun"
  FOR EACH ROW WHEN (
    ROW(OLD."status", OLD."cancelRequested", OLD."bitmovinEncodingId", OLD."aisaAnalysisId",
        OLD."aisaStatus", OLD."aisaSnapshot", OLD."aisaFinalization", OLD."aisaObservedAt",
        OLD."stepLog", OLD."encoderIp", OLD."streamKey", OLD."outputPrefix",
        OLD."originObservation", OLD."ingestMedia", OLD."ingestMediaRecordedAt", OLD."queueSeconds",
        OLD."runningSince", OLD."endedAt", OLD."programStartAt", OLD."programEndAt",
        OLD."error", OLD."liveToVod", OLD."providerStatus", OLD."providerStatusObservedAt", OLD."providerUnknownSince",
        OLD."providerTerminalAt", OLD."heartbeatSummaryAt")
    IS DISTINCT FROM
    ROW(NEW."status", NEW."cancelRequested", NEW."bitmovinEncodingId", NEW."aisaAnalysisId",
        NEW."aisaStatus", NEW."aisaSnapshot", NEW."aisaFinalization", NEW."aisaObservedAt",
        NEW."stepLog", NEW."encoderIp", NEW."streamKey", NEW."outputPrefix",
        NEW."originObservation", NEW."ingestMedia", NEW."ingestMediaRecordedAt", NEW."queueSeconds",
        NEW."runningSince", NEW."endedAt", NEW."programStartAt", NEW."programEndAt",
        NEW."error", NEW."liveToVod", NEW."providerStatus", NEW."providerStatusObservedAt", NEW."providerUnknownSince",
        NEW."providerTerminalAt", NEW."heartbeatSummaryAt")
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'channel');

CREATE TRIGGER bitovp_observation_update AFTER UPDATE ON "LiveChannelRun"
  FOR EACH ROW WHEN (
    ROW(OLD."moqObservations")
    IS DISTINCT FROM
    ROW(NEW."moqObservations")
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'observation');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveHeartbeat"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'heartbeat');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "AlertEvent"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'alerts');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "AlertEvent"
  FOR EACH ROW WHEN (
    ROW(OLD."resolvedAt", OLD."context")
    IS DISTINCT FROM
    ROW(NEW."resolvedAt", NEW."context")
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'alerts');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LiveSchedule"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('live', 'schedule');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LiveSchedule"
  FOR EACH ROW WHEN (
    ROW(OLD."action", OLD."fireAt", OLD."airAt", OLD."status",
        OLD."firedAt", OLD."dispatchedAt", OLD."note", OLD."error",
        OLD."outcome", OLD."outcomeAt", OLD."outcomeNote", OLD."outcomeEvidenceKind",
        OLD."outcomeEvidenceAt", OLD."stagedAt", OLD."readyAt", OLD."switchSeamMs")
    IS DISTINCT FROM
    ROW(NEW."action", NEW."fireAt", NEW."airAt", NEW."status",
        NEW."firedAt", NEW."dispatchedAt", NEW."note", NEW."error",
        NEW."outcome", NEW."outcomeAt", NEW."outcomeNote", NEW."outcomeEvidenceKind",
        NEW."outcomeEvidenceAt", NEW."stagedAt", NEW."readyAt", NEW."switchSeamMs")
  ) EXECUTE FUNCTION bitovp_notify_activity('live', 'schedule');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafJob"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VmafJob"
  FOR EACH ROW WHEN (
    ROW(OLD."params", OLD."gateVerdict", OLD."status", OLD."error",
        OLD."totalUnits", OLD."doneUnits")
    IS DISTINCT FROM
    ROW(NEW."params", NEW."gateVerdict", NEW."status", NEW."error",
        NEW."totalUnits", NEW."doneUnits")
  ) EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafComputeTask"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VmafComputeTask"
  FOR EACH ROW WHEN (
    ROW(OLD."state", OLD."receipt", OLD."error", OLD."attempt",
        OLD."progress")
    IS DISTINCT FROM
    ROW(NEW."state", NEW."receipt", NEW."error", NEW."attempt",
        NEW."progress")
  ) EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VmafResult"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('qc');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "Content"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "Content"
  FOR EACH ROW WHEN (
    ROW(OLD."title", OLD."description", OLD."locale", OLD."revision",
        OLD."archived", OLD."tags")
    IS DISTINCT FROM
    ROW(NEW."title", NEW."description", NEW."locale", NEW."revision",
        NEW."archived", NEW."tags")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ContentRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "ContentDerivation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibrarySource"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibrarySource"
  FOR EACH ROW WHEN (
    ROW(OLD."jobId", OLD."state", OLD."snapshot", OLD."attempts",
        OLD."error")
    IS DISTINCT FROM
    ROW(NEW."jobId", NEW."state", NEW."snapshot", NEW."attempts",
        NEW."error")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "SceneAnalysisRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryAnalysisBinding"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryMediaVersion"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibraryMediaVersion"
  FOR EACH ROW WHEN (
    ROW(OLD."state", OLD."error", OLD."storage", OLD."durationUs",
        OLD."width", OLD."height")
    IS DISTINCT FROM
    ROW(NEW."state", NEW."error", NEW."storage", NEW."durationUs",
        NEW."width", NEW."height")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "LibraryMediaTask"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "LibraryMediaTask"
  FOR EACH ROW WHEN (
    ROW(OLD."state", OLD."phase", OLD."progress", OLD."result",
        OLD."attempts", OLD."cancelRequestedAt", OLD."error", OLD."startedAt",
        OLD."finishedAt")
    IS DISTINCT FROM
    ROW(NEW."state", NEW."phase", NEW."progress", NEW."result",
        NEW."attempts", NEW."cancelRequestedAt", NEW."error", NEW."startedAt",
        NEW."finishedAt")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EditProject"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "EditProject"
  FOR EACH ROW WHEN (
    ROW(OLD."title", OLD."variant", OLD."draft", OLD."draftRevision",
        OLD."currentRevisionId", OLD."archived")
    IS DISTINCT FROM
    ROW(NEW."title", NEW."variant", NEW."draft", NEW."draftRevision",
        NEW."currentRevisionId", NEW."archived")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "EditRevision"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "RenderRun"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "RenderRun"
  FOR EACH ROW WHEN (
    ROW(OLD."state", OLD."attempts", OLD."cancelRequestedAt", OLD."error",
        OLD."startedAt", OLD."finishedAt")
    IS DISTINCT FROM
    ROW(NEW."state", NEW."attempts", NEW."cancelRequestedAt", NEW."error",
        NEW."startedAt", NEW."finishedAt")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "RenderArtifact"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "RenderArtifact"
  FOR EACH ROW WHEN (
    ROW(OLD."qc", OLD."reviewState")
    IS DISTINCT FROM
    ROW(NEW."qc", NEW."reviewState")
  ) EXECUTE FUNCTION bitovp_notify_activity('library');

CREATE TRIGGER bitovp_activity_insert_delete AFTER INSERT OR DELETE ON "VodClipOperation"
  FOR EACH ROW EXECUTE FUNCTION bitovp_notify_activity('library');
CREATE TRIGGER bitovp_activity_update AFTER UPDATE ON "VodClipOperation"
  FOR EACH ROW WHEN (
    ROW(OLD."state", OLD."providerId", OLD."providerEncodingId", OLD."analysisMetadata",
        OLD."preparedSource", OLD."renders")
    IS DISTINCT FROM
    ROW(NEW."state", NEW."providerId", NEW."providerEncodingId", NEW."analysisMetadata",
        NEW."preparedSource", NEW."renders")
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
    ROW(OLD.active, OLD."mustChangePassword", OLD."sessionGeneration",
        OLD."sessionsValidFrom", OLD."platformOwner")
    IS DISTINCT FROM
    ROW(NEW.active, NEW."mustChangePassword", NEW."sessionGeneration",
        NEW."sessionsValidFrom", NEW."platformOwner")
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_update AFTER UPDATE ON "Membership"
  FOR EACH ROW WHEN (
    ROW(OLD.active, OLD.role, OLD."organizationId", OLD."userId")
    IS DISTINCT FROM
    ROW(NEW.active, NEW.role, NEW."organizationId", NEW."userId")
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_delete AFTER DELETE ON "Membership"
  FOR EACH ROW EXECUTE FUNCTION bitovp_reauthorize_activity_streams();

CREATE TRIGGER bitovp_activity_access_update AFTER UPDATE ON "Organization"
  FOR EACH ROW WHEN (
    ROW(OLD.active, OLD."allowedIpCidrs") IS DISTINCT FROM
    ROW(NEW.active, NEW."allowedIpCidrs")
  ) EXECUTE FUNCTION bitovp_reauthorize_activity_streams();
