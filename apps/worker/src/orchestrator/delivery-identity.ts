import type { OrchestratorJob } from "@bitovp/core";
import type { Prisma } from "@bitovp/db";

export const deliveryRelations = {
	watchedObjects: { select: { id: true }, take: 2 },
} satisfies Prisma.EncodingJobInclude;

export const deliveryIdentity = {
	...deliveryRelations,
	createdBy: true,
	queueGeneration: true,
	watchSourceDetached: true,
	watchHandoff: true,
	watchContinuationId: true,
} satisfies Prisma.EncodingJobSelect;

type Identity = Prisma.EncodingJobGetPayload<{
	select: typeof deliveryIdentity;
}>;

// Despite its historical name, watchContinuationId also identifies ordinary
// VOD continuations. A detached receipt still proves Watch provenance even
// when the original job predates the worker's creator stamp.
export function watchGeneration(row: Identity): number | undefined {
	return row.watchSourceDetached ||
		row.createdBy === "worker:watch-sweep" ||
		row.createdBy === "worker:watch" ||
		row.watchedObjects?.length ||
		row.watchHandoff != null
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

export type ContinuationOwner = { queueGeneration: number; watch: boolean };

export function continuationOwner(row: Identity): ContinuationOwner {
	return {
		queueGeneration: row.queueGeneration,
		watch: watchGeneration(row) !== undefined,
	};
}

export function qcContinuationJobId(
	encodingJobId: string,
	vmafJobId: string,
	owner?: ContinuationOwner,
) {
	// Ordinary VOD payloads stay unversioned. Include the attempt in the
	// queue ID even if a subsequent retry reuses the same terminal report.
	// Migrated ordinary generation 1 still has its original BullMQ key.
	const key = owner?.watch
		? recoveryId(encodingJobId, owner.queueGeneration)
		: owner && owner.queueGeneration >= 2
			? `${encodingJobId}-vod-g${owner.queueGeneration}`
			: encodingJobId;
	return `${key}-resume-post-qc-${vmafJobId}`;
}

export function manifestStopJobId(encodingJobId: string, generation?: number) {
	return `${recoveryId(encodingJobId, generation)}-manifest-stop`;
}
