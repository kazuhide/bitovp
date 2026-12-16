import { randomUUID } from "node:crypto";
import { verificationRequestSha256 } from "@bitovp/core";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppPrismaClient } from "./client";
import {
	buildFileQcIntakeSnapshot,
	prepareFileQcJobData,
} from "./file-qc-admission";
import {
	type FinalizeFileQcJobInput,
	finalizeFileQcJob,
	finalizeFileQcJobWithReceipt,
} from "./file-qc-jobs";
import { TENANT_ORGANIZATION } from "./tenant-client";

function fixture() {
	const organizationId = randomUUID(),
		id = randomUUID(),
		intakeId = randomUUID();
	const lease = { id, leaseToken: randomUUID() };
	const sourceIdentity = { versionId: "v1", size: 100 };
	const request = prepareFileQcJobData(organizationId, {
		direction: "INTAKE",
		credentialId: randomUUID(),
		namespaceId: "s3:aws",
		bucket: "masters",
		objectKey: "master.mp4",
		sourceIdentity,
		profileSnapshot: {
			formatVersion: 1,
			rules: { formatVersion: 1, standardProfile: "FULL_SIGNAL_REVIEW" },
		},
	});
	const issue = {
		ruleId: "VIDEO_BLACK",
		category: "VIDEO_DEFECT" as const,
		streamIndex: 0,
		startSec: 0,
		endSec: 2,
	};
	const approval = {
		...issue,
		id: randomUUID(),
		reviewStatus: "CONFIRMED" as const,
		confirmedIntentional: true,
		reviewedAt: new Date(1100),
	};
	const target = {
		orgId: organizationId,
		credentialId: request.credentialId,
		namespaceId: request.namespaceId,
		bucket: request.bucket,
		key: request.objectKey,
		objectVersion: verificationRequestSha256(sourceIdentity),
		sha256: "a".repeat(64),
		profileDigest: request.profileSnapshot.profileDigest,
		algorithmVersion: "fixture",
	};
	const intake = {
		...request,
		id: intakeId,
		status: "FINISHED" as const,
		finishedAt: new Date(1000),
		targetBytes: 100n,
		targetSha256: target.sha256,
		provenance: { target },
		structuralProbe: {},
		signalSummary: { completed: true },
	};
	const snapshot = buildFileQcIntakeSnapshot(
		{ ...intake, findings: [approval] },
		organizationId,
	);
	if (!snapshot) throw new Error("Invalid intake fixture");
	const output = {
		referenceQcJobId: intakeId,
		referenceSnapshot: snapshot as unknown,
		createdAt: new Date(2000),
	};
	const lock = {
		...lease,
		mode: "FULL",
		status: "EVALUATING",
		leaseUntil: new Date(5000),
		sourceIdentity,
	};
	const clock = { now: new Date(3000) };
	const findUnique = vi.fn(async ({ where }: { where: { id: string } }) =>
		where.id === id ? output : intake,
	);
	const update = vi.fn(async ({ data }) => ({
			...data,
			id,
			organizationId,
			mode: "FULL",
			attempts: 1,
			profileSnapshot: request.profileSnapshot,
		})),
		createMany = vi.fn(),
		deleteMany = vi.fn();
	const tx = {
		$queryRaw: vi.fn(
			async (parts: TemplateStringsArray, ...values: unknown[]) => {
				const sql = parts.join("?");
				if (sql.includes("clock_timestamp()")) return [clock];
				expect(values[0]).toBe(organizationId);
				if (sql.includes('FROM "FileQcFinding"')) {
					expect(values[1]).toBe(intakeId);
					expect(sql).toContain("FOR SHARE");
					return [approval];
				}
				expect(sql).toContain("FOR UPDATE");
				return values[1] === id ? [lock] : [{ id: intakeId }];
			},
		),
		fileQcJob: { findUnique, update },
		fileQcFinding: { deleteMany, createMany },
		fileQcTimeSeries: { deleteMany, createMany },
	};
	const db = {
		[TENANT_ORGANIZATION]: organizationId,
		$transaction: (run: (t: typeof tx) => unknown) => run(tx),
	};
	const input = (
		status = "MATCHED",
		matchedIntakeReportId: string = intakeId,
	): FinalizeFileQcJobInput => ({
		sourceIdentity,
		verdict: "PASS",
		provenance: {},
		structuralProbe: {},
		targetBytes: 100n,
		targetSha256: "b".repeat(64),
		findings: [
			{
				...issue,
				severity: "INFO",
				message: "Black interval",
				measured: { referenceComparison: { status, matchedIntakeReportId } },
			},
		],
	});
	const finish = (status?: string, matchedId?: string) =>
		finalizeFileQcJob(
			db as unknown as AppPrismaClient,
			lease,
			input(status, matchedId),
		);
	return {
		db,
		lease,
		input,
		approval,
		output,
		intake,
		findUnique,
		update,
		deleteMany,
		finish,
		clock,
	};
}

it("commits a current match but keeps independently measured fades independent of approvals", async () => {
	const valid = fixture();
	expect(await valid.finish()).toBe(true);
	expect(valid.update).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({ status: "FINISHED", verdict: "PASS" }),
		}),
	);
	const fade = fixture();
	fade.approval.confirmedIntentional = false;
	expect(await fade.finish("CINEMATIC_MATCH")).toBe(true);
	expect(fade.findUnique).not.toHaveBeenCalled();
});

it("rejects a changed approval revision even if re-approved before the result arrives", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 2000 }), async (change) => {
			const f = fixture();
			f.approval.reviewedAt = new Date(
				f.approval.reviewedAt.getTime() + change,
			);
			expect(await f.finish()).toBe(false);
			expect(f.deleteMany).not.toHaveBeenCalled();
			expect(f.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						status: "ERROR",
						error: "FILE_QC_INTAKE_APPROVAL_CHANGED",
						verdict: null,
						leaseToken: null,
					}),
				}),
			);
		}),
		{ numRuns: 25 },
	);
});

it("does not accept missing approvals, another intake or changed source evidence", async () => {
	const missing = fixture();
	missing.output.referenceSnapshot = null;
	expect(await missing.finish()).toBe(false);
	expect(await fixture().finish("MATCHED", randomUUID())).toBe(false);
	const changed = fixture();
	changed.intake.signalSummary.completed = false;
	expect(await changed.finish()).toBe(false);
});

it("does not overwrite the next owner's result if the lease expires waiting for an approval", async () => {
	const f = fixture();
	f.approval.confirmedIntentional = false;
	f.findUnique.mockImplementationOnce(async () => {
		f.clock.now = new Date(5000);
		return f.output;
	});
	expect(await f.finish()).toBe(false);
	expect(f.update).not.toHaveBeenCalled();
	expect(f.deleteMany).not.toHaveBeenCalled();
});

it("emits a usable identity only after confirmed full commits", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom("update", "lost", "stale", "confirmed"),
			fc.integer({ min: 3000, max: 4999 }),
			async (fault, timestamp) => {
				const f = fixture();
				f.clock.now = new Date(fault === "stale" ? 5000 : timestamp);
				if (fault === "update")
					f.update.mockRejectedValueOnce(new Error("update failed"));
				const transaction = f.db.$transaction;
				f.db.$transaction = async (callback) => {
					const result = await transaction(callback);
					if (fault === "lost") throw new Error("response lost");
					return result;
				};
				const receipt = finalizeFileQcJobWithReceipt(
					f.db as unknown as AppPrismaClient,
					f.lease,
					f.input(),
				);
				if (fault === "confirmed") {
					await expect(receipt).resolves.toMatchObject({
						qcJobId: f.lease.id,
						mode: "FULL",
						finishedAt: new Date(timestamp),
						attempts: 1,
					});
				} else if (fault === "stale") {
					await expect(receipt).resolves.toBeNull();
					expect(f.update).not.toHaveBeenCalled();
				} else {
					await expect(receipt).rejects.toThrow(
						fault === "lost" ? "response lost" : "update failed",
					);
					expect(f.update).toHaveBeenCalledOnce();
				}
			},
		),
		{ numRuns: 50 },
	);
});
