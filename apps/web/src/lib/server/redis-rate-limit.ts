import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { LOGIN_RATE_SCOPES } from "./login-rate-scopes";

const WINDOW = `
local used = redis.call('GET', KEYS[1])
if not used then
  redis.call('SET', KEYS[1], '1', 'PX', ARGV[2])
elseif tonumber(used) >= tonumber(ARGV[1]) then
  return 0
else
  redis.call('INCR', KEYS[1])
end
return 1
`;

// Integer credits preserve fractional refills across replicas. TIME and the
// debit are in one script so hosts do not have to agree on their clocks.
// An idle bucket expires only after it could have completely refilled.
const BUCKET = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local capacity = tonumber(ARGV[1]) * 60000
local rate = tonumber(ARGV[2])
local prior = redis.call('HMGET', KEYS[1], 'credit', 'at')
local credit = capacity
if prior[1] or prior[2] then
  now = math.max(now, tonumber(prior[2]))
  credit = math.min(capacity, tonumber(prior[1]) + (now - tonumber(prior[2])) * rate)
end
if credit < 60000 then return 0 end
if ARGV[3] == '1' then
  redis.call('HSET', KEYS[1], 'credit', credit - 60000, 'at', now)
  redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / rate))
end
return 1
`;

// A positive heartbeat registration selects the larger rate budget only.
// The receiver still resolves the registration and signature on every delivery.
const HEARTBEAT = `
if tonumber(ARGV[1]) > 0 then
  redis.call('SET',KEYS[1],'1','PX',ARGV[1])
  return 1
end
return redis.call('EXISTS',KEYS[1])
`;

const DEADLINE_MS = 1000;
function ratePrefix(kind: string, scope: string) {
	return `bitovp:rate:v1:${kind}:${scope}:`;
}
function redisKey(kind: string, scope: string, key: string) {
	const digest = createHash("sha256").update(key).digest("hex");
	return ratePrefix(kind, scope) + digest;
}

function connect(url: string) {
	const client = new Redis(url, {
		lazyConnect: true,
		enableOfflineQueue: false,
		connectTimeout: DEADLINE_MS,
		commandTimeout: DEADLINE_MS,
		maxRetriesPerRequest: 0,
		retryStrategy: () => null,
		autoResendUnfulfilledCommands: false,
	});
	client.on("error", () => {});
	return { client, ready: client.connect() };
}

export function createRedisRateStore(url: () => string | undefined) {
	let connection: ReturnType<typeof connect> | undefined;
	let retryAt = 0;
	async function evaluate(script: string, key: string, ...args: number[]) {
		if (Date.now() < retryAt) return null;
		let active: typeof connection;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!connection || connection.client.status === "end") {
				const endpoint = url();
				if (!endpoint)
					throw new Error("Redis is required for shared rate limits");
				connection = connect(endpoint);
			}
			active = connection;
			const { client, ready } = active;
			const response = await Promise.race([
				ready.then(() => client.eval(script, 1, key, ...args)),
				new Promise<never>((_, reject) => {
					timeout = setTimeout(
						() => reject(new Error("Rate limit timeout")),
						DEADLINE_MS,
					);
				}),
			]);
			if (response !== 0 && response !== 1)
				throw new Error("Invalid rate limit response");
			return response === 1;
		} catch {
			if (connection === active) {
				connection?.client.disconnect();
				connection = undefined;
				retryAt = Date.now() + DEADLINE_MS;
				console.warn(
					"[rate-limit] Redis unavailable, denying limited requests until retry",
				);
			}
			return null;
		} finally {
			clearTimeout(timeout);
		}
	}
	return {
		// Run the real debit script in both login namespaces. Production
		// keys end in a SHA-256 digest, so neither reserved key can debit
		// a user. Each expires in one second, even with many Web replicas.
		async loginReady() {
			const results = await Promise.all(
				Object.values(LOGIN_RATE_SCOPES).map((scope) =>
					evaluate(
						BUCKET,
						`${ratePrefix("bucket", scope)}ready`,
						1_000_000,
						60_000_000,
						1,
					),
				),
			);
			return results.every((result) => result === true);
		},
		window: (scope: string, key: string, limit: number, windowMs: number) =>
			evaluate(WINDOW, redisKey("window", scope, key), limit, windowMs),
		bucket: (
			scope: string,
			key: string,
			capacity: number,
			rate: number,
			consume: boolean,
		) =>
			evaluate(
				BUCKET,
				redisKey("bucket", scope, key),
				capacity,
				rate,
				consume ? 1 : 0,
			),
		heartbeat: (key: string, ttlMs = 0) =>
			evaluate(HEARTBEAT, redisKey("registration", "hb", key), ttlMs),
		close() {
			connection?.client.disconnect();
			connection = undefined;
		},
	};
}

export type RateStore = ReturnType<typeof createRedisRateStore>;
export const redisRateStore = createRedisRateStore(() => process.env.REDIS_URL);
