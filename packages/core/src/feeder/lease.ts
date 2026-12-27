/**
 * How often the owner re-stamps its lease.
 *
 * One tiny UPDATE on a `setInterval`, independent of the download, the probe
 * and ffmpeg (which is a child process) — so a miss means the event loop or the
 * whole process is gone, not that the work is slow.
 */
export const FEEDER_LEASE_RENEWAL_MS = 30_000;

/**
 * How stale a lease must be before another worker may claim it: THREE missed
 * renewals.
 *
 * The number is bounded from both sides and neither side is arbitrary.
 *
 *  · Not lower: a takeover that races a live owner is the worst outcome this
 *    module can produce — two ffmpegs pushing at one ingest. Three consecutive
 *    misses of an I/O-free UPDATE is a process that has stopped running.
 *  · Not higher: this window is dead air on a live channel, and it should sit
 *    well under BullMQ's stalled-job cadence — `maxStalledCount` 5
 *    (`stall-policy.ts`) × a 30s stalled interval — so a lost session is
 *    RESUMED rather than left waiting on a postmortem that may never come.
 *    NOT a claimed ORDER between the two (review-365 S-2): a stalled START job
 *    is moved back to WAIT and re-run first, and a re-run finds the row
 *    PUSHING, fails `start`'s CREATED claim and COMPLETES — so on a
 *    multi-worker install the `failed` report usually never happens at all.
 */
export const FEEDER_LEASE_TAKEOVER_MS = 3 * FEEDER_LEASE_RENEWAL_MS;
