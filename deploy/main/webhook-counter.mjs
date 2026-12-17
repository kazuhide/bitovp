// Keep in sync with packages/core/src/webhooks/delivery-counters.ts.
const webhookFields = [
  "accepted", "duplicates", "signatureRejected", "limited", "invalid", "failed", "processingFailures",
];
const webhookKey = /^bitovp:webhook-outcomes:v1:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:([1-9][0-9]{0,7})$/u;

export function isPassiveWebhookCounter(key, row) {
  const match = typeof key === "string" && webhookKey.exec(key);
  if (!match || match[0] !== key || row?.kind !== "hash") return false;
  const { ttl, hour, size, values } = row;
  if (!Number.isSafeInteger(hour) || hour < 1 || hour > 99_999_999) return false;
  const age = hour - Number(match[1]);
  if (age < 0 || age > 2 ||
      !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 7_200_000 ||
      !Number.isSafeInteger(size) || size < 1 || size > webhookFields.length ||
      !Array.isArray(values) || values.length !== webhookFields.length) return false;
  let seen = 0;
  for (const value of values) {
    if (value === null) continue;
    if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/u.test(value) ||
        BigInt(value) > 9223372036854775807n) return false;
    seen++;
  }
  // An extra field (including an unknown owner or job) always fails the check.
  return seen === size;
}

// Inspect a single key atomically. Bound both the number of fields and the
// bytes read from each, even when a key is malformed. No writes or TTL reset.
const readWebhookCounter = `
local k = KEYS[1]
local kind = redis.call('TYPE', k).ok
if kind ~= 'hash' then return false end
local size = redis.call('HLEN', k)
if size < 1 or size > #ARGV then return false end
for _, field in ipairs(ARGV) do
  if redis.call('HSTRLEN', k, field) > 19 then return false end
end
local hour = math.floor(tonumber(redis.call('TIME')[1]) / 3600)
return {kind, redis.call('PTTL', k), hour, size, redis.call('HMGET', k, unpack(ARGV))}
`;

export async function isWebhookCounter(redis, key) {
  const result = await redis.call("EVAL_RO", readWebhookCounter, 1, key, ...webhookFields);
  if (!Array.isArray(result) || result.length !== 5) return false;
  const [kind, ttl, hour, size, values] = result;
  return isPassiveWebhookCounter(key, { kind, ttl, hour, size, values });
}
