import {
	type AppPrismaClient,
	type AppTransactionClient,
	autoTriggerKey,
	type Prisma,
} from "@bitovp/db";

export type MeasurementOwner = {
	queueGeneration: number;
	status: "AWAITING_QC" | "FINISHED";
	watch: boolean;
};

const watchCreators = ["worker:watch-sweep", "worker:watch"];
const watchEncoding = {
	OR: [{ createdBy: { in: watchCreators } }, { watchedObjects: { some: {} } }],
} satisfies Prisma.EncodingJobWhereInput;

// createdBy is nullable on ordinary VOD, so NOT IN by itself would
// silently reject encodings without an actor.
const ordinaryEncoding = {
	OR: [{ createdBy: null }, { createdBy: { notIn: watchCreators } }],
	watchedObjects: { none: {} },
} satisfies Prisma.EncodingJobWhereInput;
const measurementParent = {
	watchHandoff: null,
	watchContinuationId: null,
	attemptClaimedAt: null,
	fileQcPublicationPhase: null,
} satisfies Prisma.EncodingJobWhereInput;

function ownsMeasurement(owner: MeasurementOwner) {
	return {
		...measurementParent,
		...(owner.watch ? watchEncoding : ordinaryEncoding),
		status: owner.status,
		queueGeneration: owner.queueGeneration,
		...(owner.status === "AWAITING_QC" && { qcOverriddenAt: null }),
	} satisfies Prisma.EncodingJobWhereInput;
}

// Creation and missing-report recovery lock the same parent. Under READ
// COMMITTED the next statement also sees reports committed while we waited.
// No Redis, storage or provider work is performed under this lock.
export async function withLockedMeasurementParent<T>(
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

export async function createMeasurement(
	prisma: AppPrismaClient,
	id: string,
	owner: MeasurementOwner,
	data: Prisma.VmafJobUncheckedCreateInput,
) {
	return withLockedMeasurementParent(prisma, id, async (tx) => {
		const parent = await tx.encodingJob.findFirst({
			where: {
				id,
				...ownsMeasurement(owner),
				vmafJobs: {
					none:
						owner.status === "AWAITING_QC"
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
				watch: true,
				queueGeneration: generation,
				status: parentStatus,
			}),
		},
	};
}
