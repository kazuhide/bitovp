BEGIN;
SET LOCAL search_path = pg_catalog, bitovp_monitor;
SELECT singleton FROM archive_status FOR UPDATE;
-- Concurrent copiers must serialize before either starts its source
-- transaction. A source BEGIN timestamp alone cannot order MVCC snapshots.
\if :{?capture_source}
\! PGSERVICE=bitovp_monitor_source psql -X -w -v ON_ERROR_STOP=1 -f "$BITOVP_ARCHIVE_SQL_DIR/read.sql"
\if :SHELL_ERROR
DO $$ BEGIN RAISE EXCEPTION 'Source snapshot capture failed'; END $$;
\endif
\endif
CREATE TEMP TABLE snapshot (organization_id uuid NOT NULL, captured_at timestamptz NOT NULL) ON COMMIT DROP;
\copy snapshot FROM 'identity.csv' WITH (FORMAT csv)
DO $$
BEGIN
    IF (SELECT count(*) FROM pg_temp.snapshot) <> 1 OR NOT EXISTS (
        SELECT FROM archive_status a JOIN pg_temp.snapshot s USING (organization_id)
        WHERE a.source_snapshot_at IS NULL OR s.captured_at >= a.source_snapshot_at
    ) THEN
        RAISE EXCEPTION 'Source organization mismatch, missing identity, or stale snapshot';
    END IF;
END $$;
CREATE TEMP TABLE batch_runs (LIKE runs) ON COMMIT DROP;
CREATE TEMP TABLE batch_receipts (LIKE receipts) ON COMMIT DROP;
CREATE TEMP TABLE batch_streams (LIKE streams) ON COMMIT DROP;
CREATE TEMP TABLE batch_events (LIKE events) ON COMMIT DROP;
\copy batch_runs(channel_id,channel_name,run_id,seq,status,encoding_id,created_at,ended_at) FROM 'runs.csv' WITH (FORMAT csv)
\copy batch_receipts FROM 'receipts.csv' WITH (FORMAT csv)
\copy batch_streams FROM 'streams.csv' WITH (FORMAT csv)
\copy batch_events FROM 'events.csv' WITH (FORMAT csv)
INSERT INTO runs SELECT * FROM batch_runs
    ON CONFLICT (run_id) DO UPDATE SET channel_name = EXCLUDED.channel_name,
    status = EXCLUDED.status, encoding_id = EXCLUDED.encoding_id, ended_at = EXCLUDED.ended_at,
    source_missing_since = NULL;
-- Only a complete, authenticated snapshot can establish absence. Keep
-- the first such time until a later source snapshot contains the run.
UPDATE runs r SET source_missing_since = s.captured_at, status = 'UNOBSERVED'
FROM pg_temp.snapshot s
WHERE r.ended_at IS NULL AND r.source_missing_since IS NULL
    AND NOT EXISTS (SELECT FROM pg_temp.batch_runs b WHERE b.run_id = r.run_id);
INSERT INTO receipts SELECT * FROM batch_receipts ON CONFLICT DO NOTHING;
INSERT INTO streams SELECT * FROM batch_streams ON CONFLICT DO NOTHING;
INSERT INTO events SELECT * FROM batch_events ON CONFLICT DO NOTHING;
SELECT clock_timestamp() - make_interval(days => retention_days) AS cutoff FROM archive_status \gset
DELETE FROM streams WHERE received_at < :'cutoff';
DELETE FROM receipts WHERE received_at < :'cutoff';
DELETE FROM events WHERE event_at < :'cutoff';
DELETE FROM runs r WHERE coalesce(r.ended_at, r.source_missing_since) < :'cutoff'
    AND NOT EXISTS (SELECT FROM receipts x WHERE x.run_id = r.run_id)
    AND NOT EXISTS (SELECT FROM events x WHERE x.run_id = r.run_id);
UPDATE archive_status SET source_snapshot_at = (SELECT captured_at FROM pg_temp.snapshot),
    last_sync_at = clock_timestamp();
COMMIT;
