// Coordinate with apps/worker/src/tenant/sweep-coordinator.ts. A completed
// sweep stores "idle" until the next tick. Usage may schedule an earlier retry
// anywhere below six hours. An active lease has a UUID value, even near expiry.
const sweepMaxMs = new Map([
  ["operation-attempts", 3_599_000],
  ["history", 59_000],
  ["inspection", 59_000],
  ["watch-poll", 29_000],
  ["library-analysis", 9_000],
  ["origin", 9_000],
  ["usage", 21_599_999],
]);
const sweepKey = /^bitovp:sweep:v1:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:([a-z-]+)$/u;

export async function isIdleSweep(redis, key) {
  const match = sweepKey.exec(key);
  if (!match || match[0] !== key || !sweepMaxMs.has(match[1])) return false;
  // Read all three facts atomically. The fifth byte rejects a longer value
  // starting with "idle" without reading an unbounded string.
  const result = await redis.multi().type(key).getrange(key, 0, 4).pttl(key).exec();
  if (!Array.isArray(result) || result.length !== 3 ||
      !result.every(row => Array.isArray(row) && row.length === 2 && row[0] === null)) {
    return false;
  }
  const [[, kind], [, value], [, ttl]] = result;
  return kind === "string" && value === "idle" && Number.isSafeInteger(ttl) &&
    ttl > 0 && ttl <= sweepMaxMs.get(match[1]);
}
