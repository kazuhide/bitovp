import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { currentDispatchStart } from "./dispatch";
import { requireOrganizationId } from "./scope";

// A liveness optimization only. Database claims, job IDs and effect fences
// still own correctness after a pause, failover or lost Redis connection.
const LEASE_MS = 30_000;
const extend = `
if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE',KEYS[1],ARGV[2])
`;
const finish = `
if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[2]) <= 0 then return redis.call('DEL',KEYS[1]) end
redis.call('SET',KEYS[1],'idle','PX',ARGV[2])
return 1
`;

// Only periodic work whose inputs and effects are shared across hosts belongs
// here. Never elect one worker to do another worker's filesystem cleanup.
export function createSweepCoordinator(
	redis: {
		set(
			key: string,
			owner: string,
			unit: "PX",
			ttl: number,
			condition: "NX",
		): Promise<unknown>;
		eval(
			script: string,
			count: number,
			key: string,
			owner: string,
			ms: number,
		): Promise<unknown>;
	},
	stopping: () => boolean,
) {
	const running = new Set<string>();
	return function coordinated(
		name: string,
		intervalMs: number,
		work: () => Promise<unknown>,
	) {
		return async () => {
			const key = `bitovp:sweep:v1:${requireOrganizationId()}:${name}`;
			if (stopping() || running.has(key)) return;
			running.add(key);
			const owner = randomUUID();
			const started = currentDispatchStart() ?? performance.now();
			try {
				if ((await redis.set(key, owner, "PX", LEASE_MS, "NX")) !== "OK")
					return;
				let extending = false;
				const renewal = setInterval(async () => {
					if (extending) return;
					extending = true;
					try {
						if ((await redis.eval(extend, 1, key, owner, LEASE_MS)) !== 1) {
							clearInterval(renewal);
							console.warn("[sweep] coordination expired", name);
						}
					} catch {
						console.warn("[sweep] coordination renewal unavailable", name);
					} finally {
						extending = false;
					}
				}, LEASE_MS / 3);
				renewal.unref();
				let completed = false;
				try {
					if (stopping()) return;
					await work();
					completed = true;
				} finally {
					clearInterval(renewal);
					// Hold through the scheduled dispatch interval, including time on
					// prior tenants. A faster next pass must still admit later tenants.
					// Leave modest timer jitter at the next tick.
					const remaining = completed
						? Math.max(
								0,
								Math.floor(
									intervalMs -
										Math.min(intervalMs / 10, 1000) -
										(performance.now() - started),
								),
							)
						: 0;
					await redis.eval(finish, 1, key, owner, remaining);
				}
			} finally {
				running.delete(key);
			}
		};
	};
}

export function createSweepConnection(url: string) {
	const redis = new Redis(url, {
		enableOfflineQueue: false,
		connectTimeout: 1000,
		commandTimeout: 1000,
		maxRetriesPerRequest: 0,
		autoResendUnfulfilledCommands: false,
	});
	redis.on("error", () => {});
	return redis;
}
