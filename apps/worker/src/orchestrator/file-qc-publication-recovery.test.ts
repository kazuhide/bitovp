import type { AppPrismaClient } from "@bitovp/db";
import * as db from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import { createFileQcPublicationRecovery } from "./file-qc-publication-recovery";

const id = "00000000-0000-4000-8000-0000000000aa";
const organizationId = "00000000-0000-4000-8000-0000000000bb";

afterEach(() => vi.restoreAllMocks());

it("queues recoverable jobs in their proven tenant using one stable BullMQ ID", async () => {
	const prisma = {} as AppPrismaClient;
	const find = vi
		.spyOn(db, "findRecoverableFileQcPublications")
		.mockResolvedValue([{ id, organizationId }]);
	const addBulk = vi.fn(async () => []);
	const wake = createFileQcPublicationRecovery({ prisma, queue: { addBulk } });
	await Promise.all([wake(), wake()]);
	expect(find).toHaveBeenCalledWith(prisma);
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
	})();
	expect(addBulk).not.toHaveBeenCalled();
});
