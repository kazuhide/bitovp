\set ON_ERROR_STOP on
-- Run once as the owner of a dedicated, empty monitoring database.
BEGIN;
CREATE SCHEMA bitovp_monitor;
REVOKE ALL ON SCHEMA bitovp_monitor FROM PUBLIC;
CREATE TABLE bitovp_monitor.archive_status (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    organization_id uuid NOT NULL,
    source_snapshot_at timestamptz,
    retention_days integer NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 36500),
    last_sync_at timestamptz
);
INSERT INTO bitovp_monitor.archive_status (organization_id) VALUES (:'organization_id'::uuid);
CREATE TABLE bitovp_monitor.runs (
    channel_id uuid NOT NULL, channel_name text NOT NULL, run_id uuid PRIMARY KEY,
    seq integer NOT NULL, status text NOT NULL, encoding_id text,
    created_at timestamptz NOT NULL, ended_at timestamptz, source_missing_since timestamptz
);
CREATE TABLE bitovp_monitor.receipts (
    run_id uuid NOT NULL, receipt_id uuid NOT NULL, source text NOT NULL,
    received_at timestamptz NOT NULL, poll_started_at timestamptz, sampled_at timestamptz, observed_at timestamptz, ingest_status text,
    healthy boolean, dropped_video numeric, dropped_audio numeric, corrupt_video numeric,
    corrupt_audio numeric, hls_updated_at timestamptz, segment_min_ms numeric,
    segment_mean_ms numeric, segment_max_ms numeric, PRIMARY KEY (run_id, source, receipt_id)
);
CREATE TABLE bitovp_monitor.streams (
    run_id uuid NOT NULL, receipt_id uuid NOT NULL, source text NOT NULL,
    received_at timestamptz NOT NULL, poll_started_at timestamptz, sampled_at timestamptz, observed_at timestamptz, stream_index integer NOT NULL,
    stream_id text, media_type text, incoming_mbps numeric, nominal_mbps numeric, rate numeric,
    keyframe_avg_ms numeric, keyframe_max_ms numeric, PRIMARY KEY (run_id, source, receipt_id, stream_index)
);
CREATE TABLE bitovp_monitor.events (
    run_id uuid NOT NULL, event_at timestamptz NOT NULL, event_type text NOT NULL,
    PRIMARY KEY (run_id, event_at, event_type)
);
CREATE INDEX ON bitovp_monitor.receipts (run_id, received_at);
CREATE INDEX ON bitovp_monitor.streams (run_id, received_at);
COMMIT;
