import { ordinaryRecoveryId, watchDeliveryId } from "@bitovp/core";
import * as db from "@bitovp/db";
import { type AppPrismaClient, autoTriggerKey } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { admitInactiveOrganization } from "../tenant/admission";
import { resolveDelivery } from "./delivery";
import { manifestStopJobId, qcContinuationJobId } from "./delivery-identity";
import { INTERRUPTED_CONTINUATION } from "./failed-continuation";
import { failOrchestratorDelivery } from "./failed-delivery";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";

const id = "00000000-0000-4000-8000-0000000000aa";
const report = "00000000-0000-4000-8000-0000000000bb";
const watch = {
	createdBy: "worker:watch-sweep",
	status: "QUEUED" as const,
	queueGeneration: 1,
	watchHandoff: "RETRY",
	watchContinuationId: null,
	fileQcPublicationPhase: null,
	qcOverriddenAt: null,
	attemptClaimedAt: null,
	watchSourceDetached: false,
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
	it("requires another explicit decision for a claimed override that never reached RUNNING", async () => {
		const claimed = {
			...watch,
			watchHandoff: null,
			attemptClaimedAt: new Date(2),
			qcOverriddenAt: new Date(1),
		};
		const { deps, updateMany } = fixture(claimed);
		await failOrchestratorDelivery(deps, job(1), "stalled");
		expect(updateMany).toHaveBeenCalledWith({
			where: expect.objectContaining({
				status: "QUEUED",
				queueGeneration: 1,
				watchHandoff: null,
				attemptClaimedAt: claimed.attemptClaimedAt,
				qcOverriddenAt: claimed.qcOverriddenAt,
				OR: [
					{ attemptClaimedAt: null },
					{ attemptClaimedAt: { lt: expect.any(Date) } },
				],
			}),
			data: expect.objectContaining({
				status: "QC_FAILED",
				attemptClaimedAt: null,
				qcOverriddenAt: null,
				watchHandoff: null,
			}),
		});
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("keeps the explicit RETRY rollback when a previous override stamp is present", async () => {
		const { deps, updateMany } = fixture({
			...watch,
			qcOverriddenAt: new Date(1),
		});
		await failOrchestratorDelivery(deps, job(1), "failed retry");
		expect(updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ status: "ERROR" }),
			}),
		);
		expect(updateMany.mock.calls[0]?.[0].data).not.toHaveProperty(
			"qcOverriddenAt",
		);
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
	const resume = (generation = 1, measurement = report) => ({
		id: qcContinuationJobId(id, measurement, {
			queueGeneration: generation,
			watch: true,
		}),
		data: { encodingJobId: id, queueGeneration: generation },
	});
	const running = {
		...parked,
		status: "RUNNING" as const,
		watchContinuationId: report,
		attemptClaimedAt: new Date(0),
	};
	const terminal = {
		some: {
			id: report,
			mode: "VOD",
			triggerKey: autoTriggerKey(id),
			status: { in: ["FINISHED", "ERROR"] },
		},
	};
	it("only claims the exact automatic report under the generation that parked it", () => {
		const current = resume();
		const delivery = resolveDelivery(parked, current.data, current.id);
		expect(delivery?.where).toEqual({
			queueGeneration: 1,
			watchSourceDetached: false,
			watchHandoff: null,
			watchContinuationId: null,
			status: "AWAITING_QC",
			qcOverriddenAt: null,
			vmafJobs: terminal,
		});
		expect(resolveDelivery(watch, current.data, current.id)).toBeNull();
		expect(resolveDelivery(parked, job(1).data, job(1).id)).toBeNull();
		expect(
			resolveDelivery(
				parked,
				current.data,
				qcContinuationJobId(id, "", { queueGeneration: 1, watch: true }),
			),
		).toBeNull();
		expect(
			resolveDelivery(running, current.data, current.id)?.where,
		).toMatchObject({
			status: "RUNNING",
			watchContinuationId: report,
			vmafJobs: terminal,
		});
	});
	it("releases an exhausted RUNNING continuation under the exact lease, report, generation and stop guard", async () => {
		const { deps, updateMany } = fixture(running);
		await failOrchestratorDelivery(deps, resume(), "internal failure");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: {
				id,
				queueGeneration: 1,
				status: "RUNNING",
				watchHandoff: null,
				watchContinuationId: report,
				vmafJobs: terminal,
				qcOverriddenAt: null,
				fileQcPublicationPhase: null,
				attemptClaimedAt: running.attemptClaimedAt,
				OR: [
					{ attemptClaimedAt: null },
					{ attemptClaimedAt: { lt: expect.any(Date) } },
				],
				NOT: roleManifestStopPendingWhere,
			},
			data: {
				status: "ERROR",
				error: INTERRUPTED_CONTINUATION,
				attemptClaimedAt: null,
				watchContinuationId: null,
			},
		});
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it.each([
		{ id: qcContinuationJobId(id, report), data: wake },
		{ id: resume().id, data: wake },
		{ id: resume(2).id, data: resume().data },
		resume(2),
		resume(1, id),
		job(0),
		job(1),
	])("cannot claim or fail an unrelated RUNNING continuation using $id", async (entry) => {
		expect(resolveDelivery(running, entry.data, entry.id)).toBeNull();
		const { deps, updateMany } = fixture(running);
		await failOrchestratorDelivery(deps, entry, "delayed failure");
		expect(updateMany).not.toHaveBeenCalled();
	});
	it.each([
		parked,
		{ ...running, watchContinuationId: null },
		{ ...running, qcOverriddenAt: new Date() },
	])("preserves a parked, unassociated or overridden job on POST_QC failure", async (row) => {
		const { deps, updateMany } = fixture(row);
		await failOrchestratorDelivery(deps, resume(), "stalled");
		expect(updateMany).not.toHaveBeenCalled();
	});
	it("only permits manifest recovery against the saved stop and explicit generation, never a generic failure", async () => {
		const queueId = manifestStopJobId(id, 1);
		const payload = job(1).data;
		expect(resolveDelivery(running, payload, queueId)?.where).toEqual({
			queueGeneration: 1,
			status: "RUNNING",
			watchSourceDetached: false,
			watchHandoff: null,
			watchContinuationId: report,
			AND: [roleManifestStopPendingWhere],
		});
		expect(resolveDelivery(running, wake, manifestStopJobId(id))).toBeNull();
		expect(
			resolveDelivery(running, payload, manifestStopJobId(id, 2)),
		).toBeNull();
		const { deps, updateMany } = fixture(running);
		await failOrchestratorDelivery(
			deps,
			{ id: queueId, data: payload },
			"stalled stop",
		);
		expect(updateMany).not.toHaveBeenCalled();
	});
	it("keeps ordinary bare manifest stops scoped to durable STOP recovery", async () => {
		const ordinary = { ...watch, createdBy: null, watchHandoff: null };
		const queueId = manifestStopJobId(id);
		expect(resolveDelivery(ordinary, wake, queueId)).toMatchObject({
			recovery: "MANIFEST_STOP",
			where: { status: "QUEUED", AND: [roleManifestStopPendingWhere] },
		});
		const { deps, updateMany } = fixture(ordinary);
		await failOrchestratorDelivery(
			deps,
			{ id: queueId, data: wake },
			"late stop callback",
		);
		expect(updateMany).not.toHaveBeenCalled();
	});
	it.each([
		{ createdBy: "worker:watch" },
		{ createdBy: null, watchedObjects: [{ id: report }] },
		{ createdBy: null, watchSourceDetached: true },
		{ createdBy: "user:archive", watchSourceDetached: true },
	])("requires a generation for all Watch creators and linked receipts", (fields) => {
		expect(
			resolveDelivery({ ...watch, ...fields, watchHandoff: null }, wake, id),
		).toBeNull();
	});
});

describe("ordinary VOD delivery ownership", () => {
	const ordinary = { ...watch, createdBy: null, watchHandoff: null };
	const payload = { encodingJobId: id };
	const entry = (queueId: string | undefined) => ({
		id: queueId,
		data: payload,
	});
	const retry = (generation: number) =>
		ordinaryRecoveryId(id, generation, "RETRY");
	const override = (generation: number) =>
		ordinaryRecoveryId(id, generation, "QC_OVERRIDE");
	const legacyRetry = `${id}-retry-1740246832810`;
	const legacyOverride = `${id}-qc-override-1740246832810`;
	const approved = new Date("2026-12-14T00:00:00Z");

	it.each([
		[0, id, null],
		[1, id, null],
		[1, legacyRetry, null],
		[1, legacyOverride, approved],
		[2, retry(2), null],
		[3, retry(3), approved],
		[4, override(4), approved],
	] as const)("accepts generation %i producer %s and scopes STOP to its generation", async (queueGeneration, queueId, qcOverriddenAt) => {
		const { deps, findUnique, updateMany } = fixture({
			...ordinary,
			queueGeneration,
			qcOverriddenAt,
		});
		await failOrchestratorDelivery(deps, entry(queueId), "delivery lost");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				id,
				queueGeneration,
				status: { in: ["QUEUED", "RUNNING"] },
				OR: [
					{ attemptClaimedAt: null },
					{ attemptClaimedAt: { lt: expect.any(Date) } },
				],
			}),
			data: { status: "ERROR", error: "delivery lost", attemptClaimedAt: null },
		});
		expect(findUnique).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ where: { id, queueGeneration } }),
		);
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it.each([
		[0, undefined],
		[0, legacyRetry],
		[0, retry(2)],
		[1, retry(2)],
		[1, override(2)],
		[1, `${id}-retry-x`],
		[2, id],
		[2, legacyRetry],
		[2, legacyOverride],
		[2, override(2)],
		[2, `${id}-retry-g02`],
		[2, `${id}-file-qc-delivery`],
		[2, report],
		[2, qcContinuationJobId(id, report)],
		[3, retry(2)],
		[3, override(2)],
		[3, watchDeliveryId(id, 3)],
		[3, undefined],
		[3, ordinaryRecoveryId(report, 3, "RETRY")],
	] as const)("ignores an obsolete or unbound callback already superseded before its read (generation %i, %s)", async (queueGeneration, queueId) => {
		const { deps, updateMany } = fixture({ ...ordinary, queueGeneration });
		await failOrchestratorDelivery(deps, entry(queueId), "late");
		expect(updateMany).not.toHaveBeenCalled();
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it.each([
		[0, id],
		[1, legacyRetry],
		[2, retry(2)],
		[3, override(3)],
	] as const)("does not fail or stop the next retry if generation %i is superseded between read and write", async (queueGeneration, queueId) => {
		const row = {
			...ordinary,
			queueGeneration: Number(queueGeneration),
			qcOverriddenAt: queueId === override(3) ? approved : null,
		};
		const { deps, findUnique, updateMany } = fixture(row);
		updateMany.mockImplementationOnce(async ({ where }) => {
			row.queueGeneration = Math.max(2, queueGeneration + 1);
			return { count: where.queueGeneration === row.queueGeneration ? 1 : 0 };
		});
		await failOrchestratorDelivery(deps, entry(queueId), "late");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({ queueGeneration }),
			}),
		);
		expect(findUnique).toHaveBeenCalledOnce();
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("preserves the admitted File QC delivery and delegates under the original generation", async () => {
		const staging = vi
			.spyOn(db, "recordAbandonedFileQcStagingFailure")
			.mockResolvedValue(false);
		try {
			const { deps, updateMany } = fixture({
				...ordinary,
				fileQcPublicationPhase: "ADMITTED",
			});
			updateMany.mockResolvedValue({ count: 0 });
			for (const queueId of [id, `${id}-file-qc-delivery`]) {
				await failOrchestratorDelivery(deps, entry(queueId), "stalled staging");
				expect(staging).toHaveBeenLastCalledWith(
					deps.prisma,
					id,
					"stalled staging",
					1,
				);
			}
			expect(staging).toHaveBeenCalledTimes(2);
		} finally {
			staging.mockRestore();
		}
	});
	it.each([
		1, 2, 3,
	])("binds an ordinary gate wake to generation %i and its terminal report", async (queueGeneration) => {
		const queueId =
			queueGeneration === 1
				? `${id}-resume-post-qc-${report}`
				: `${id}-vod-g${queueGeneration}-resume-post-qc-${report}`;
		const parked = {
			...ordinary,
			status: "AWAITING_QC" as const,
			queueGeneration,
		};
		const delivery = resolveDelivery(parked, payload, queueId);
		expect(delivery?.generation).toBeUndefined();
		expect(delivery?.measurement).toBe(report);
		expect(delivery?.where).toMatchObject({
			status: "AWAITING_QC",
			queueGeneration,
			watchContinuationId: null,
			qcOverriddenAt: null,
			vmafJobs: {
				some: {
					id: report,
					triggerKey: autoTriggerKey(id),
					mode: "VOD",
					status: { in: ["FINISHED", "ERROR"] },
				},
			},
		});
		const { deps: parkedDeps, updateMany: parkedUpdate } = fixture(parked);
		await failOrchestratorDelivery(
			parkedDeps,
			entry(queueId),
			"interrupted before claim",
		);
		expect(parkedUpdate).not.toHaveBeenCalled();
		const running = {
			...parked,
			status: "RUNNING" as const,
			watchContinuationId: report,
			attemptClaimedAt: new Date(0),
		};
		const { deps, updateMany } = fixture(running);
		for (const stale of [
			id,
			legacyRetry,
			retry(Math.max(2, queueGeneration)),
			`${id}-vod-g${queueGeneration + 1}-resume-post-qc-${report}`,
			queueId.replace(report, id),
			...(queueGeneration >= 2 ? [qcContinuationJobId(id, report)] : []),
		]) {
			expect(resolveDelivery(running, payload, stale)).toBeNull();
			await failOrchestratorDelivery(deps, entry(stale), "stale");
		}
		expect(updateMany).not.toHaveBeenCalled();
		await failOrchestratorDelivery(deps, entry(queueId), "exhausted retries");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				queueGeneration,
				status: "RUNNING",
				watchContinuationId: report,
				attemptClaimedAt: running.attemptClaimedAt,
				OR: [
					{ attemptClaimedAt: null },
					{ attemptClaimedAt: { lt: expect.any(Date) } },
				],
				NOT: roleManifestStopPendingWhere,
				vmafJobs: delivery?.where.vmafJobs,
			}),
			data: {
				status: "ERROR",
				watchContinuationId: null,
				attemptClaimedAt: null,
				error: INTERRUPTED_CONTINUATION,
			},
		});
		expect(deps.makeSdk).not.toHaveBeenCalled();
		expect(
			resolveDelivery(running, payload, manifestStopJobId(id)),
		).toMatchObject({
			recovery: "MANIFEST_STOP",
			where: {
				queueGeneration,
				watchContinuationId: report,
				AND: [roleManifestStopPendingWhere],
			},
			consume: { watchContinuationId: null },
		});
	});
	it.each([
		1, 2, 3,
	])("does not infer that an unmarked generation %i RUNNING job was an interrupted wake", async (queueGeneration) => {
		const unmarked = {
			...ordinary,
			queueGeneration,
			status: "RUNNING" as const,
			attemptClaimedAt: new Date(0),
		};
		const { deps, updateMany } = fixture(unmarked);
		const queueId = qcContinuationJobId(id, report, {
			watch: false,
			queueGeneration,
		});
		await failOrchestratorDelivery(deps, entry(queueId), "delayed");
		expect(updateMany).not.toHaveBeenCalled();
		// Only an actual migrated wake may still take over a legacy lease.
		expect(resolveDelivery(unmarked, payload, queueId)?.measurement).toBe(
			queueGeneration === 1 ? report : undefined,
		);
	});
	it("pins the continuation's original generation if a new retry reuses its measurement during the callback", async () => {
		const running = {
			...ordinary,
			queueGeneration: 3,
			status: "RUNNING" as const,
			attemptClaimedAt: new Date(0),
			watchContinuationId: report,
		};
		const { deps, updateMany } = fixture(running);
		updateMany.mockImplementationOnce(async ({ where }) => {
			running.queueGeneration = 4;
			return {
				count: where.queueGeneration === running.queueGeneration ? 1 : 0,
			};
		});
		const stale = entry(
			qcContinuationJobId(id, report, { watch: false, queueGeneration: 3 }),
		);
		await failOrchestratorDelivery(deps, stale, "late");
		await failOrchestratorDelivery(deps, stale, "late");
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					queueGeneration: 3,
					watchContinuationId: report,
				}),
			}),
		);
		expect(deps.makeSdk).not.toHaveBeenCalled();
	});
	it("a stale ordinary queue ID cannot cause inactive admission to fail a new retry", async () => {
		const { deps, updateMany } = fixture({ ...ordinary, queueGeneration: 3 });
		await expect(
			admitInactiveOrganization(
				deps.prisma,
				"orchestrator",
				payload,
				entry(retry(2)),
			),
		).resolves.toBe(false);
		expect(updateMany).not.toHaveBeenCalled();
	});
});
