/**
 * The heartbeat sweep's cadence, in ONE importable place (review-260 127-A9):
 * index.ts cannot be imported by tests (module side effects — see
 * sdk-ops.stamp.test.ts), so the constant lives here and index.ts imports it.
 * Core's INGEST_CONNECTED_MAX_AGE_MS is 3 × this by design; the coupling pin
 * in heartbeat-coupling.test.ts enforces the relation against THIS value.
 */
export const HEARTBEAT_SWEEP_INTERVAL_MS = 30_000;

/**
 * Per-channel budget for provider status and heartbeat monitoring, including
 * response bodies. Expiry cancels the poll and becomes a failed observation;
 * alert evaluation is then awaited so missing monitoring can become stale.
 * A transport that ignores cancellation retains its channel's pending owner
 * until it settles; later ticks evaluate staleness without adding requests.
 * Database work and alert finalization are outside this transport guarantee.
 */
export const HEARTBEAT_SWEEP_PER_CHANNEL_TIMEOUT_MS = 10_000;

/**
 * How many channels the sweep polls in parallel.
 * A bounded lane count keeps one slow/hung channel from delaying the others'
 * freshness SLA while capping the fan-out of concurrent SDK calls and DB
 * writes. Each channel is independent (its own row/run), so parallel polls do
 * not contend.
 */
export const HEARTBEAT_SWEEP_CONCURRENCY = 8;

/**
 * Default heartbeat-history retention: 7 days. At the 30s sweep cadence that
 * is ~20k rows per channel per week at ~1.1 KB of raw JSON each (measured:
 * 191 rows / 1,145 B average on 2026-09-02) — about 23 MB per always-on
 * channel, bounded. The 6h window this replaced could not answer the
 * question a run page exists for: what the encoder reported during
 * yesterday's broadcast. A run older than the window keeps its
 * `heartbeatSummary` (createRunHeartbeatSummarizer) instead of its rows.
 */
export const HEARTBEAT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Rows deleted per prune call. The prune runs once per polled channel per
 * sweep and deletes THAT channel's rows past the cutoff through the
 * (liveChannelId, at) index — capped so a channel returning after a long
 * absence (its backlog is a whole window of rows) drains over a few sweeps
 * instead of one long DELETE holding the tick.
 */
export const HEARTBEAT_PRUNE_BATCH = 500;
