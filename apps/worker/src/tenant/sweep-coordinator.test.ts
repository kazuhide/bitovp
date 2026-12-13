import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTenantDispatcher } from "./dispatch";
import { requireOrganizationId, runInOrganization } from "./scope";
import { createSweepCoordinator } from "./sweep-coordinator";

afterEach(() => {
	vi.useRealTimers();
});

it("skips work when Redis is unavailable or shutdown happens during admission", async () => {
	const work = vi.fn(async () => true);
	let stopped = false;
	const redis = {
		set: vi
			.fn()
			.mockRejectedValueOnce(new Error("offline"))
			.mockImplementationOnce(async () => {
				stopped = true;
				return "OK";
			}),
		eval: vi.fn(async () => 1),
	};
	const run = createSweepCoordinator(redis, () => stopped)(
		"fixture",
		10_000,
		work,
	);
	await expect(run()).rejects.toThrow(/Organization context/);
	await expect(runInOrganization(randomUUID(), run)).rejects.toThrow(/offline/);
	await runInOrganization(randomUUID(), run);
	expect(work).not.toHaveBeenCalled();
	expect(redis.eval).toHaveBeenCalledTimes(1);
});

it("renews only the current owner and drops same-process overlaps until it settles", async () => {
	vi.useFakeTimers();
	const redis = { set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) };
	const coordinate = createSweepCoordinator(redis, () => false);
	const org = randomUUID();
	const second = vi.fn(async () => true);
	await runInOrganization(
		org,
		coordinate("fixture", 10_000, async () => {
			await vi.advanceTimersByTimeAsync(20_000);
			await runInOrganization(org, coordinate("fixture", 10_000, second));
			expect(redis.set).toHaveBeenCalledTimes(1);
			expect(second).not.toHaveBeenCalled();
			return true;
		}),
	);
	expect(redis.eval).toHaveBeenCalledTimes(3);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(redis.eval).toHaveBeenCalledTimes(3);
});

it("admits later tenants on the next six-hour tick when earlier work gets faster", async () => {
	vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
	const orgs = [randomUUID(), randomUUID()];
	const dispatch = createTenantDispatcher({
		organization: { findMany: async () => orgs.map((id) => ({ id })) },
	});
	const expires = new Map<string, number>();
	const redis = {
		set: async (key: string) => {
			if ((expires.get(key) ?? 0) > performance.now()) return null;
			expires.set(key, Infinity);
			return "OK";
		},
		eval: async (
			script: string,
			_n: number,
			key: string,
			_owner: string,
			ms: number,
		) => {
			if (script.includes("'idle'")) expires.set(key, performance.now() + ms);
			return 1;
		},
	};
	const calls: string[] = [];
	const interval = 6 * 60 * 60_000;
	const tick = createSweepCoordinator(redis, () => false)(
		"usage",
		interval,
		async () => {
			const org = requireOrganizationId();
			calls.push(org);
			if (org === orgs[0])
				await vi.advanceTimersByTimeAsync(calls.length === 1 ? 30_000 : 2_000);
			return true;
		},
	);
	await dispatch(tick);
	// A staggered replica must still see both cooldowns before expiry.
	await vi.advanceTimersByTimeAsync(interval - 30_000 - 2_000);
	await dispatch(tick);
	expect(calls).toEqual(orgs);
	await vi.advanceTimersByTimeAsync(2_000);
	await dispatch(tick);
	expect(calls).toEqual([...orgs, ...orgs]);
});

it("reserves a full cooldown for explicit success, releasing failures and respecting short retries", async () => {
	vi.useFakeTimers();
	const expires = new Map<string, number>();
	const redis = {
		set: async (key: string) => {
			if ((expires.get(key) ?? 0) > performance.now()) return null;
			expires.set(key, Infinity);
			return "OK";
		},
		eval: async (
			script: string,
			_count: number,
			key: string,
			_owner: string,
			ms: number,
		) => {
			if (script.includes("'idle'")) expires.set(key, performance.now() + ms);
			return 1;
		},
	};
	const org = randomUUID();
	const first = createSweepCoordinator(redis, () => false);
	const second = createSweepCoordinator(redis, () => false);
	const interval = 6 * 60 * 60_000;
	const work = vi.fn(async () => true);
	const run = second("usage", interval, work);
	await expect(
		runInOrganization(
			org,
			first("usage", interval, async () => {
				throw new Error("account query failed");
			}),
		),
	).rejects.toThrow("account query failed");
	const skipped = vi.fn(async () => false);
	await runInOrganization(org, first("usage", interval, skipped));
	expect(skipped).toHaveBeenCalledOnce();
	const partial = vi.fn(async () => ({ retryAfterMs: 300_000 }));
	await runInOrganization(org, first("usage", interval, partial));
	expect(partial).toHaveBeenCalledOnce();
	await runInOrganization(org, run);
	expect(work).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(300_000);
	await runInOrganization(org, run);
	expect(work).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(interval - 2_000);
	await runInOrganization(org, run);
	expect(work).toHaveBeenCalledOnce();
});

it("uses the bounded listing for POLL rules as well as SDK transport timeouts", () => {
	const entry = readFileSync(join(__dirname, "../index.ts"), "utf8");
	const watch = entry.slice(
		entry.indexOf("async function watchBrowser("),
		entry.indexOf("const watchWake ="),
	);
	expect(watch).toMatch(/\n\s*readTimeoutMs: 5_000,/);
	expect(watch).toMatch(/listPage: \(rule, cursor\) =>\s*listWatchPage\(/);
});

it("keeps host-specific VMAF permissions and probe STOP recovery independent of Redis admission", () => {
	const entry = readFileSync(join(__dirname, "../index.ts"), "utf8");
	expect(entry).toMatch(
		/const cloudReconcile = \(\) =>\s*vmafRuntime\s*\.reconcileCloud\(\)/,
	);
	expect(entry).toContain("setTenantInterval(cloudReconcile, 30_000)");
	expect(entry).toContain(
		"setTenantInterval(() => abandonedProbeLoop.run(), 60_000)",
	);
	expect(entry).toContain("drainTenantLoop(abandonedProbeLoop)");
	expect(entry).toMatch(
		/const abandonedProbeLoop = tenantService\(\(\) =>\s*createAbandonedProbeLoop\(prisma,/,
	);
	expect(entry).not.toMatch(/coordinate\(\s*"(cloud-vmaf|abandoned-probes)"/);
});
