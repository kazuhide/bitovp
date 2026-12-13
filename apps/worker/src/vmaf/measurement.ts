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
	OR: [
		{ createdBy: { in: watchCreators } },
		{ watchedObjects: { some: {} } },
		{ watchSourceDetached: true },
	],
} satisfies Prisma.EncodingJobWhereInput;

// createdBy is nullable on ordinary VOD, so NOT IN by itself would
// silently reject encodings without an actor.
const ordinaryEncoding = {
	OR: [{ createdBy: null }, { createdBy: { notIn: watchCreators } }],
	watchedObjects: { none: {} },
	watchSourceDetached: false,
} satisfies Prisma.EncodingJobWhereInput;
const measurementParent = {
	watchHandoff: null,
	watchContinuationId: null,
	attemptClaimedAt: null,
	fileQcPublicationPhase: null,
} satisfies Prisma.EncodingJobWhereInput;

// Only a standalone banding measurement can operate entirely on finished
// outputs. A parked job still needs the upload link to resume delivery.
function needsWatchReceipt(
	status: MeasurementOwner["status"],
	params: unknown,
) {
	return (
		status === "AWAITING_QC" ||
		!(
			params &&
			typeof params === "object" &&
			"kind" in params &&
			params.kind === "BANDING"
		)
	);
}

function ownsMeasurement(owner: MeasurementOwner, requireReceipt: boolean) {
	return {
		...measurementParent,
		...(owner.watch ? watchEncoding : ordinaryEncoding),
		// A new link cannot replace the receipt that attested to the upload.
		...(requireReceipt && { watchSourceDetached: false }),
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
	const requireReceipt =
		owner.watch && needsWatchReceipt(owner.status, data.params);
	return withLockedMeasurementParent(prisma, id, async (tx) => {
		const parent = await tx.encodingJob.findFirst({
			where: {
				id,
				...ownsMeasurement(owner, requireReceipt),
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
			select: {
				id: true,
				...(requireReceipt && {
					watchedObjects: { take: 2, select: { state: true } },
				}),
			},
		});
		if (!parent) return null;
		// A Watch marker alone cannot attest to the original upload.
		if (requireReceipt) {
			const receipts = parent.watchedObjects;
			if (
				receipts?.length !== 1 ||
				!receipts[0] ||
				!["SUBMITTED", "ERROR"].includes(receipts[0].state)
			)
				return null;
		}
		return tx.vmafJob.create({ data, select: { id: true } });
	});
}

/** Bind the actual PENDING claim, including delayed queue arrivals, to the
 * same Watch generation as the creator. Unstamped older reports still need
 * their original parent in an eligible state. */
export function watchMeasurementClaim(
	row: {
		encodingJobId: string | null;
		encodingJob?: {
			watchedObjects: { id: string }[];
			watchSourceDetached: boolean;
		} | null;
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
	if (generation === undefined && !stamped) {
		// Recheck provenance in the same statement that claims a VOD report.
		// A receipt can disappear between reading the row and its relations.
		return row.mode === "VOD" && row.encodingJobId && row.encodingJob
			? { encodingJob: { is: ordinaryEncoding } }
			: {};
	}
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
	const receipt = row.encodingJob?.watchedObjects;
	const receiptId = receipt?.[0]?.id;
	const requireReceipt = needsWatchReceipt(parentStatus, params);
	if (
		requireReceipt &&
		(row.encodingJob?.watchSourceDetached ||
			!receiptId ||
			receipt?.length !== 1)
	)
		return null;
	return {
		mode: "VOD",
		encodingJobId: row.encodingJobId,
		triggerKey: row.triggerKey,
		encodingJob: {
			is: {
				...ownsMeasurement(
					{
						watch: true,
						queueGeneration: generation,
						status: parentStatus,
					},
					requireReceipt,
				),
				...(requireReceipt &&
					receiptId && {
						watchedObjects: {
							some: { id: receiptId, state: { in: ["SUBMITTED", "ERROR"] } },
							every: { id: receiptId },
						},
					}),
			},
		},
	};
}
