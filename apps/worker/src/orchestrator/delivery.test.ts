import { watchDeliveryId } from "@bitovp/core";
import { type AppPrismaClient, autoTriggerKey } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { admitInactiveOrganization } from "../tenant/admission";
import { resolveDelivery } from "./delivery";
import { failOrchestratorDelivery } from "./failed-delivery";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";

const id = "00000000-0000-4000-8000-0000000000aa";
const report = "00000000-0000-4000-8000-0000000000bb";
const watch = {
	createdBy: "worker:watch-sweep",
	status: "QUEUED" as const,
	queueGeneration: 1,
	watchHandoff: "RETRY",
	qcOverriddenAt: null,
	attemptClaimedAt: null,
	watchedObjects: [],
};
const job = (generation: number) => ({
	id: watchDeliveryId(id, generation),
	data: { encodingJobId: id, queueGeneration: generation },
});
function fixture(row: Parameters<typeof resolveDelivery>[0] = watch) {
	const findUnique = vi.fn(async () => ({ ...row }));
	const updateMany = vi.fn().mockResolvedValue({ count: 1 });
	const prisma = {
		encodingJob: { findUnique, findFirst: vi.fn(async () => null), updateMany },
	} as unknown as AppPrismaClient;
	const deps = { prisma, revealBitmovinAccount: vi.fn(), makeSdk: vi.fn() };
	return { deps, findUnique, updateMany };
}

describe("Watch Folder failed delivery", () => {
	it.each([
		job(0),
		job(2),
		{ id, data: { encodingJobId: id } },
		{ id, data: job(1).data },
		{ id: job(1).id, data: job(0).data },
		{ id: job(1).id, data: { encodingJobId: id } },
		{ id: undefined, data: job(1).data },
	])("rejects an obsolete or unbound attempt $id", async (delivery) => {
		const { deps, updateMany } = fixture();
		await failOrchestratorDelivery(deps, delivery, "late callback");
		expect(updateMany).not.toHaveBeenCalled();
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it.each([
		0, 1,
	])("survives a retry committed between the generation %i read and the failed write", async (generation) => {
		const row = {
			...watch,
			queueGeneration: generation,
			watchHandoff: generation ? "RETRY" : null,
		};
		const { deps, findUnique, updateMany } = fixture(row);
		updateMany.mockImplementationOnce(async ({ where }) => {
			row.queueGeneration++;
			row.watchHandoff = "RETRY";
			return { count: where.queueGeneration === row.queueGeneration ? 1 : 0 };
		});
		await failOrchestratorDelivery(deps, job(generation), "late callback");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					id,
					queueGeneration: generation,
					watchHandoff: generation ? "RETRY" : null,
				}),
			}),
		);
		// No remote-stop lookup or fallback File QC claim on the new generation.
		expect(findUnique).toHaveBeenCalledOnce();
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("releases an unclaimed retry with the exact delivery marker", async () => {
		const { deps, updateMany } = fixture();
		await failOrchestratorDelivery(deps, job(1), "lost delivery");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				id,
				queueGeneration: 1,
				watchHandoff: "RETRY",
				status: "QUEUED",
				attemptClaimedAt: null,
				fileQcPublicationPhase: null,
				NOT: roleManifestStopPendingWhere,
			}),
			data: {
				status: "ERROR",
				watchHandoff: null,
				error: "lost delivery",
				attemptClaimedAt: null,
			},
		});
	});
	it.each([
		"failed",
		"inactive",
	])("returns an unclaimed QC override to QC_FAILED on %s admission", async (mode) => {
		const { deps, updateMany } = fixture({
			...watch,
			watchHandoff: "QC_OVERRIDE",
			qcOverriddenAt: new Date(),
		});
		if (mode === "failed")
			await failOrchestratorDelivery(deps, job(1), "lost override");
		else
			await expect(
				admitInactiveOrganization(
					deps.prisma,
					"orchestrator",
					job(1).data,
					job(1),
				),
			).resolves.toBe(false);
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				id,
				queueGeneration: 1,
				watchHandoff: "QC_OVERRIDE",
				status: "QUEUED",
				attemptClaimedAt: null,
			}),
			data: expect.objectContaining({
				status: "QC_FAILED",
				watchHandoff: null,
				qcOverriddenAt: null,
				attemptClaimedAt: null,
			}),
		});
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("preserves the lease exclusion after a running consumer cleared the handoff", async () => {
		const { deps, updateMany } = fixture({
			...watch,
			status: "RUNNING",
			watchHandoff: null,
			attemptClaimedAt: new Date(),
		});
		updateMany.mockResolvedValueOnce({ count: 0 });
		await failOrchestratorDelivery(deps, job(1), "delayed failure");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					queueGeneration: 1,
					watchHandoff: null,
					OR: [
						{ attemptClaimedAt: null },
						{ attemptClaimedAt: { lt: expect.any(Date) } },
					],
				}),
			}),
		);
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("prevents inactive-tenant rejection of stale work from failing a new override", async () => {
		const { deps, updateMany } = fixture({
			...watch,
			watchHandoff: "QC_OVERRIDE",
		});
		await expect(
			admitInactiveOrganization(
				deps.prisma,
				"orchestrator",
				job(0).data,
				job(0),
			),
		).resolves.toBe(false);
		expect(updateMany).not.toHaveBeenCalled();
	});
});

describe("Watch Folder continuation ownership", () => {
	const wake = { encodingJobId: id };
	const parked = {
		...watch,
		status: "AWAITING_QC" as const,
		watchHandoff: null,
	};
	it("binds an unversioned QC continuation to this job's exact terminal automatic assessment", () => {
		const delivery = resolveDelivery(
			parked,
			wake,
			`${id}-resume-post-qc-${report}`,
		);
		expect(delivery?.where).toEqual({
			queueGeneration: 1,
			watchHandoff: null,
			status: "AWAITING_QC",
			qcOverriddenAt: null,
			vmafJobs: {
				some: {
					id: report,
					mode: "VOD",
					triggerKey: autoTriggerKey(id),
					status: { in: ["FINISHED", "ERROR"] },
				},
			},
		});
		expect(
			resolveDelivery(watch, wake, `${id}-resume-post-qc-${report}`),
		).toBeNull();
		expect(resolveDelivery(parked, wake, `${id}-resume-post-qc-`)).toBeNull();
	});
	it("only permits manifest recovery against the saved stop, never a generic failure", async () => {
		const queueId = `${id}-manifest-stop`;
		const row = { ...parked, status: "RUNNING" as const };
		expect(resolveDelivery(row, wake, queueId)?.where).toEqual({
			queueGeneration: 1,
			watchHandoff: null,
			AND: [roleManifestStopPendingWhere],
		});
		const { deps, updateMany } = fixture(row);
		await failOrchestratorDelivery(
			deps,
			{ id: queueId, data: wake },
			"stalled stop",
		);
		expect(updateMany).not.toHaveBeenCalled();
	});
	it.each([
		{ createdBy: "worker:watch" },
		{ createdBy: null, watchedObjects: [{ id: report }] },
	])("requires a generation for all Watch creators and linked receipts", (fields) => {
		expect(
			resolveDelivery({ ...watch, ...fields, watchHandoff: null }, wake, id),
		).toBeNull();
	});
	it.each([
		id,
		`${id}-retry-123`,
		`${id}-qc-override-123`,
		`${id}-resume-post-qc-${report}`,
		`${id}-file-qc-delivery`,
	])("preserves ordinary VOD producer %s", (queueId) => {
		expect(
			resolveDelivery(
				{ ...watch, createdBy: null, watchHandoff: null },
				wake,
				queueId,
			),
		).toEqual({ where: {}, consume: {} });
	});
});
