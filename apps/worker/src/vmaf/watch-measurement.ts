import {
	type AppPrismaClient,
	type AppTransactionClient,
	autoTriggerKey,
	type Prisma,
} from "@bitovp/db";

export type WatchMeasurementOwner = {
	watchQueueGeneration: number;
	watchParentStatus: "AWAITING_QC" | "FINISHED";
};

export const watchEncoding = {
	OR: [
		{ createdBy: { in: ["worker:watch-sweep", "worker:watch"] } },
		{ watchedObjects: { some: {} } },
	],
} satisfies Prisma.EncodingJobWhereInput;

export const watchMeasurementParent = {
	...watchEncoding,
	watchHandoff: null,
	watchContinuationId: null,
	attemptClaimedAt: null,
	fileQcPublicationPhase: null,
} satisfies Prisma.EncodingJobWhereInput;

function ownsMeasurement(owner: WatchMeasurementOwner) {
	return {
		...watchMeasurementParent,
		status: owner.watchParentStatus,
		queueGeneration: owner.watchQueueGeneration,
		...(owner.watchParentStatus === "AWAITING_QC" && { qcOverriddenAt: null }),
	} satisfies Prisma.EncodingJobWhereInput;
}

// Creation and missing-report recovery lock the same parent. Under READ
// COMMITTED the next statement also sees reports committed while we waited.
// No Redis, storage or provider work is performed under this lock.
export async function withLockedWatchParent<T>(
	prisma: AppPrismaClient,
	id: string,
	write: (tx: AppTransactionClient) => Promise<T>,
) {
	return prisma.$transaction(
		async (tx) => {
			await tx.$queryRaw`SELECT id FROM "EncodingJob" WHERE id = ${id}::uuid FOR UPDATE`;
			return write(tx);
		},
		{ isolationLevel: "ReadCommitted" },
	);
}

export async function createWatchMeasurement(
	prisma: AppPrismaClient,
	id: string,
	owner: WatchMeasurementOwner,
	data: Prisma.VmafJobUncheckedCreateInput,
) {
	return withLockedWatchParent(prisma, id, async (tx) => {
		const parent = await tx.encodingJob.findFirst({
			where: {
				id,
				...ownsMeasurement(owner),
				vmafJobs: {
					none:
						owner.watchParentStatus === "AWAITING_QC"
							? {
									OR: [
										{ triggerKey: autoTriggerKey(id) },
										{ status: { in: ["PENDING", "RUNNING"] } },
									],
								}
							: {},
				},
			},
			select: { id: true },
		});
		if (!parent) return null;
		return tx.vmafJob.create({ data, select: { id: true } });
	});
}

/** Bind the actual PENDING claim, including delayed queue arrivals, to the
 * same Watch generation as the creator. Unstamped older reports still need
 * their original parent in an eligible state. */
export function watchMeasurementClaim(
	row: {
		encodingJobId: string | null;
		triggerKey: string | null;
		mode: string;
	},
	params: Prisma.InputJsonObject,
	generation: number | undefined,
	parentStatus: string | undefined,
): Prisma.VmafJobWhereInput | null {
	const { watchQueueGeneration, watchParentStatus } = params;
	const stamped =
		watchQueueGeneration !== undefined || watchParentStatus !== undefined;
	if (generation === undefined && !stamped) return {};
	if (
		row.mode !== "VOD" ||
		!row.encodingJobId ||
		generation === undefined ||
		(parentStatus !== "FINISHED" && parentStatus !== "AWAITING_QC") ||
		(stamped &&
			(watchQueueGeneration !== generation ||
				watchParentStatus !== parentStatus)) ||
		(parentStatus === "AWAITING_QC" &&
			row.triggerKey !== autoTriggerKey(row.encodingJobId))
	)
		return null;
	return {
		mode: "VOD",
		encodingJobId: row.encodingJobId,
		triggerKey: row.triggerKey,
		encodingJob: {
			is: ownsMeasurement({
				watchQueueGeneration: generation,
				watchParentStatus: parentStatus,
			}),
		},
	};
}
