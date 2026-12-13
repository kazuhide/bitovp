import {
	type AppPrismaClient,
	autoTriggerKey,
	ENCODING_ATTEMPT_LEASE_MS,
} from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { qcContinuationJobId } from "../orchestrator/delivery-identity";
import { INTERRUPTED_WATCH_CONTINUATION } from "../orchestrator/failed-continuation";
import { roleManifestStopPendingWhere } from "../orchestrator/manifest-stop-recovery";
import type { RecoveryLookup } from "../tenant/queue";
import { createWatchContinuationRecovery } from "./reconcile-watch-continuations";

const now = new Date("2026-12-15T20:00:00Z");
const id = "00000000-0000-4000-8000-0000000000aa";
const report = "00000000-0000-4000-8000-0000000000bb";
const generation = 2;
const row = {
	id,
	watchContinuationId: report,
	queueGeneration: generation,
	attemptClaimedAt: new Date(10),
	updatedAt: new Date(20),
};
const queueId = qcContinuationJobId(id, report, generation);

function setup(state: string) {
	const job = {
		id: queueId,
		name: "orchestrate",
		data: { encodingJobId: id, queueGeneration: generation },
		getState: vi.fn(async () => state),
	};
	const findMany = vi.fn(async () => [row]);
	const updateMany = vi.fn(async () => ({ count: 1 }));
	const getJobForRecovery = vi.fn(async () =>
		state === "missing" ? undefined : job,
	);
	const recover = createWatchContinuationRecovery(
		{ encodingJob: { findMany, updateMany } } as unknown as AppPrismaClient,
		{ getJobForRecovery } as unknown as RecoveryLookup,
	);
	return { job, findMany, updateMany, getJobForRecovery, recover };
}

describe("stale RUNNING Watch continuation recovery", () => {
	it.each([
		"missing",
		"failed",
		"completed",
	])("releases only the expired owner of a %s queue job", async (state) => {
		const t = setup(state);
		await t.recover(now);
		const lt = new Date(now.getTime() - ENCODING_ATTEMPT_LEASE_MS);
		expect(t.findMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					status: "RUNNING",
					watchContinuationId: { not: null },
					NOT: roleManifestStopPendingWhere,
					attemptClaimedAt: { lt },
					updatedAt: { lt: new Date(now.getTime() - 60000) },
				}),
			}),
		);
		expect(t.getJobForRecovery).toHaveBeenCalledExactlyOnceWith(queueId);
		expect(t.updateMany).toHaveBeenCalledExactlyOnceWith({
			where: {
				...row,
				status: "RUNNING",
				watchHandoff: null,
				qcOverriddenAt: null,
				fileQcPublicationPhase: null,
				OR: [{ attemptClaimedAt: null }, { attemptClaimedAt: { lt } }],
				NOT: roleManifestStopPendingWhere,
				vmafJobs: {
					some: {
						id: report,
						mode: "VOD",
						triggerKey: autoTriggerKey(id),
						status: { in: ["FINISHED", "ERROR"] },
					},
				},
			},
			data: {
				status: "ERROR",
				attemptClaimedAt: null,
				watchContinuationId: null,
				error: INTERRUPTED_WATCH_CONTINUATION,
			},
		});
	});
	it.each([
		"waiting",
		"active",
		"delayed",
		"waiting-children",
		"prioritized",
		"unknown",
		"future-state",
		"unavailable",
		"probe-error",
	])("preserves %s queue state", async (state) => {
		const t = setup(state);
		if (state === "unavailable")
			t.getJobForRecovery.mockRejectedValueOnce(
				new Error("Tenant queue unavailable"),
			);
		if (state === "probe-error")
			t.job.getState.mockRejectedValueOnce(new Error("State uncertain"));
		await t.recover(now);
		expect(t.updateMany).not.toHaveBeenCalled();
	});
	it.each([
		"name",
		"encoding",
		"id",
		"generation",
	])("does not retire a job on %s mismatch", async (key) => {
		const t = setup("failed");
		if (key === "name") t.job.name = "vmaf";
		if (key === "encoding") t.job.data.encodingJobId = report;
		if (key === "id") t.job.id = qcContinuationJobId(id, report, 1);
		if (key === "generation") t.job.data.queueGeneration = 1;
		await t.recover(now);
		expect(t.job.getState).not.toHaveBeenCalled();
		expect(t.updateMany).not.toHaveBeenCalled();
	});
	it("reaches later jobs even if all earlier entries remain live", async () => {
		const t = setup("active");
		t.findMany.mockResolvedValueOnce(
			Array.from({ length: 100 }, (_, i) => ({ ...row, id: `entry-${i}` })),
		);
		await t.recover(now);
		await t.recover(now);
		await t.recover(now);
		expect(t.findMany).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				where: expect.objectContaining({ id: { gt: "entry-99" } }),
			}),
		);
		expect(t.findMany).toHaveBeenNthCalledWith(
			3,
			expect.objectContaining({
				where: expect.not.objectContaining({ id: expect.anything() }),
			}),
		);
	});
});
