import type { OrchestratorJob } from "@bitovp/core";
import type { Prisma } from "@bitovp/db";

export const deliveryRelations = {
	watchedObjects: { select: { id: true }, take: 2 },
} satisfies Prisma.EncodingJobInclude;

export const deliveryIdentity = {
	...deliveryRelations,
	createdBy: true,
	queueGeneration: true,
	watchHandoff: true,
	watchContinuationId: true,
} satisfies Prisma.EncodingJobSelect;

type Identity = Prisma.EncodingJobGetPayload<{
	select: typeof deliveryIdentity;
}>;

export function watchGeneration(row: Identity): number | undefined {
	return row.createdBy === "worker:watch-sweep" ||
		row.createdBy === "worker:watch" ||
		row.watchedObjects?.length ||
		row.watchHandoff != null ||
		row.watchContinuationId != null
		? row.queueGeneration
		: undefined;
}

export function deliveryPayload(
	encodingJobId: string,
	queueGeneration?: number,
): OrchestratorJob {
	return {
		encodingJobId,
		...(queueGeneration !== undefined && { queueGeneration }),
	};
}

// Even generation zero has an explicit suffix for a Watch recovery. A
// legacy, generationless queue entry can never borrow the current attempt.
function recoveryId(id: string, generation?: number) {
	return generation === undefined ? id : `${id}-watch-${generation}`;
}

export function qcContinuationJobId(
	encodingJobId: string,
	vmafJobId: string,
	generation?: number,
) {
	return `${recoveryId(encodingJobId, generation)}-resume-post-qc-${vmafJobId}`;
}

export function manifestStopJobId(encodingJobId: string, generation?: number) {
	return `${recoveryId(encodingJobId, generation)}-manifest-stop`;
}
