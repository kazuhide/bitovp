"""Read-only production workload guard using the host's sealed stop evidence."""

import base64
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import stat
import subprocess


class DeploymentDeferred(RuntimeError):
    """The production workload or another upgrade prerequisite is unresolved."""


NODE = "/opt/bitovp/node/bin/node"
LEGACY_QUEUES = {
    "usageStatistics": "usage-statistics", "orchestrator": "encoding-orchestrator",
    "liveChannel": "live-channel-lifecycle", "vmafRunner": "vmaf-runner",
    "feederManager": "feeder-manager", "storageInspect": "storage-inspect",
    "notify": "notify-dispatch", "startupProbe": "startup-probe",
    "slateNormalize": "slate-normalize", "vodInputPreview": "vod-input-preview",
}
CURRENT_QUEUES = LEGACY_QUEUES | {"verifiedWebhook": "verified-webhook-inbox"}
LEGACY_SCANNER = "d283acd83c5ed6ece477b1600fa58512b47d6bfa5d4568bc5987379ad50758c0"
INBOX_SCANNER = "7b79e22bb62b3c5189427ace694ca3beb6f5ab6081d042206c65610ba0641b46"
SWEEP_SCANNER = "e5d7cdc744c1d83f90a930af9d0d8f80269a137798af1c68e4fd2caae22e893f"
COUNTER_SCANNER = "0d0931caa9492424086fd6183b77e41092e1adeeffb3fc45635af7eb0d59c863"
FILE_QC = "20261212000000_file_qc"
PUBLICATION = "20261212132000_file_qc_publication"
WORK_TABLES = frozenset({
    "LiveStopNotification", "LiveRunStopNotification", "EncodingResourceRemoval",
    "NativeCodecConfiguration", "NativeEncodingOperation", "DnsMappingWriteFence",
})
HISTORICAL_TABLES = frozenset({"LiveChannel", "LiveChannelRun"})
HEX = re.compile(r"[a-f0-9]{64}")
CODE = re.compile(r"[A-Z][A-Z0-9_]{0,95}")
LEGACY_VOD_QUERY = (
    'SELECT count(*) = 153 AS has_vod_clip\nFROM public."_prisma_migrations"'
    " WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL\n"
)
CHANNEL_WITNESS_FIELDS = (
    "to_jsonb(c) - ARRAY['legacyAdmissionFenceVersion',"
    "'manualProvisionAdmissionFenceVersion','resetOrphanEncoderEvidence']"
)
EXPERIMENT_QUERY = (
    'SELECT count(*) FROM public."EncodingExperimentTrial"'
    " WHERE status IN ('PENDING','RUNNING');\n"
)
DIRECT_STOP_QUERY = """
WITH finished_runs AS (
  SELECT r.*, c.id AS channel_id, c."bitmovinEncodingId" AS channel_encoding,
    c."encoderStoppedConfirmedFor" AS channel_confirmation, c."updatedAt" AS channel_update,
    c."stepLog" AS channel_steps, NOT EXISTS (
      SELECT 1 FROM public."LiveChannelRun" newer WHERE newer."organizationId"=r."organizationId"
        AND newer."liveChannelId"=r."liveChannelId" AND newer.seq>r.seq
    ) AS latest
  FROM public."LiveChannelRun" r JOIN public."LiveChannel" c
    ON c.id=r."liveChannelId" AND c."organizationId"=r."organizationId"
  WHERE c.origin='MANAGED' AND c.status='STOPPED' AND c."provisionClaimedAt" IS NULL
    AND c."bitmovinAccountId" IS NOT NULL AND r.status='STOPPED'
    AND r."bitmovinEncodingId" IS NOT NULL AND r."aisaAnalysisId" IS NULL AND NOT r."cancelRequested"
    AND r."providerStatus"='FINISHED' AND r."providerTerminalAt"=r."providerStatusObservedAt"
    AND r."providerTerminalAt" >= r."createdAt" AND r."endedAt">=r."providerTerminalAt"
    AND r."endedAt"<CURRENT_TIMESTAMP
    AND NOT EXISTS (
      SELECT 1 FROM public."LiveEffectClaim" e WHERE e."organizationId"=r."organizationId"
        AND e."liveChannelId"=c.id AND e.state NOT IN ('ACKED','FAILED','RESOLVED')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public."FeederSession" f WHERE f."organizationId"=r."organizationId"
        AND f."liveChannelId"=c.id AND (f.status NOT IN ('STOPPED','ERROR')
          OR (f.pid IS NOT NULL AND f."processGoneAt" IS NULL)
          OR (f."publisherClaimedAt" IS NOT NULL AND f."publisherReleasedAt" IS NULL))
    )
)
SELECT jsonb_build_object(
  'LiveChannel', coalesce(jsonb_agg(encode(sha256(convert_to(jsonb_build_array(
    channel_id,"organizationId",channel_encoding,channel_confirmation,channel_update,channel_steps,
    id,"endedAt","providerTerminalAt")::text,'UTF8')),'hex'))
    FILTER (WHERE latest AND channel_encoding="bitmovinEncodingId"), '[]'::jsonb),
  'LiveChannelRun', coalesce(jsonb_agg(encode(sha256(convert_to(jsonb_build_array(
    id,"organizationId","bitmovinEncodingId","encoderStoppedConfirmedFor","updatedAt","stepLog",
    "liveChannelId","endedAt","providerTerminalAt")::text,'UTF8')),'hex')), '[]'::jsonb)
) FROM finished_runs;
"""
QUEUES_SCRIPT = """
import {createRequire} from 'node:module';
import {realpathSync} from 'node:fs';
const packet = await import(process.argv[3]);
const release = process.argv[2];
let redis;
try {
  packet.validateConfiguration(["read-only", "snapshot", "fixed", "paths"], process.env.REDIS_URL);
  const require = createRequire(release + '/apps/worker/package.json');
  if (!realpathSync(require.resolve('ioredis')).startsWith(release + '/'))
    throw Error('Unexpected Redis client location');
  const Redis = require('ioredis');
  redis = new Redis(process.env.REDIS_URL, {
    lazyConnect:true, enableReadyCheck:false, enableOfflineQueue:false, maxRetriesPerRequest:0,
    retryStrategy:()=>null, connectTimeout:3000, commandTimeout:3000, disableClientInfo:true,
  });
  redis.on('error', () => {});
  await redis.connect();
  const snapshot = await packet.snapshot(redis);
  if (!snapshot.complete || snapshot.resourceOwners || snapshot.unknownQueues.length ||
      snapshot.queues.length !== packet.QUEUES.length ||
      snapshot.queues.some(queue => queue.active || queue.stalled || queue.paused ||
        queue.pending.some(job => !job.controlPending))) {
    console.log(JSON.stringify({code:'QUEUE_ACTIVE_WORK'}));
    process.exitCode = 1;
  } else console.log(JSON.stringify({queues:snapshot.queues.map(queue => queue.name)}));
} catch (error) {
  console.log(JSON.stringify({code:packet.safeFailureReason(error)}));
  process.exitCode = 1;
} finally {
  redis?.disconnect();
}
"""


def require(condition, code):
    if not condition:
        raise DeploymentDeferred(code)


def protected_file(path):
    path = Path(path)
    require(path.is_absolute() and path.resolve(strict=True) == path, "WORKLOAD_PACKET_PATH")
    for parent in path.parents:
        info = parent.lstat()
        require(info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                "WORKLOAD_PACKET_DIRECTORY")
    info = path.lstat()
    require(info.st_uid == 0 and stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022,
            "WORKLOAD_PACKET_FILE")
    return path


def terminal_extensions(path):
    if not path:
        return {}
    report = json.loads(protected_file(path).read_text())
    require(isinstance(report, dict) and report.keys() == HISTORICAL_TABLES,
            "TERMINAL_EXTENSION_FORMAT")
    for values in report.values():
        require(isinstance(values, list) and len(values) <= 256
                and all(isinstance(value, str) and HEX.fullmatch(value) for value in values)
                and len(values) == len(set(values)), "TERMINAL_EXTENSION_FORMAT")
    return {table: set(values) for table, values in report.items()}


def file_qc_query(expected):
    # File QC and remediation run from PostgreSQL leases, outside BullMQ.
    # Admission must also wait for queued work and any uncertain promotion.
    if FILE_QC not in expected:
        require(PUBLICATION not in expected, "DATABASE_MIGRATIONS_MISMATCH")
        return ""
    checks = [f"""EXISTS (
        SELECT FROM public."{table}" WHERE status NOT IN ('FINISHED', 'ERROR', 'CANCELED')
        OR "leaseToken" IS NOT NULL OR "leaseUntil" IS NOT NULL
    )""" for table in ("FileQcJob", "RemediationJob")]
    if PUBLICATION in expected:
        checks.append("""EXISTS (
            SELECT FROM public."EncodingJob" WHERE "fileQcPublicationPhase" IS NOT NULL
            AND ("attemptClaimedAt" IS NOT NULL OR NOT (
                ("fileQcPublicationPhase" = 'PUBLISHED' AND status = 'FINISHED') OR
                ("fileQcPublicationPhase" = 'CANCELED' AND status = 'CANCELED') OR
                ("fileQcPublicationPhase" = 'BLOCKED' AND status IN ('QC_FAILED', 'ERROR'))
            ))
        )""")
    return "SELECT to_json(" + " OR ".join(checks) + ");\n"


HEARTBEAT_SOURCE = "20261211141000_heartbeat_observation_source"
AUDIT_UNION = "UNION ALL SELECT witness FROM audited_error_pairs"
# Check both ends of the link. A tie must not be settled by sorting UUIDs.
TASK_IDENTITY = """
  AND r."archivedRtmpAttempt"=0 AND r."rtmpRetirementEvidence" IS NULL
  AND cardinality(r."previousProviderEncodingIds")=0
  AND creator.at BETWEEN r."createdAt" AND least(r."providerTerminalAt",r."endedAt")
  AND NOT EXISTS (SELECT FROM public."LiveChannelRun" other
    WHERE other.id<>r.id AND (other."bitmovinEncodingId"=r."bitmovinEncodingId"
      OR r."bitmovinEncodingId"=ANY(other."previousProviderEncodingIds")))
  AND NOT EXISTS (SELECT FROM public."LiveChannel" other
    WHERE other."bitmovinEncodingId"=r."bitmovinEncodingId" AND other.id<>c.id)
  AND NOT EXISTS (SELECT FROM public."AuditLog" a
    WHERE a.path=proof.path AND a.method='GET' AND a.at>=proof.at AND a.id<>proof.id)
  AND NOT EXISTS (SELECT FROM public."AuditLog" a WHERE ((a.path='/encoding/encodings' AND a.response->>'id'=r."bitmovinEncodingId")
      OR a.path='/encoding/encodings/'||r."bitmovinEncodingId"
      OR starts_with(a.path,'/encoding/encodings/'||r."bitmovinEncodingId"||'/'))
    AND ((a.at>=(proof.response->>'fetchedAt')::timestamptz AND a.method NOT IN ('GET','HEAD'))
      OR (a.method='POST' AND a."statusCode" BETWEEN 200 AND 299
          AND a."bitmovinAccountId" IS DISTINCT FROM creator."bitmovinAccountId")))
"""
# A superseded run can own a different encoder from the current channel. It
# needs its own successful creation and task reads. Never add a channel proof.
# This distinct witness namespace requires an independently reviewed pin.
PRIOR_ERROR_QUERY = """
UNION ALL
SELECT encode(sha256(convert_to(jsonb_build_array(
    'native-live-prior-error-v1', current_pair.witness, to_jsonb(r),
    creator.id, creator.at, creator."bitmovinAccountId", proof.id, proof.at, proof.response
)::text,'UTF8')),'hex') AS witness
FROM public."LiveChannelRun" r
JOIN public."LiveChannel" c ON c.id=r."liveChannelId" AND c."organizationId"=r."organizationId"
JOIN audited_error_pairs current_pair ON current_pair.channel_id=c.id
JOIN public."LiveChannelRun" latest ON latest.id=current_pair.run_id
    AND latest."organizationId"=r."organizationId" AND latest."liveChannelId"=c.id AND latest.seq>r.seq
JOIN LATERAL (
    SELECT a.id,a.at,a."bitmovinAccountId" FROM public."AuditLog" a
    WHERE a."organizationId"=r."organizationId" AND a.method='POST' AND a.path='/encoding/encodings'
      AND a."statusCode" BETWEEN 200 AND 299 AND a."bitmovinAccountId"=c."bitmovinAccountId"
      AND a.response->>'id'=r."bitmovinEncodingId"
    ORDER BY a.at DESC,a.id DESC LIMIT 1
) creator ON true
JOIN LATERAL (
    SELECT a.* FROM public."AuditLog" a
    WHERE a."organizationId"=r."organizationId" AND a.method='GET'
      AND a.path='/encoding/encodings/'||r."bitmovinEncodingId"||'/status'
    ORDER BY a.at DESC,a.id DESC LIMIT 1
) proof ON true
WHERE c.origin='MANAGED' AND r.status='ERROR' AND r."bitmovinEncodingId"<>c."bitmovinEncodingId"
  AND r."encoderStoppedConfirmedFor" IS DISTINCT FROM r."bitmovinEncodingId"
  AND NOT r."cancelRequested" AND r."aisaAnalysisId" IS NULL
  AND r."providerStatus" IN ('FINISHED','ERROR') AND r."providerTerminalAt"=r."providerStatusObservedAt"
  AND r."providerTerminalAt" BETWEEN r."createdAt" AND r."endedAt" AND r."endedAt"<CURRENT_TIMESTAMP
  AND NOT EXISTS (SELECT 1 FROM public."FeederSession" f
    WHERE f."organizationId"=r."organizationId" AND f."liveChannelId"=c.id AND
      (f.status NOT IN ('STOPPED','ERROR') OR (f.pid IS NOT NULL AND f."processGoneAt" IS NULL)
       OR (f."publisherClaimedAt" IS NOT NULL AND f."publisherReleasedAt" IS NULL)))
  AND jsonb_typeof(r."stepLog")='array'
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r."stepLog") step
    WHERE jsonb_typeof(step)<>'object' OR step->>'kind' IS NULL OR step->>'kind' NOT IN (
      'CREATE_ENCODING','CREATE_INPUT_REDUNDANT_RTMP','CREATE_CODEC_H264','CREATE_CODEC_AAC',
      'CREATE_STREAM','CREATE_OUTPUT_MOQ','CREATE_MUXING_CMAF','CREATE_MUXING_FMP4',
      'START_LIVE_ENCODING','AWAIT_LIVE_RUNNING'))
  AND (SELECT count(*)=1 FROM jsonb_array_elements(r."stepLog") s WHERE s->>'kind'='CREATE_ENCODING')
  AND (SELECT count(*)=1 FROM jsonb_array_elements(r."stepLog") s WHERE s->>'kind'='START_LIVE_ENCODING')
  AND EXISTS (SELECT FROM jsonb_array_elements(r."stepLog") cr, jsonb_array_elements(r."stepLog") st
    WHERE cr->>'kind'='CREATE_ENCODING' AND cr->>'status'='DONE' AND cr->>'resourceId'=r."bitmovinEncodingId"
      AND st->>'kind'='START_LIVE_ENCODING' AND st->>'status' IN ('DONE','FAILED')
      AND st->'refs'->>'encodingId'=cr->>'step')
  AND proof."statusCode"=200 AND proof."bitmovinAccountId"=creator."bitmovinAccountId"
  AND proof.response->>'kind'='task' AND proof.response->>'runId'=r.id::text
  AND proof.response->>'encodingId'=r."bitmovinEncodingId"
  AND proof.response->'data'->>'status'=r."providerStatus"::text
  AND proof.response->>'fetchedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
  AND (proof.response->>'fetchedAt')::timestamptz BETWEEN
      greatest(c."updatedAt",r."updatedAt",r."endedAt",creator.at) AND proof.at
  AND proof.at<CURRENT_TIMESTAMP
""" + TASK_IDENTITY


def database_query(sql, expected, *, historical_runs=False):
    require(sql.count(LEGACY_VOD_QUERY) == sql.count(CHANNEL_WITNESS_FIELDS) == 1
            and sql.rstrip().endswith("COMMIT;"),
            "WORKLOAD_SQL_REVISION")
    # The prior packet used the migration count to test for this table.
    # Every supported production baseline now has it.
    sql = sql.replace(LEGACY_VOD_QUERY,
                      """SELECT to_regclass('public."VodClipOperation"') IS NOT NULL AS has_vod_clip\n""")
    # Keep the attested v1.4.1 witness projection after adding these two fields.
    # The existing workload query already counts every CREATED channel.
    sql = sql.replace(CHANNEL_WITNESS_FIELDS,
                      CHANNEL_WITNESS_FIELDS[:-1] + ",'initialProvisionQueuedAt','originPlayback']")
    if HEARTBEAT_SOURCE in expected:
        # Only reconstruct the original shape when both post-release fields
        # are NULL. Any actual push observation remains part of the digest.
        key = "to_jsonb(r) - ARRAY['legacyProvisionAdmissionAt'"
        require(sql.count(key) == 1, "WORKLOAD_SQL_REVISION")
        original = """(CASE WHEN r."lastHeartbeatPushAt" IS NULL AND r."lastHeartbeatPushWebhookId" IS NULL
          THEN to_jsonb(r) - ARRAY['lastHeartbeatPushAt','lastHeartbeatPushWebhookId']
          ELSE to_jsonb(r) END) - ARRAY['legacyProvisionAdmissionAt'"""
        sql = sql.replace(key, original)
    if HEARTBEAT_SOURCE in expected or historical_runs:
        latest = "AND proof.at<CURRENT_TIMESTAMP"
        require(sql.count(latest) == 1, "WORKLOAD_SQL_REVISION")
        sql = sql.replace(latest, latest + TASK_IDENTITY)
    if historical_runs:
        # Only the second union in the pinned packet is for LiveChannelRun.
        require(sql.count(AUDIT_UNION) == 2, "WORKLOAD_SQL_REVISION")
        before, marker, after = sql.rpartition(AUDIT_UNION)
        sql = before + marker + PRIOR_ERROR_QUERY + after
    return (sql.rsplit("COMMIT;", 1)[0] + EXPERIMENT_QUERY + DIRECT_STOP_QUERY
            + file_qc_query(expected) + "COMMIT;\n")


def qualified_database(output, expected, guard, extensions=None):
    try:
        results = list(map(json.loads, output.splitlines()))
        if FILE_QC in expected:
            require(len(results) == 6, "DATABASE_WORKLOAD_INCOMPLETE")
            require(results.pop() is False, "FILE_QC_WORKLOAD")
        rows, later, clips, experiments, direct_stops = results
        require(rows["schema"] == "bitovp-worker-resource-drain-v1"
                and rows["database"] == "bitovp" and rows["migrationCount"] == len(expected)
                and rows["failedMigration"] == 0 and rows["migrationChecksums"] == expected,
                "DATABASE_MIGRATIONS_MISMATCH")
        require(later.keys() == WORK_TABLES and clips.keys() == {"VodClipOperation"},
                "DATABASE_WORKLOAD_INCOMPLETE")
        require(type(experiments) is int and experiments == 0, "EXPERIMENT_WORKLOAD")
        require(all(type(value) is int and value == 0 for value in (later | clips).values()),
                "DATABASE_ACTIVE_WORK")
        counts = rows["counts"]
        witnesses = rows["qualifiedTerminalStops"]
        require(len(counts) == 20 and all(type(value) is int and value >= 0 for value in counts.values())
                and HISTORICAL_TABLES <= counts.keys() and "LiveEffectClaim" in counts
                and witnesses.keys() == direct_stops.keys() == HISTORICAL_TABLES, "DATABASE_WORKLOAD_INCOMPLETE")
        remaining = counts.copy()
        known = {}
        for table, values in witnesses.items():
            require(isinstance(values, list) and all(isinstance(value, str) for value in values)
                    and len(values) == len(set(values)), "DATABASE_WORKLOAD_INCOMPLETE")
            finished = direct_stops[table]
            require(isinstance(finished, list) and all(isinstance(value, str) and HEX.fullmatch(value)
                                                       for value in finished), "DATABASE_WORKLOAD_INCOMPLETE")
            established = (extensions or {}).get(table, set()) | set(finished)
            # FINISHED proof qualifies only a witness independently present
            # in the exact original terminal-stop SQL, not an arbitrary STOPPED row.
            known[table] = [value for value in values if value not in established]
            remaining[table] -= len(values) - len(known[table])
        retained = guard["qualify_terminal_stops"](known, remaining)
        require(all(count == retained.get(table, 0) for table, count in remaining.items()
                    if table != "LiveEffectClaim"), "DATABASE_ACTIVE_WORK")
        claims = rows["historicalStops"]
        require(counts["LiveEffectClaim"] == claims["rawOpenClaimCount"] == claims["rawAmbiguousCount"]
                and counts["LiveEffectClaim"] in (0, 2), "HISTORICAL_CLAIM_SET")
        if counts["LiveEffectClaim"]:
            guard["qualify_historical"](claims)
    except (TypeError, AttributeError, KeyError, ValueError, RuntimeError) as error:
        reason = str(error)
        raise DeploymentDeferred(reason if CODE.fullmatch(reason) else "DATABASE_WORKLOAD_UNKNOWN") from None


def queue_vocabulary(release):
    namespace = (release / "packages/core/src/queues.ts").read_text()
    declaration = "export const QUEUE_NAMES = {"
    entries, end, _ = namespace.partition(declaration)[2].partition("} as const;")
    require(namespace.count(declaration) == 1 and end, "QUEUE_VOCABULARY_CHANGED")
    # Parse every entry, including its consumer key. Do not skip a new line
    # just because it no longer matches the queue name grammar.
    entries = re.sub(r"/\*.*?\*/", "", entries, flags=re.S)
    names = {}
    for line in entries.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r'\s*([A-Za-z0-9_]+):\s*"([a-z-]+)",\s*', line)
        require(match and match[1] not in names, "QUEUE_VOCABULARY_CHANGED")
        names[match[1]] = match[2]
    require(names in (LEGACY_QUEUES, CURRENT_QUEUES), "QUEUE_VOCABULARY_CHANGED")
    return names


def queue_scanner(directory, guard, names):
    # Readiness is release-specific. Draining covers both releases because
    # the inbox can retain Redis metadata after its consumer stops.
    def pinned(path, digest):
        protected_file(path)
        module = guard["pinned"](path.name, digest)
        require(hashlib.sha256(module).hexdigest() == digest, "QUEUE_SCANNER_REVISION")
        return module

    legacy = pinned(directory / "queue-drain.mjs", LEGACY_SCANNER)
    inbox = directory / "queue-drain-inbox.mjs"
    sweeps = directory / "queue-drain-sweeps.mjs"
    counters = directory / "queue-drain-counters.mjs"
    if not os.path.lexists(inbox):
        require(names == LEGACY_QUEUES and not os.path.lexists(sweeps)
                and not os.path.lexists(counters), "QUEUE_INBOX_SCANNER_REQUIRED")
        return legacy, frozenset(LEGACY_QUEUES.values())
    module = pinned(inbox, INBOX_SCANNER)
    if os.path.lexists(sweeps):
        module = pinned(sweeps, SWEEP_SCANNER)
        if os.path.lexists(counters):
            module = pinned(counters, COUNTER_SCANNER)
    else:
        require(not os.path.lexists(counters), "QUEUE_SWEEP_SCANNER_REQUIRED")
    return module, frozenset(CURRENT_QUEUES.values())


def check(release, expected, config, read_sql, redis_url, *, paired_release):
    """Raise on active work, ownership changes, incomplete evidence or read errors."""
    try:
        require(redis_url, "QUEUE_ENDPOINT_REQUIRED")
        names = queue_vocabulary(release) | queue_vocabulary(paired_release)
        guard_file = protected_file(config["workload_guard"])
        for name in ("worker-drain.sql", "queue-drain.mjs", "historical-stop-pins.json", "terminal-stop-pins.json"):
            protected_file(guard_file.parent / name)
        guard = runpy.run_path(str(guard_file))
        query = guard["pinned"](
            "worker-drain.sql", "7a98f74a3ef6a19b68d06f12a87d4a9b853d06403ae0a7985291f7af0e661b56",
        ).decode()
        extensions = terminal_extensions(config.get("terminal_stop_witnesses"))
        statement = database_query(query, expected, historical_runs=bool(extensions.get("LiveChannelRun")))
        qualified_database(read_sql(statement), expected, guard, extensions)
        module, scanned = queue_scanner(guard_file.parent, guard, names)
        payload = "data:text/javascript;base64," + base64.b64encode(module).decode()
        user = pwd.getpwnam("bitovp")
        result = subprocess.run(
            [NODE, "--input-type=module", "-", str(release), payload],
            input=QUEUES_SCRIPT, capture_output=True, text=True, timeout=40,
            cwd=release / "apps/worker", user=user.pw_uid, group=user.pw_gid, extra_groups=[],
            env={
                "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
                "REDIS_URL": redis_url,
            },
        )
        result_data = json.loads(result.stdout)
        reason = result_data.get("code") or "QUEUE_WORKLOAD_UNKNOWN"
        require(result.returncode == 0, reason if CODE.fullmatch(reason) else "QUEUE_WORKLOAD_UNKNOWN")
        observed = result_data["queues"]
        require(isinstance(observed, list) and len(observed) == len(scanned)
                and set(observed) == scanned, "QUEUE_WORKLOAD_UNKNOWN")
    except (OSError, ValueError, TypeError, AttributeError, KeyError, RuntimeError,
            subprocess.SubprocessError) as error:
        reason = str(error)
        raise DeploymentDeferred(reason if CODE.fullmatch(reason) else "WORKLOAD_UNKNOWN") from None
