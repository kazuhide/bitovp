import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPrismaClient } from "@bitovp/db";
import * as db from "@bitovp/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFileQcSpool } from "../file-qc/scratch";
import { createFileQcPublicationRecovery } from "./file-qc-publication-recovery";

vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof db>()),
	findTerminalFileQcPublicationIds: vi.fn(),
}));

const id = "00000000-0000-4000-8000-0000000000aa";
const organizationId = "00000000-0000-4000-8000-0000000000bb";

const activeOrganization = async () => true;
beforeEach(() => {
	vi.spyOn(db, "tenantOrganizationId").mockReturnValue(organizationId);
});
afterEach(() => vi.restoreAllMocks());

it("queues recoverable jobs in their proven tenant using one stable BullMQ ID", async () => {
	const prisma = {} as AppPrismaClient;
	const find = vi
		.spyOn(db, "findRecoverableFileQcPublications")
		.mockResolvedValue([{ id, organizationId }]);
	const addBulk = vi.fn(async () => []);
	const wake = createFileQcPublicationRecovery({
		prisma,
		queue: { addBulk },
		isOrganizationActive: activeOrganization,
	});
	await Promise.all([wake(), wake()]);
	expect(find).toHaveBeenCalledWith(prisma, {
		recoverStaging: false,
		allowNewPromotion: true,
	});
	expect(addBulk).toHaveBeenCalledTimes(2);
	const job = {
		name: "orchestrate",
		data: { organizationId, payload: { encodingJobId: id } },
		opts: {
			jobId: `${id}-file-qc-delivery`,
			removeOnComplete: true,
			removeOnFail: true,
		},
	};
	expect(addBulk).toHaveBeenNthCalledWith(1, [job]);
	expect(addBulk).toHaveBeenNthCalledWith(2, [job]);
});

it("does not wake the queue when the finder has no eligible jobs", async () => {
	vi.spyOn(db, "findRecoverableFileQcPublications").mockResolvedValue([]);
	const addBulk = vi.fn(async () => []);
	await createFileQcPublicationRecovery({
		prisma: {} as AppPrismaClient,
		queue: { addBulk },
		isOrganizationActive: activeOrganization,
	})();
	expect(addBulk).not.toHaveBeenCalled();
});

it("refreshes tenant activity before each bounded recovery read", async () => {
	const prisma = {} as AppPrismaClient;
	const find = vi
		.spyOn(db, "findRecoverableFileQcPublications")
		.mockResolvedValue([]);
	const isOrganizationActive = vi
		.fn()
		.mockResolvedValueOnce(true)
		.mockResolvedValueOnce(false);
	const wake = createFileQcPublicationRecovery({
		prisma,
		queue: { addBulk: vi.fn(async () => []) },
		isOrganizationActive,
	});
	await wake();
	await wake();
	expect(isOrganizationActive.mock.calls).toEqual([
		[organizationId],
		[organizationId],
	]);
	expect(find).toHaveBeenNthCalledWith(1, prisma, {
		recoverStaging: false,
		allowNewPromotion: true,
	});
	expect(find).toHaveBeenNthCalledWith(2, prisma, {
		recoverStaging: false,
		allowNewPromotion: false,
	});
});

it("opts into the original encoding queue ID only with a trusted staging driver", async () => {
	const prisma = {} as AppPrismaClient;
	const find = vi
		.spyOn(db, "findRecoverableFileQcPublications")
		.mockResolvedValue([{ id, organizationId, initialDelivery: true }]);
	const addBulk = vi.fn(async () => []);
	const qualify = vi.fn(async () => null);
	const wake = createFileQcPublicationRecovery({
		prisma,
		queue: { addBulk },
		isOrganizationActive: activeOrganization,
		fileQcStaging: { qualify },
	});
	await wake();
	expect(find).toHaveBeenCalledWith(prisma, {
		recoverStaging: true,
		allowNewPromotion: true,
	});
	expect(addBulk).toHaveBeenCalledWith([
		{
			name: "orchestrate",
			data: { organizationId, payload: { encodingJobId: id } },
			opts: { jobId: id, removeOnComplete: true, removeOnFail: true },
		},
	]);
	expect(qualify).not.toHaveBeenCalled();
});

it("reclaims only confirmed terminal publication spools left by a prior process", async () => {
	const root = await mkdtemp(join(tmpdir(), "bitovp-publication-recovery-"));
	try {
		const prisma = {} as AppPrismaClient;
		const published = "00000000-0000-4000-8000-0000000000f1";
		const canceled = "00000000-0000-4000-8000-0000000000f2";
		const missing = "00000000-0000-4000-8000-0000000000f3";
		const foreign = randomUUID();
		const spool = (
			id: string,
			org = organizationId,
			kind: "publication" | "remediation" = "publication",
		) =>
			createFileQcSpool(root, {
				organizationId: org,
				id,
				leaseToken: randomUUID(),
				kind,
			});
		const live = await Promise.all(
			Array.from({ length: 32 }, (_, index) =>
				spool(`00000000-0000-4000-8000-0000000000${(index + 16).toString(16)}`),
			),
		);
		const [
			finishedPath,
			canceledPath,
			missingPath,
			foreignPath,
			remediationPath,
		] = await Promise.all([
			spool(published),
			spool(canceled),
			spool(missing),
			spool(published, foreign),
			spool(published, organizationId, "remediation"),
		]);
		const link = join(
			root,
			`.bitovp-publication-spools-${organizationId}`,
			`${published}.${randomUUID()}`,
		);
		await symlink(foreignPath, link, "dir");

		vi.spyOn(db, "findRecoverableFileQcPublications").mockResolvedValue([]);
		const findTerminal = vi
			.mocked(db.findTerminalFileQcPublicationIds)
			.mockImplementation(async (_, ids) =>
				ids.filter((id) => [published, canceled].includes(id)),
			);
		const addBulk = vi.fn(async () => []);
		const wake = createFileQcPublicationRecovery({
			prisma,
			queue: { addBulk },
			isOrganizationActive: activeOrganization,
			scratchRoot: root,
		});
		await wake();
		await expect(lstat(finishedPath)).resolves.toBeDefined();
		await wake();
		await expect(lstat(finishedPath)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(canceledPath)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(link)).resolves.toBeDefined();
		await expect(lstat(missingPath)).resolves.toBeDefined();
		await expect(lstat(foreignPath)).resolves.toBeDefined();
		await expect(lstat(remediationPath)).resolves.toBeDefined();
		await expect(
			Promise.all(live.map((path) => lstat(path))),
		).resolves.toHaveLength(32);
		expect(findTerminal).toHaveBeenCalledTimes(2);
		expect(findTerminal.mock.calls.every(([, ids]) => ids.length <= 32)).toBe(
			true,
		);
		expect(addBulk).not.toHaveBeenCalled();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
