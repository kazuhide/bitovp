BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TimeZone = 'UTC';
\copy (SELECT organization_id, transaction_timestamp() FROM bitovp_monitor.identity) TO 'identity.csv' WITH (FORMAT csv)
\copy (SELECT channel_id,channel_name,run_id,seq,status,encoding_id,created_at,ended_at FROM bitovp_monitor.runs) TO 'runs.csv' WITH (FORMAT csv)
\copy (SELECT run_id,receipt_id,source,received_at,poll_started_at,sampled_at,observed_at,ingest_status,healthy,dropped_video,dropped_audio,corrupt_video,corrupt_audio,hls_updated_at,segment_min_ms,segment_mean_ms,segment_max_ms FROM bitovp_monitor.receipts) TO 'receipts.csv' WITH (FORMAT csv)
\copy (SELECT run_id,receipt_id,source,received_at,poll_started_at,sampled_at,observed_at,stream_index,stream_id,media_type,incoming_mbps,nominal_mbps,rate,keyframe_avg_ms,keyframe_max_ms FROM bitovp_monitor.streams) TO 'streams.csv' WITH (FORMAT csv)
\copy (SELECT run_id,event_at,event_type FROM bitovp_monitor.events) TO 'events.csv' WITH (FORMAT csv)
COMMIT;
