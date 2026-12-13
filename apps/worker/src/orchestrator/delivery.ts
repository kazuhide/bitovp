import { type OrchestratorJob, watchDeliveryId } from "@bitovp/core";
import { autoTriggerKey, type Prisma } from "@bitovp/db";
import {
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

/** Only a Watch producer emits a generation. Never infer it from the job's
 * current value. The returned predicate must accompany the actual lease or
 * failure write, since a retry can commit after this snapshot is read. */
export function resolveDelivery(
	row: DeliveryRow,
	payload: OrchestratorJob,
	queueId: string | undefined,
): Delivery | null {
	const { encodingJobId: id, queueGeneration: generation } = payload;
	const current = watchGeneration(row);
	if (current === undefined) {
		if (generation !== undefined || queueId?.startsWith(`${id}-watch-`))
			return null;
		// An ordinary manifest-stop wake retains its original, unversioned
		// ID, but can only act on a persisted stop. A late failure after a
		// successful cleanup cannot fall through to fail a new encoding.
		if (queueId === manifestStopJobId(id)) {
			if (row.status !== "QUEUED" && row.status !== "RUNNING") return null;
			return {
				recovery: "MANIFEST_STOP",
				where: { status: row.status, AND: [roleManifestStopPendingWhere] },
				consume: {},
			};
		}
		return { where: {}, consume: {} };
	}
	if (generation !== current || !queueId) return null;
	const where = {
		queueGeneration: generation,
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

	const prefix = qcContinuationJobId(id, "", generation);
	if (
		generation === 0 ||
		!queueId.startsWith(prefix) ||
		row.watchHandoff != null ||
		row.qcOverriddenAt
	)
		return null;
	const measurement = queueId.slice(prefix.length);
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(measurement))
		return null;
	if (
		!(row.status === "AWAITING_QC" && row.watchContinuationId === null) &&
		!(
			row.status === "RUNNING" &&
			row.watchContinuationId === measurement &&
			row.attemptClaimedAt
		)
	)
		return null;
	return {
		generation,
		recovery: "POST_QC",
		measurement,
		where: {
			...where,
			status: row.status,
			qcOverriddenAt: null,
			...terminalAutomaticReport(id, measurement),
		},
		consume: {},
	};
}
