import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createInspectionPrune } from "../../../apps/worker/src/inspect/prune.ts";

test("inspection cleanup and retry agree with Lean at the retention boundary", async (t) => {
	const traces = JSON.parse(
		execFileSync(
			"lean",
			["-DwarningAsError=true", "--run", "InspectionRetention.lean"],
			{
				cwd: new URL(".", import.meta.url),
				encoding: "utf8",
			},
		),
	);
	assert.equal(traces.length, 40);
	const timeout = new Error("lock timeout");
	for (const { days, rows, attempts } of traces) {
		let current = attempts[0];
		let stored = rows;
		let transactions = 0;
		let deletes = 0;
		const prune = createInspectionPrune({
			retentionDays: days ?? undefined,
			now: () => new Date(current.nowMs).toISOString(),
			prisma: {
				async $transaction(run, options) {
					transactions++;
					const { cutoffMs, ...budget } = current.plan;
					assert.deepEqual(options, budget);
					return run({
						storageInspection: {
							async deleteMany(query) {
								deletes++;
								const lt = new Date(cutoffMs);
								assert.deepEqual(query, { where: { createdAt: { lt } } });
								if (current.locked) throw timeout;
								const before = stored.length;
								const cutoff = query.where.createdAt.lt.getTime();
								stored = stored.filter((ms) => ms >= cutoff);
								return { count: before - stored.length };
							},
						},
					});
				},
			},
		});
		assert.equal(attempts.length, 3);
		for (current of attempts) {
			transactions = 0;
			deletes = 0;
			if (current.deleted === null)
				await assert.rejects(prune(), (error) => error === timeout);
			else assert.equal(await prune(), current.deleted);
			assert.equal(transactions, current.plan ? 1 : 0);
			assert.equal(deletes, transactions);
			assert.deepEqual(stored, current.remaining);
		}
	}
	t.diagnostic(
		`${traces.length} Lean traces with a blocked sweep, retry and advancing cutoff`,
	);
});
