import { readFileSync } from "node:fs";
import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { admitInactiveOrganization } from "../tenant/admission";
import { outsideFileQcDeliveryWhere } from "./file-qc-delivery-attempt";
import { ATTEMPT_LEASE_MS, claimableWhere } from "./processor";

/**
 * The BullMQ `failed` handler and the processor's claim share ONE where-clause
 * (review-322 C2). The handler used to match on status alone, so a doubly-stalled
 * original delivery's belated `failed` event ERRORed the redelivery that had since
 * claimed the row and was running correctly — and on the unattended path stopped its
 * encoding at the provider. This pins the shape both callers receive; `index.ts`'s
 * call site is pinned by text at the bottom because the composition root has no seam.
 */
describe("claimableWhere", () => {
	const now = new Date("2026-08-28T10:00:00.000Z");

	it("admits only an unclaimed row or one whose lease is a full window stale", () => {
		expect(claimableWhere("job-1", ["QUEUED", "RUNNING"], now)).toEqual({
			id: "job-1",
			status: { in: ["QUEUED", "RUNNING"] },
			OR: [
				{ attemptClaimedAt: null },
				{
					attemptClaimedAt: {
						lt: new Date(now.getTime() - ATTEMPT_LEASE_MS),
					},
				},
			],
		});
	});

	it("keeps the caller's status list — the claim admits AWAITING_QC, the failed handler does not", () => {
		expect(
			claimableWhere("job-1", ["QUEUED", "RUNNING", "AWAITING_QC"], now).status,
		).toEqual({ in: ["QUEUED", "RUNNING", "AWAITING_QC"] });
	});

	it("the failed handler uses the Worker clock for ordinary jobs and delegates publication to its database fence", () => {
		const source = readFileSync(
			new URL("../index.ts", import.meta.url),
			"utf8",
		);
		const failure = source.slice(
			source.indexOf('worker.on("failed", (job, err)'),
			source.indexOf('worker.on("error"'),
		);
		expect(failure).toMatch(
			/const handled = consumeTenantJob\(\s*key,\s*\(job\) =>\s*handleFailedQueueJob\(processorDeps, key, job, failureMessage\)/,
		);
		expect(failure).toContain(
			"{ reserveFeederStopSlot: false, enforceActive: false }",
		);
		expect(failure).toContain("failedJobWrites.track(handled)");
		const projection = readFileSync(
			new URL("../failed-queue-job.ts", import.meta.url),
			"utf8",
		);
		expect(projection).toContain(
			"failOrchestratorDelivery(processorDeps, job, failureMessage)",
		);
		const handler = readFileSync(
			new URL("./failed-delivery.ts", import.meta.url),
			"utf8",
		);
		expect(handler).toMatch(
			/where:\s*\{\s*\.\.\.claimableWhere\(\s*encodingJobId,\s*\["QUEUED", "RUNNING"\],/,
		);
		expect(handler).toMatch(/NOT:\s*roleManifestStopPendingWhere,/);
		expect(handler).toMatch(/fileQcPublicationPhase:\s*null,/);
		expect(handler).toMatch(
			/count\s*===\s*0\s*&&\s*\(delivery.generation !== undefined\s*\|\|\s*!row.fileQcPublicationPhase\s*\|\|\s*!\(await\s+recordAbandonedFileQcStagingFailure\(\s*prisma,\s*encodingJobId,\s*fallbackError,\s*row.queueGeneration,/,
		);
		expect(
			handler.indexOf("await recordAbandonedFileQcStagingFailure("),
		).toBeLessThan(handler.indexOf("await stopRemoteEncodingsFor("));
		expect(handler).not.toMatch(/where:\s*\{\s*id: encodingJobId,\s*status:/);
	});

	it("keeps the existing inactive-organization guard for delivery phases", () => {
		expect(outsideFileQcDeliveryWhere).toEqual({
			OR: [
				{ fileQcPublicationPhase: null },
				{
					fileQcPublicationPhase: { notIn: ["AWAITING_FILE_QC", "PROMOTING"] },
				},
			],
		});
	});
});

describe("inactive organization File QC delivery", () => {
	it("closes unstarted admitted work and releases its publication reservations", async () => {
		const id = "00000000-0000-4000-8000-0000000000aa";
		const updatedAt = new Date();
		const findUnique = vi.fn(async () => ({
			fileQcPublicationPhase: "ADMITTED",
			cancelRequested: false,
			bitmovinEncodingId: null,
			status: "QUEUED",
			updatedAt,
		}));
		const updateMany = vi.fn(async () => ({ count: 1 }));
		const prisma = {
			encodingJob: {
				findUnique,
				findFirst: vi.fn().mockResolvedValue(null),
				updateMany,
			},
		} as unknown as AppPrismaClient;
		await expect(
			admitInactiveOrganization(prisma, "orchestrator", { encodingJobId: id }),
		).resolves.toBe(false);
		expect(updateMany).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				where: expect.objectContaining({
					id,
					updatedAt,
					fileQcPublicationPhase: "ADMITTED",
				}),
				data: expect.objectContaining({
					status: "ERROR",
					fileQcPublicationPhase: "BLOCKED",
					attemptClaimedAt: null,
				}),
			}),
		);
	});

	it.each([
		{ phase: "AWAITING_FILE_QC", cancel: false, allowed: false },
		{ phase: "AWAITING_FILE_QC", cancel: true, allowed: true },
		{ phase: "PROMOTING", cancel: false, allowed: true },
	])("keeps $phase with cancel=$cancel from the generic error transition", async ({
		phase,
		cancel,
		allowed,
	}) => {
		const id = "00000000-0000-4000-8000-0000000000aa";
		const findUnique = vi.fn(async () => ({
			fileQcPublicationPhase: phase,
			cancelRequested: cancel,
			status: "RUNNING",
			updatedAt: new Date(),
		}));
		const updateMany = vi.fn(async () => ({ count: 0 }));
		const prisma = {
			encodingJob: { findUnique, updateMany },
		} as unknown as AppPrismaClient;
		await expect(
			admitInactiveOrganization(prisma, "orchestrator", { encodingJobId: id }),
		).resolves.toBe(allowed);
		if (allowed) expect(updateMany).not.toHaveBeenCalled();
		else
			expect(updateMany).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					where: expect.objectContaining({ AND: [outsideFileQcDeliveryWhere] }),
				}),
			);
	});
});
