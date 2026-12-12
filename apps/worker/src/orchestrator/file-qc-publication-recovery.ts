import { tenantQueueEnvelope } from "@bitovp/core";
import {
	type AppPrismaClient,
	findRecoverableFileQcPublications,
} from "@bitovp/db";
import type { Queue } from "bullmq";

/** Supply the raw orchestrator queue for a runner with trusted File QC delivery. */
export function createFileQcPublicationRecovery({
	prisma,
	queue,
}: {
	prisma: AppPrismaClient;
	queue: Pick<Queue, "addBulk">;
}) {
	return async () => {
		const jobs = await findRecoverableFileQcPublications(prisma);
		if (jobs.length === 0) return;
		await queue.addBulk(
			jobs.map(({ id, organizationId }) => ({
				name: "orchestrate",
				data: tenantQueueEnvelope(organizationId, { encodingJobId: id }),
				opts: {
					jobId: `${id}-file-qc-delivery`,
					removeOnComplete: true,
					removeOnFail: true,
				},
			})),
		);
	};
}
