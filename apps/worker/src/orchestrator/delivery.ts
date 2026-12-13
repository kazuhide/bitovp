import { type OrchestratorJob, watchDeliveryId } from "@bitovp/core";
import { autoTriggerKey, type Prisma } from "@bitovp/db";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";

export const deliveryRelations = {
	watchedObjects: { select: { id: true }, take: 1 },
} satisfies Prisma.EncodingJobInclude;

export const deliveryFields = {
	...deliveryRelations,
	createdBy: true,
	status: true,
	attemptClaimedAt: true,
	queueGeneration: true,
	watchHandoff: true,
	qcOverriddenAt: true,
} satisfies Prisma.EncodingJobSelect;

type DeliveryRow = Prisma.EncodingJobGetPayload<{
	select: typeof deliveryFields;
}>;
type Delivery = {
	generation?: number;
	recovery?: boolean;
	rollbackOverride?: boolean;
	where: Prisma.EncodingJobWhereInput;
	consume: { watchHandoff?: null };
};

/** Only a Watch producer emits a generation. Never infer it from the job's
 * current value. The returned predicate must accompany the actual lease or
 * failure write, since a retry can commit after this snapshot is read. */
export function resolveDelivery(
	row: DeliveryRow,
	payload: OrchestratorJob,
	queueId: string | undefined,
): Delivery | null {
	const { encodingJobId: id, queueGeneration: generation } = payload;
	const watch =
		row.createdBy === "worker:watch-sweep" ||
		row.createdBy === "worker:watch" ||
		!!row.watchedObjects?.length ||
		row.watchHandoff != null;
	if (!watch)
		return generation === undefined && !queueId?.startsWith(`${id}-watch-`)
			? { where: {}, consume: {} }
			: null;
	if (generation !== undefined) {
		if (
			generation !== row.queueGeneration ||
			queueId !== watchDeliveryId(id, generation)
		)
			return null;
		// A stalled delivery can return after the first claim consumed the
		// handoff, even before the row left QUEUED. It must still own the
		// generation and contend through the normal lease predicate.
		const pending =
			row.status === "QUEUED" && !row.attemptClaimedAt && generation > 0;
		if (
			pending
				? row.watchHandoff !== "RETRY" && row.watchHandoff !== "QC_OVERRIDE"
				: row.watchHandoff != null
		)
			return null;
		return {
			generation,
			rollbackOverride: row.watchHandoff === "QC_OVERRIDE",
			where: {
				queueGeneration: generation,
				watchHandoff: row.watchHandoff,
				...(pending && { status: "QUEUED", attemptClaimedAt: null }),
			},
			consume: { watchHandoff: null },
		};
	}
	// Recovery producers carry no generation. They can act only on the
	// current durable intent, never as an initial delivery or a retry. No
	// generic failure callback can claim the generation from a recovery ID.
	if (!queueId || row.watchHandoff != null) return null;
	const where = { queueGeneration: row.queueGeneration, watchHandoff: null };
	if (queueId === `${id}-manifest-stop`) {
		return {
			generation: row.queueGeneration,
			recovery: true,
			where: { ...where, AND: [roleManifestStopPendingWhere] },
			consume: {},
		};
	}
	const prefix = `${id}-resume-post-qc-`;
	if (
		!queueId.startsWith(prefix) ||
		row.qcOverriddenAt ||
		(row.status !== "AWAITING_QC" &&
			!(row.status === "RUNNING" && row.attemptClaimedAt))
	)
		return null;
	const measurement = queueId.slice(prefix.length);
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(measurement))
		return null;
	return {
		generation: row.queueGeneration,
		recovery: true,
		where: {
			...where,
			status: row.status,
			qcOverriddenAt: null,
			vmafJobs: {
				some: {
					id: measurement,
					mode: "VOD",
					triggerKey: autoTriggerKey(id),
					status: { in: ["FINISHED", "ERROR"] },
				},
			},
		},
		consume: {},
	};
}
