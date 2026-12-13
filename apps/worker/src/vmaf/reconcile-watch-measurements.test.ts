import { type AppPrismaClient, autoTriggerKey } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import type { RecoveryLookup } from "../tenant/queue";
import {
	createWatchMeasurementRecovery,
	INTERRUPTED_WATCH_REPORT,
	MISSING_WATCH_REPORT,
	WATCH_MEASUREMENT_GRACE_MS,
} from "./reconcile-watch-measurements";

const now = new Date("2026-12-14T12:00:00Z");
const lt = new Date(now.getTime() - WATCH_MEASUREMENT_GRACE_MS);
const id = "00000000-0000-4000-8000-000000000011";
const key = autoTriggerKey(id);
const report = {
	id: "00000000-0000-4000-8000-000000000022",
	status: "PENDING",
	triggerKey: key,
	updatedAt: new Date(100),
};
const parent = {
	id,
	queueGeneration: 4,
	status: "AWAITING_QC",
	updatedAt: new Date(10),
};
const expectedOwner = {
	...parent,
	watchHandoff: null,
	watchContinuationId: null,
	attemptClaimedAt: null,
	qcOverriddenAt: null,
	fileQcPublicationPhase: null,
};

function setup(
	state: string,
	reports: (typeof report)[] = [report],
	status = "AWAITING_QC",
) {
	const job = {
		id: report.id,
		name: "vmaf",
		data: { vmafJobId: report.id },
		getState: vi.fn(async () => state),
	};
	const queue = {
		getJobForRecovery: vi.fn(async () =>
			state === "missing" ? undefined : job,
		),
	};
	const lock = vi.fn();
	const updateParent = vi.fn(async () => ({ count: 1 }));
	const updateReport = vi.fn(async () => ({ count: 1 }));
	const findMany = vi.fn(async () => [
		{ ...parent, status, vmafJobs: reports },
	]);
	const tx = {
		$queryRaw: lock,
		encodingJob: { findMany, updateMany: updateParent },
		vmafJob: { updateMany: updateReport },
	};
	const prisma = {
		...tx,
		$transaction: vi.fn(async (run: (db: typeof tx) => Promise<void>) =>
			run(tx),
		),
	};
	const recover = createWatchMeasurementRecovery(
		prisma as unknown as AppPrismaClient,
		queue as unknown as RecoveryLookup,
	);
	return {
		job,
		queue,
		lock,
		updateParent,
		updateReport,
		findMany,
		prisma,
		recover,
	};
}

describe("Watch measurement handoff recovery", () => {
	it("uses a bounded scan over old, unleased Watch jobs and rechecks a missing report under the creator's lock", async () => {
		const t = setup("missing", []);
		await t.recover(now);
		expect(t.findMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					updatedAt: { lt },
					watchHandoff: null,
					attemptClaimedAt: null,
					watchContinuationId: null,
					OR: [
						{ createdBy: { in: ["worker:watch-sweep", "worker:watch"] } },
						{ watchedObjects: { some: {} } },
					],
					AND: [
						{
							OR: [
								{
									status: "AWAITING_QC",
									queueGeneration: { gt: 0 },
									qcOverriddenAt: null,
								},
								expect.objectContaining({
									vmafJobs: {
										some: { mode: "VOD", status: "PENDING", updatedAt: { lt } },
									},
								}),
							],
						},
					],
				}),
				orderBy: { id: "asc" },
				take: 100,
			}),
		);
		expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
		});
		expect(t.lock).toHaveBeenCalledBefore(t.updateParent);
		expect(t.updateParent).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				...expectedOwner,
				vmafJobs: { none: { mode: "VOD", triggerKey: key } },
			}),
			data: { status: "ERROR", error: MISSING_WATCH_REPORT },
		});
		expect(t.updateReport).not.toHaveBeenCalled();
		expect(t.queue.getJobForRecovery).not.toHaveBeenCalled();
	});
	it.each([
		"missing",
		"completed",
		"failed",
	])("retires only the exact orphan PENDING delivery when queue state is %s", async (state) => {
		const t = setup(state);
		await t.recover(now);
		expect(t.updateParent).not.toHaveBeenCalled();
		expect(t.queue.getJobForRecovery).toHaveBeenCalledExactlyOnceWith(
			report.id,
		);
		expect(t.lock).toHaveBeenCalledBefore(t.updateReport);
		expect(t.updateReport).toHaveBeenCalledExactlyOnceWith({
			where: {
				...report,
				mode: "VOD",
				encodingJobId: id,
				encodingJob: { is: expect.objectContaining(expectedOwner) },
			},
			data: { status: "ERROR", error: INTERRUPTED_WATCH_REPORT },
		});
	});
	it.each([
		"waiting",
		"active",
		"delayed",
		"waiting-children",
		"prioritized",
		"unknown",
		"future",
		"lookup-failed",
		"state-failed",
		"bad-id",
		"bad-name",
		"bad-payload",
	])("leaves %s queue evidence untouched", async (state) => {
		const t = setup(state);
		if (state === "lookup-failed")
			t.queue.getJobForRecovery.mockRejectedValueOnce(
				new Error("queue unavailable"),
			);
		if (state === "state-failed")
			t.job.getState.mockRejectedValueOnce(new Error("state unavailable"));
		if (state === "bad-id") t.job.id = "another";
		if (state === "bad-name") t.job.name = "another";
		if (state === "bad-payload") t.job.data.vmafJobId = "another";
		if (state.startsWith("bad-"))
			t.job.getState.mockResolvedValueOnce("completed");
		await t.recover(now);
		expect(t.updateParent).not.toHaveBeenCalled();
		expect(t.updateReport).not.toHaveBeenCalled();
	});
	it.each([
		"RUNNING",
		"FINISHED",
		"ERROR",
		"new",
	])("leaves %s report to its existing owner", async (status) => {
		const t = setup("missing", [
			{ ...report, ...(status === "new" ? { updatedAt: lt } : { status }) },
		]);
		await t.recover(now);
		expect(t.queue.getJobForRecovery).not.toHaveBeenCalled();
		expect(t.lock).not.toHaveBeenCalled();
	});
	it.each([
		key,
		`lab-manual:${id}:retry`,
	])("retires a stranded %s measurement without changing the FINISHED parent", async (triggerKey) => {
		const t = setup("missing", [{ ...report, triggerKey }], "FINISHED");
		await t.recover(now);
		expect(t.updateParent).not.toHaveBeenCalled();
		expect(t.updateReport).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					triggerKey,
					encodingJob: {
						is: expect.objectContaining({
							status: "FINISHED",
							queueGeneration: 4,
						}),
					},
				}),
			}),
		);
	});
	it("keeps scanning beyond the first page of live measurements", async () => {
		const t = setup("waiting");
		t.findMany.mockResolvedValueOnce(
			Array.from({ length: 100 }, (_, n) => ({
				...parent,
				status: "FINISHED",
				id: `entry-${n}`,
				vmafJobs: [report],
			})),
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
