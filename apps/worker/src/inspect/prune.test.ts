import type { AppPrismaClient } from "@bitovp/db";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	createInspectionPrune,
	INSPECTION_RETENTION_DAYS_DEFAULT,
} from "./prune";

/**
 * : the age prune that rides the heartbeat sweep. The rows hold
 * customer data, so the WINDOW is the contract — a wrong cutoff either
 * destroys history the future view needs or keeps customer records forever.
 */

const NOW = "2026-08-12T12:00:00.000Z";

function setup(retentionDays?: number) {
	const deleteMany = vi.fn(async () => ({ count: 3 }));
	const tx = { storageInspection: { deleteMany } };
	const transaction = vi.fn(
		async (run: (client: typeof tx) => Promise<unknown>) => run(tx),
	);
	const prisma = { $transaction: transaction } as unknown as AppPrismaClient;
	return {
		transaction,
		deleteMany,
		prune: createInspectionPrune({ prisma, retentionDays, now: () => NOW }),
	};
}

describe("inspection retention prune", () => {
	it("deletes rows older than the default 30-day window", async () => {
		const t = setup();
		await expect(t.prune()).resolves.toBe(3);
		const cutoff = new Date(
			new Date(NOW).getTime() -
				INSPECTION_RETENTION_DAYS_DEFAULT * 24 * 60 * 60 * 1000,
		);
		expect(t.deleteMany).toHaveBeenCalledWith({
			where: { createdAt: { lt: cutoff } },
		});
	});

	it("keeps the age window on retry and never treats a blocked prune as success", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 3650 }), async (days) => {
				const t = setup(days);
				const blocked = new Error("lock timeout");
				t.deleteMany.mockRejectedValueOnce(blocked);
				await expect(t.prune()).rejects.toBe(blocked);
				await expect(t.prune()).resolves.toBe(3);
				expect(t.transaction).toHaveBeenCalledTimes(2);
				expect(t.deleteMany).toHaveBeenCalledTimes(2);
				for (const n of [1, 2]) {
					expect(t.transaction).toHaveBeenNthCalledWith(
						n,
						expect.any(Function),
						{
							lockTimeoutMs: 250,
							statementTimeoutMs: 4_500,
						},
					);
					expect(t.deleteMany).toHaveBeenNthCalledWith(n, {
						where: {
							createdAt: { lt: new Date(Date.parse(NOW) - days * 86_400_000) },
						},
					});
				}
			}),
		);
	});

	it("a custom INSPECTION_RETENTION_DAYS moves the cutoff", async () => {
		const t = setup(7);
		await t.prune();
		const cutoff = new Date(new Date(NOW).getTime() - 7 * 24 * 60 * 60 * 1000);
		expect(t.deleteMany).toHaveBeenCalledWith({
			where: { createdAt: { lt: cutoff } },
		});
	});

	it("0 disables — customer opts out of pruning, nothing is deleted", async () => {
		const t = setup(0);
		await expect(t.prune()).resolves.toBe(0);
		expect(t.transaction).not.toHaveBeenCalled();
		expect(t.deleteMany).not.toHaveBeenCalled();
	});
});
