import { tenantQueueEnvelope } from "@bitovp/core";
import {
	type AppPrismaClient,
	findRecoverableFileQcPublications,
	findTerminalFileQcPublicationIds,
	tenantOrganizationId,
} from "@bitovp/db";
import type { Queue } from "bullmq";
import { createFileQcPublicationSpoolReclaimer } from "../file-qc/scratch";
import type { FileQcStagingDriver } from "./file-qc-stage-driver";

/** Use the raw orchestrator queue in a tenant sweep for a qualified File QC runner. */
export function createFileQcPublicationRecovery({
	prisma,
	queue,
	isOrganizationActive,
	fileQcStaging,
	scratchRoot,
}: {
	prisma: AppPrismaClient;
	queue: Pick<Queue, "addBulk">;
	isOrganizationActive(organizationId: string): Promise<boolean>;
	fileQcStaging?: FileQcStagingDriver;
	scratchRoot?: string;
}) {
	const reclaimSpools = scratchRoot
		? createFileQcPublicationSpoolReclaimer(scratchRoot, (ids) =>
				findTerminalFileQcPublicationIds(prisma, ids),
			)
		: null;

	async function wake(organizationId: string, signal: AbortSignal) {
		const allowNewPromotion = await isOrganizationActive(organizationId);
		signal.throwIfAborted();
		const jobs = await findRecoverableFileQcPublications(prisma, {
			recoverStaging: Boolean(fileQcStaging),
			allowNewPromotion,
		});
		signal.throwIfAborted();
		if (jobs.length === 0) return;
		await queue.addBulk(
			jobs.map(({ id, organizationId, initialDelivery }) => ({
				name: "orchestrate",
				data: tenantQueueEnvelope(organizationId, { encodingJobId: id }),
				opts: {
					jobId: initialDelivery ? id : `${id}-file-qc-delivery`,
					removeOnComplete: true,
					removeOnFail: true,
				},
			})),
		);
	}

	return async (signal = new AbortController().signal) => {
		signal.throwIfAborted();
		const organizationId = tenantOrganizationId(prisma);
		if (!organizationId)
			throw new Error(
				"File QC publication recovery requires an organization scope",
			);
		const results = await Promise.allSettled([
			wake(organizationId, signal),
			reclaimSpools?.(organizationId, signal),
		]);
		const failure = results.find((result) => result.status === "rejected");
		if (failure) throw failure.reason;
	};
}
