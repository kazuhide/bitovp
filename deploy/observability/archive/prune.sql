-- Caller owns one transaction. Serialize a retention-only pass with imports.
SET LOCAL search_path = pg_catalog, bitovp_monitor;
SELECT singleton FROM archive_status FOR UPDATE;
SELECT clock_timestamp() - make_interval(days => retention_days) AS cutoff FROM archive_status \gset
DELETE FROM streams WHERE received_at < :'cutoff';
DELETE FROM receipts WHERE received_at < :'cutoff';
DELETE FROM events WHERE event_at < :'cutoff';
-- A legacy terminal run may have no end timestamp. Its creation time and
-- retained measurements still bound retention across repeated snapshots.
DELETE FROM runs r WHERE coalesce(r.ended_at, r.source_missing_since,
    CASE WHEN r.status IN ('STOPPED','ERROR') THEN r.created_at END) < :'cutoff'
    AND NOT EXISTS (SELECT FROM receipts x WHERE x.run_id = r.run_id)
    AND NOT EXISTS (SELECT FROM streams x WHERE x.run_id = r.run_id)
    AND NOT EXISTS (SELECT FROM events x WHERE x.run_id = r.run_id);
