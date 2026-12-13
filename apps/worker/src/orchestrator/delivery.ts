import {
	type OrchestratorJob,
	ordinaryRecoveryId,
	watchDeliveryId,
} from "@bitovp/core";
import { autoTriggerKey, type Prisma } from "@bitovp/db";
import {
	continuationOwner,
	deliveryIdentity,
	manifestStopJobId,
	qcContinuationJobId,
	watchGeneration,
} from "./delivery-identity";
import { roleManifestStopPendingWhere } from "./manifest-stop-recovery";

export const deliveryFields = {
	...deliveryIdentity,
	status: true,
	attemptClaimedAt: true,
	qcOverriddenAt: true,
	fileQcPublicationPhase: true,
} satisfies Prisma.EncodingJobSelect;

type DeliveryRow = Prisma.EncodingJobGetPayload<{
	select: typeof deliveryFields;
}>;
type Delivery = {
	generation?: number;
	recovery?: "MANIFEST_STOP" | "POST_QC";
	measurement?: string;
	rollbackOverride?: boolean;
	where: Prisma.EncodingJobWhereInput;
	consume: { watchHandoff?: null; watchContinuationId?: null };
};

export function terminalAutomaticReport(id: string, measurement: string) {
	return {
		vmafJobs: {
			some: {
				id: measurement,
				mode: "VOD",
				triggerKey: autoTriggerKey(id),
				status: { in: ["FINISHED", "ERROR"] },
			},
		},
	} satisfies Prisma.EncodingJobWhereInput;
}

const measurementId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function continuationDelivery(
	row: DeliveryRow,
	id: string,
	queueId: string,
): Delivery | null {
	const owner = continuationOwner(row);
	const prefix = qcContinuationJobId(id, "", owner);
	if (
		owner.queueGeneration <= 0 ||
		!queueId.startsWith(prefix) ||
		row.watchHandoff != null ||
		row.qcOverriddenAt ||
		row.fileQcPublicationPhase
	)
		return null;
	const measurement = queueId.slice(prefix.length);
	if (!measurementId.test(measurement)) return null;
	// A pre-upgrade RUNNING delivery may lack the marker. Only the actual
	// legacy wake for its current terminal report can install it on claim.
	// Never infer an owner from the absence of a queue job.
	const legacyWake =
		!owner.watch &&
		owner.queueGeneration === 1 &&
		row.watchContinuationId === null;
	if (
		!(row.status === "AWAITING_QC" && row.watchContinuationId === null) &&
		!(
			row.status === "RUNNING" &&
			(row.watchContinuationId === measurement || legacyWake) &&
			row.attemptClaimedAt
		)
	)
		return null;
	return {
		...(owner.watch && { generation: owner.queueGeneration }),
		recovery: "POST_QC",
		measurement,
		where: {
			queueGeneration: row.queueGeneration,
			watchSourceDetached: row.watchSourceDetached,
			watchHandoff: null,
			watchContinuationId: row.watchContinuationId,
			status: row.status,
			qcOverriddenAt: null,
			...terminalAutomaticReport(id, measurement),
		},
		consume: {},
	};
}

// Ordinary producers retain their unversioned payload. A generation CAS
// protects the gap between read and write, but the ID must also prove the
// delivery was current before that read. Only migrated rows use generation 1.
function ordinaryDelivery(
	row: DeliveryRow,
	id: string,
	queueId: string | undefined,
): Delivery | null {
	const { queueGeneration } = row;
	const where = {
		queueGeneration,
		watchSourceDetached: row.watchSourceDetached,
		watchContinuationId: row.watchContinuationId,
	};
	if (queueId === manifestStopJobId(id)) {
		if (row.status !== "QUEUED" && row.status !== "RUNNING") return null;
		return {
			recovery: "MANIFEST_STOP",
			where: {
				...where,
				status: row.status,
				AND: [roleManifestStopPendingWhere],
			},
			consume: { watchContinuationId: null },
		};
	}
	if (queueId?.startsWith(qcContinuationJobId(id, "", continuationOwner(row))))
		return continuationDelivery(row, id, queueId);
	if (
		row.watchContinuationId != null ||
		(queueId !== undefined && row.status === "AWAITING_QC")
	)
		return null;
	if (queueId === `${id}-file-qc-delivery`) {
		return row.fileQcPublicationPhase && queueGeneration <= 1
			? { where, consume: {} }
			: null;
	}
	// Direct processor calls without a BullMQ ID can only represent the
	// initial attempt. A failed notification always requires the real ID.
	if (queueId === undefined)
		return queueGeneration > 0 ? null : { where, consume: {} };
	if (queueGeneration === 0 || queueGeneration === 1) {
		const legacy =
			queueGeneration === 1 &&
			queueId.startsWith(`${id}-`) &&
			/^(?:retry|qc-override)-[1-9][0-9]*$/.test(queueId.slice(id.length + 1));
		return queueId === id || legacy ? { where, consume: {} } : null;
	}
	if (queueGeneration >= 2 && !row.fileQcPublicationPhase) {
		if (queueId === ordinaryRecoveryId(id, queueGeneration, "RETRY"))
			return { where, consume: {} };
		if (
			row.qcOverriddenAt &&
			queueId === ordinaryRecoveryId(id, queueGeneration, "QC_OVERRIDE")
		)
			return {
				where: { ...where, qcOverriddenAt: row.qcOverriddenAt },
				consume: {},
			};
	}
	return null;
}

/** Only a Watch producer emits a generation in the payload. Never infer it from the job's
 * current value. The returned predicate must accompany the actual lease or
 * failure write, since a retry can commit after this snapshot is read. */
export function resolveDelivery(
	row: DeliveryRow,
	payload: OrchestratorJob,
	queueId: string | undefined,
): Delivery | null {
	const { encodingJobId: id, queueGeneration: generation } = payload;
	const current = watchGeneration(row);
	if (current === undefined)
		return generation === undefined ? ordinaryDelivery(row, id, queueId) : null;
	if (generation !== current || !queueId) return null;
	const where = {
		queueGeneration: generation,
		watchSourceDetached: row.watchSourceDetached,
		watchHandoff: row.watchHandoff,
		watchContinuationId: row.watchContinuationId,
	};
	if (queueId === manifestStopJobId(id, generation)) {
		// A durable stop can take over an interrupted continuation or a
		// canceled queued retry. Its own sweep retains responsibility for STOP.
		if (row.status !== "QUEUED" && row.status !== "RUNNING") return null;
		return {
			generation,
			recovery: "MANIFEST_STOP",
			where: {
				...where,
				status: row.status,
				AND: [roleManifestStopPendingWhere],
			},
			consume: { watchHandoff: null, watchContinuationId: null },
		};
	}
	if (queueId === watchDeliveryId(id, generation)) {
		if (
			row.watchContinuationId != null ||
			(row.status !== "QUEUED" && row.status !== "RUNNING")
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
		// A consumer may die after clearing its handoff but before RUNNING.
		// A queued retry of a prior override and an interrupted override then
		// share the same evidence. Require a fresh, audited decision on failure.
		const claimedOverride =
			generation > 0 &&
			row.status === "QUEUED" &&
			row.watchHandoff === null &&
			row.attemptClaimedAt != null &&
			row.qcOverriddenAt != null;
		return {
			generation,
			rollbackOverride: row.watchHandoff === "QC_OVERRIDE" || claimedOverride,
			where: {
				...where,
				...(claimedOverride && {
					status: "QUEUED",
					attemptClaimedAt: row.attemptClaimedAt,
					qcOverriddenAt: row.qcOverriddenAt,
				}),
				...(pending && { status: "QUEUED", attemptClaimedAt: null }),
			},
			consume: { watchHandoff: null },
		};
	}

	return continuationDelivery(row, id, queueId);
}
