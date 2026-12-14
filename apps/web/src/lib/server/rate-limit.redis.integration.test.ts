import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createFixedWindowLimiter,
	createHeartbeatLookup,
	createTokenBucketLimiter,
} from "./rate-limit";
import { createRedisRateStore } from "./redis-rate-limit";

const redisUrl = process.env.RATE_LIMIT_TEST_REDIS_URL;
describe.runIf(Boolean(redisUrl))("Shared Web rate budgets", () => {
	const a = createRedisRateStore(() => redisUrl);
	const b = createRedisRateStore(() => redisUrl);
	let inspector: Redis;
	beforeAll(async () => {
		if (redisUrl !== "redis://127.0.0.1:16386")
			throw new Error("Use the isolated rate-limit Redis fixture");
		inspector = new Redis(redisUrl, { maxRetriesPerRequest: 0 });
		await inspector.ping();
	});
	afterAll(() => {
		a.close();
		b.close();
		inspector?.disconnect();
	});
	it("shares the exact window count across concurrent clients without exposing raw keys", async () => {
		const scope = randomUUID();
		const options = { scope, limit: 5, windowMs: 60_000 };
		const first = createFixedWindowLimiter(options, a);
		const second = createFixedWindowLimiter(options, b);
		const key = "192.0.2.123";
		const granted = await Promise.all(
			Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).check(key)),
		);
		expect(granted.filter(Boolean)).toHaveLength(5);
		expect(granted).not.toContain(null);
		expect((await second.refusal(key))?.status).toBe(429);
		const [stored] = await inspector.keys(`bitovp:rate:v1:window:${scope}:*`);
		if (!stored) throw new Error("Missing shared budget");
		expect(stored).not.toContain(key);
		expect(await inspector.pttl(stored)).toBeGreaterThan(0);
		expect(await second.refusal("different")).toBeNull();
		expect(
			await createFixedWindowLimiter(
				{ ...options, scope: randomUUID() },
				b,
			).check(key),
		).toBe(true);
		await inspector.pexpire(stored, 1);
		await delay(20);
		expect(await first.check(key)).toBe(true);
	});
	it("keeps three waves of 160 registered heartbeats out of the general budget across alternating replicas", async () => {
		const org = randomUUID();
		const client = randomUUID();
		const tokens = Array.from({ length: 160 }, () => randomUUID());
		const first = createHeartbeatLookup(a);
		const second = createHeartbeatLookup(b);
		const registered = vi.fn(async () => true);
		for (const receive of [first, second, first]) {
			const admissions = await Promise.all(
				tokens.map(async (hash) => {
					if (await receive.preflight(client)) return false;
					return receive.known(org, hash, registered);
				}),
			);
			expect(admissions.every((value) => value === true)).toBe(true);
		}
		expect(registered).toHaveBeenCalledTimes(160);
		// The same installation-wide preflight bounds discovery even when
		// all probes are unknown and alternate between replicas.
		for (let batch = 0; batch < 7; batch++) {
			const lookup = batch % 2 ? first : second;
			const remaining = await Promise.all(
				Array.from({ length: 120 }, () => lookup.preflight(client)),
			);
			expect(remaining.every((value) => value === null)).toBe(true);
		}
		expect((await first.preflight(client))?.status).toBe(429);
		expect((await second.preflight(client))?.status).toBe(429);
		const hash = tokens[0];
		if (!hash) throw new Error("Missing fixture");
		const missing = vi.fn(async () => false);
		expect(await second.known(randomUUID(), hash, missing)).toBe(false);
		expect(missing).toHaveBeenCalledOnce();
		const entries = await inspector.keys("bitovp:rate:v1:registration:hb:*");
		const key = entries[0];
		if (!key) throw new Error("Missing registration admission");
		expect(key).not.toContain(org);
		expect(key).not.toContain(hash);
		expect(await inspector.pttl(key)).toBeGreaterThan(40_000);
	});
	it("uses the server clock for refill, keeps peek read-only, and charges each failure once", async () => {
		const scope = randomUUID();
		const options = { scope, capacity: 3, refillPerMinute: 4 };
		const first = createTokenBucketLimiter(options, a);
		const second = createTokenBucketLimiter(options, b);
		expect(await first.peek("all")).toBe(true);
		expect(
			await inspector.keys(`bitovp:rate:v1:bucket:${scope}:*`),
		).toHaveLength(0);
		const granted = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				(i % 2 ? first : second).take("all"),
			),
		);
		expect(granted.filter(Boolean)).toHaveLength(3);
		expect(await second.peek("all")).toBe(false);
		const [stored] = await inspector.keys(`bitovp:rate:v1:bucket:${scope}:*`);
		if (!stored) throw new Error("Missing shared budget");
		expect(await inspector.pttl(stored)).toBeGreaterThan(0);
		await inspector.hincrby(stored, "at", -15_100);
		expect(await second.peek("all")).toBe(true);
		expect(await first.take("all")).toBe(true);
		expect(await second.peek("all")).toBe(false);
	});
	it("denies on unavailable storage, then retries against the original budget", async () => {
		const options = { scope: randomUUID(), limit: 1, windowMs: 60_000 };
		expect(await createFixedWindowLimiter(options, a).check("test")).toBe(true);
		let url: string | undefined;
		const unavailable = createRedisRateStore(() => url);
		const third = createFixedWindowLimiter(options, unavailable);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect((await third.refusal("test"))?.status).toBe(503);
			url = redisUrl;
			expect((await third.refusal("test"))?.status).toBe(503);
			await delay(1050);
			expect((await third.refusal("test"))?.status).toBe(429);
			// Queue access and a successful connection alone do not imply
			// that the Web service can account for login failures.
			const name = randomUUID();
			const password = randomUUID();
			const restricted = createRedisRateStore(
				() => `redis://${name}:${password}@127.0.0.1:16386`,
			);
			try {
				await inspector.acl(
					"SETUSER",
					name,
					"on",
					`>${password}`,
					"+@connection",
					"+info",
					"+eval",
					"+time",
					"+hmget",
					"+hset",
					"+pexpire",
					"~bull:*",
					"~bitovp:rate:v1:bucket:auth-login-failureBudget:*",
				);
				expect(await restricted.loginReady()).toBe(false);
				await inspector.acl(
					"SETUSER",
					name,
					"~bitovp:rate:v1:bucket:auth-login-perKeyFailures:*",
				);
				await delay(1050);
				expect(await restricted.loginReady()).toBe(true);
				for (const scope of [
					"auth-login-failureBudget",
					"auth-login-perKeyFailures",
				]) {
					const probe = `bitovp:rate:v1:bucket:${scope}:ready`;
					expect(
						await inspector.keys(`bitovp:rate:v1:bucket:${scope}:*`),
					).toEqual([probe]);
					expect(await inspector.pttl(probe)).toBeGreaterThan(0);
				}
			} finally {
				restricted.close();
				await inspector.acl("DELUSER", name);
			}
		} finally {
			unavailable.close();
			warn.mockRestore();
		}
	});
});
