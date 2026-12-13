import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runInOrganization } from "./scope";
import { createSweepCoordinator } from "./sweep-coordinator";

afterEach(() => {
	vi.useRealTimers();
});

it("skips work when Redis is unavailable or shutdown happens during admission", async () => {
	const work = vi.fn(async () => {});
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
	const second = vi.fn(async () => {});
	await runInOrganization(
		org,
		coordinate("fixture", 10_000, async () => {
			await vi.advanceTimersByTimeAsync(20_000);
			await runInOrganization(org, coordinate("fixture", 10_000, second));
			expect(redis.set).toHaveBeenCalledTimes(1);
			expect(second).not.toHaveBeenCalled();
		}),
	);
	expect(redis.eval).toHaveBeenCalledTimes(3);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(redis.eval).toHaveBeenCalledTimes(3);
});

it("keeps host-specific VMAF permissions and probe STOP recovery independent of Redis admission", () => {
	const entry = readFileSync(join(__dirname, "../index.ts"), "utf8");
	expect(entry).toMatch(
		/const cloudReconcile = \(\) =>\s*vmafRuntime\s*\.reconcileCloud\(\)/,
	);
	expect(entry).toContain("setTenantInterval(cloudReconcile, 30_000)");
	expect(entry).toMatch(
		/setTenantInterval\(\s*\(\) =>\s*sweepAbandonedProbes\(new Date\(\)\)/,
	);
	expect(entry).not.toMatch(/coordinate\(\s*"(cloud-vmaf|abandoned-probes)"/);
});
