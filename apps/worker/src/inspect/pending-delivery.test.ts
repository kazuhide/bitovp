import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { runInOrganization } from "../tenant/scope";
import { createPendingDeliverySweep } from "./pending-delivery";

const org = "11111111-1111-4111-8111-111111111111";
function harness(kind: "STORAGE" | "SLATE" | "LIVE_VMAF" = "SLATE") {
	const row = {
		id: "inspection",
		handoffKind: kind,
		createdAt: new Date(0),
		handoffGeneration: 3,
		handoffMissingSince: null as Date | null,
	};
	const rows = [row];
	const findMany = vi.fn(async (_args: unknown) => rows);
	const findUnique = vi.fn(async () => ({ status: "RUNNING" }));
	const updateMany = vi.fn(
		async ({ data }: { data: { handoffMissingSince?: Date | null } }) => {
			row.handoffMissingSince = data.handoffMissingSince ?? null;
			row.handoffGeneration++;
			return { count: 1 };
		},
	);
	const delegate = { findMany, updateMany, findUnique };
	const prisma = {
		storageInspection: delegate,
		vmafJob: delegate,
	} as unknown as AppPrismaClient;
	const name = kind === "LIVE_VMAF" ? "vmaf-runner" : "storage-inspect";
	const getJobForRecovery = vi.fn();
	const queue = { name, getJobForRecovery };
	let time = 150_000;
	const deps = {
		prisma,
		queue,
		live: kind === "LIVE_VMAF",
		clock: async () => new Date(time),
	};
	const sweep = createPendingDeliverySweep(deps);
	const run = (at: number, enforce = true) =>
		runInOrganization(org, () => {
			time = at;
			return sweep(enforce);
		});
	return {
		run,
		rows,
		row,
		findMany,
		updateMany,
		findUnique,
		getJobForRecovery,
		deps,
	};
}
describe("unclaimed deliveries", () => {
	it.each([
		"STORAGE",
		"SLATE",
		"LIVE_VMAF",
	] as const)("retires %s only after two observations 30 seconds apart", async (kind) => {
		const h = harness(kind);
		await h.run(150_000);
		expect(h.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					organizationId: org,
					status: "PENDING",
					createdAt: { lt: new Date(30_000) },
					...(kind === "LIVE_VMAF" ? { mode: "LIVE" } : {}),
				}),
				take: 100,
			}),
		);
		expect(h.row.handoffMissingSince).toEqual(new Date(150_000));
		await h.run(179_999);
		expect(h.updateMany).toHaveBeenCalledTimes(1);
		await h.run(180_000);
		expect(h.updateMany).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					organizationId: org,
					id: h.row.id,
					status: "PENDING",
					handoffKind: kind,
					handoffGeneration: 4,
					handoffMissingSince: new Date(150_000),
				}),
				data: expect.objectContaining({
					status: "ERROR",
					handoffFailure: "QUEUE_DELIVERY_FAILED",
					handoffGeneration: { increment: 1 },
				}),
			}),
		);
	});
	it.each([
		"active",
		"waiting",
		"delayed",
		"waiting-children",
		"unknown",
		"foreign",
		"offline",
		"wrong-id",
		"wrong-name",
	])("breaks the streak for %s", async (state) => {
		const h = harness();
		await h.run(150_000);
		if (state === "foreign" || state === "offline")
			h.getJobForRecovery.mockRejectedValueOnce(new Error(state));
		else
			h.getJobForRecovery.mockResolvedValueOnce({
				id: h.row.id,
				name: state === "wrong-name" ? "other" : "storage-inspect",
				data: {
					storageInspectionId: state === "wrong-id" ? "other" : h.row.id,
				},
				getState: async () => (state.startsWith("wrong") ? "failed" : state),
			});
		await h.run(190_000);
		expect(h.row.handoffMissingSince).toBeNull();
		await h.run(230_000);
		expect(h.row.handoffMissingSince).toEqual(new Date(230_000));
		expect(
			h.updateMany.mock.calls.every(([{ data }]) => !("status" in data)),
		).toBe(true);
	});
	it("bounds a stalled Redis read and clears each prior observation on the affected page", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.rows.push({ ...h.row, id: "next" });
			for (const row of h.rows) row.handoffMissingSince = new Date(120_000);
			h.getJobForRecovery.mockImplementation(() => new Promise(() => {}));
			const sweep = h.run(190_000);
			await vi.advanceTimersByTimeAsync(2500);
			expect(h.updateMany).toHaveBeenCalledTimes(2);
			expect(await sweep).toMatchObject({ unavailable: 2, retired: 0 });
			expect(h.getJobForRecovery).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
	it("requires the LIVE consumer to still own the queue when retiring", async () => {
		const h = harness("LIVE_VMAF");
		await h.run(150_000);
		const sweep = createPendingDeliverySweep({
			...h.deps,
			owns: async () => false,
			clock: async () => new Date(190_000),
		});
		await runInOrganization(org, () => sweep(true));
		expect(h.updateMany).toHaveBeenCalledTimes(1);
	});
	it("re-reads a lost claim, never overriding a worker", async () => {
		const h = harness("LIVE_VMAF");
		h.getJobForRecovery.mockResolvedValue({
			id: h.row.id,
			name: "vmaf",
			data: { vmafJobId: h.row.id },
			getState: async () => "failed",
		});
		await h.run(150_000);
		h.updateMany.mockResolvedValueOnce({ count: 0 });
		expect(await h.run(180_000)).toMatchObject({ races: 1, retired: 0 });
		expect(h.findUnique).toHaveBeenCalledTimes(1);
	});
	it("refuses a different queue and observes without writing across pages", async () => {
		const h = harness();
		expect(() =>
			createPendingDeliverySweep({ ...h.deps, live: true }),
		).toThrow();
		for (let i = 1; i <= 99; i++) h.rows.push({ ...h.row, id: String(i) });
		await h.run(150_000, false);
		await h.run(190_000, false);
		expect(h.findMany).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: { gt: "99" } }),
			}),
		);
		expect(h.updateMany).not.toHaveBeenCalled();
	});
});
