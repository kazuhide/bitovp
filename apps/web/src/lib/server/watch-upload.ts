import { watchDeliveryId } from "@bitovp/core";
import type { AppTransactionClient, Prisma, WatchedObject } from "@bitovp/db";
import type { getServerContext } from "./context";
import { unclaimedVodAttempt } from "./vod-enqueue";
import {
	inspectPollSource,
	type PollCheck,
	pollSourceConflict,
	uploadId,
	watchReceiptFields,
} from "./watch-poll-source";

type Upload = Pick<WatchedObject, "watchRuleId" | "objectKey" | "contentId">;

// A manually retried job can still have an ERROR receipt.
const activeReservations = [
	{ state: "SUBMITTED", encodingJobId: null },
	{
		encodingJob: {
			is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
		},
	},
] satisfies Prisma.WatchedObjectWhereInput[];

export const pendingWatchWork = {
	OR: [{ state: { in: ["SEEN", "STABLE"] } }, ...activeReservations],
} satisfies Prisma.WatchedObjectWhereInput;

export const watchRetryMessages = {
	WATCH_SOURCE_CHANGED:
		"The watched file was replaced or its upload history is ambiguous. Wait for the latest upload to pass the rule's stability checks.",
	WATCH_SOURCE_UNVERIFIED:
		"The current watched file could not be verified. Check the storage account, object size and modification time before retrying.",
	WATCH_RECEIPT_MISSING:
		"This watch-folder job has lost its upload history. Check for a replacement job and verify the source and outputs before creating a new job.",
	WATCH_UPLOAD_CHANGED:
		"This watch-folder upload was re-armed or its receipt changed. Check its latest job before retrying.",
	WATCH_RULE_DISABLED: "Enable this watch-folder rule before retrying its job.",
	WATCH_RULE_CAPACITY:
		"This watch folder has reached its concurrency limit. Wait for a slot before retrying.",
	WATCH_OBJECT_BUSY:
		"This watch folder is already processing the same object key. Wait for that job to finish before retrying.",
};

export const watchJobFields = {
	id: true,
	organizationId: true,
	status: true,
	createdBy: true,
	queueGeneration: true,
	watchHandoff: true,
	watchedObjects: { select: { id: true, watchRuleId: true }, take: 2 },
} satisfies Prisma.EncodingJobSelect;

type WatchJob = Prisma.EncodingJobGetPayload<{ select: typeof watchJobFields }>;
type WatchConflict = keyof typeof watchRetryMessages;

/** Deleting the rule or resetting watch history removes the receipt, but
 * the worker's creation marker remains on the original encoding job. */
export function isWatchJob(job: WatchJob) {
	return (
		job.watchedObjects.length > 0 ||
		job.createdBy === "worker:watch-sweep" ||
		job.createdBy === "worker:watch"
	);
}

/** Recheck the VMAF retry's pointer after taking the job lock. */
export function sameWatchAttempt(before: WatchJob, current: WatchJob) {
	return (
		before.id === current.id &&
		before.organizationId === current.organizationId &&
		before.createdBy === current.createdBy &&
		before.status === current.status &&
		before.queueGeneration === current.queueGeneration &&
		before.watchHandoff === current.watchHandoff &&
		before.watchedObjects.length === current.watchedObjects.length &&
		before.watchedObjects.length <= 1 &&
		before.watchedObjects[0]?.id === current.watchedObjects[0]?.id &&
		before.watchedObjects[0]?.watchRuleId ===
			current.watchedObjects[0]?.watchRuleId
	);
}

/** Retry and override share the same generation, upload and capacity checks.
 * Queue I/O and auditing follow the committed claim. */
export async function claimVodRecovery(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	job: WatchJob,
	status: "ERROR" | "QC_FAILED",
	data: Prisma.EncodingJobUpdateManyMutationInput,
): Promise<
	| { count: number; handoff?: "RETRY" | "QC_OVERRIDE" }
	| { conflict: WatchConflict }
> {
	const { prisma } = ctx;
	const [link] = job.watchedObjects;
	const where: Prisma.EncodingJobWhereInput = {
		id: job.id,
		status,
		queueGeneration: job.queueGeneration,
		createdBy: job.createdBy,
		...(status === "ERROR" ? { remoteStopRequestedAt: null } : {}),
		watchedObjects: link ? { some: link, every: link } : { none: {} },
	};
	if (!link) {
		if (isWatchJob(job)) return { conflict: "WATCH_RECEIPT_MISSING" };
		return prisma.encodingJob.updateMany({ where, data });
	}
	const handoff = status === "ERROR" ? "RETRY" : "QC_OVERRIDE";
	const proof =
		status === "ERROR" ? await inspectPollSource(ctx, link, job.id) : undefined;
	return prisma.$transaction(
		async (tx) => {
			const conflict = await watchRetryConflict(tx, job, proof);
			if (conflict) return { conflict };
			const { count } = await tx.encodingJob.updateMany({
				where: { ...where, watchHandoff: null, attemptClaimedAt: null },
				data: { ...data, watchHandoff: handoff },
			});
			return { count, handoff };
		},
		{ isolationLevel: "ReadCommitted" },
	);
}

/** Only the unclaimed generation whose handoff failed can be rolled back. */
export function recoveryDelivery(
	job: WatchJob,
	handoff?: "RETRY" | "QC_OVERRIDE",
) {
	const generation = job.queueGeneration + 1;
	const attempt = unclaimedVodAttempt(job.id, generation);
	return {
		data: handoff
			? { encodingJobId: job.id, queueGeneration: generation }
			: { encodingJobId: job.id },
		jobId: handoff
			? watchDeliveryId(job.id, generation)
			: `${job.id}-${job.status === "ERROR" ? "retry" : "qc-override"}-${Date.now()}`,
		rollbackWhere: handoff ? { ...attempt, watchHandoff: handoff } : attempt,
		rollbackData: handoff ? { watchHandoff: null } : {},
	};
}

function rearmScope(source: Upload) {
	return {
		watchRuleId: source.watchRuleId,
		objectKey: source.objectKey,
		contentId: { startsWith: `${uploadId(source.contentId)}#rearm-` },
	};
}

/** Read after locking the rule. */
export function latestWatchRearm(tx: AppTransactionClient, source: Upload) {
	return tx.watchedObject.findFirst({
		where: rearmScope(source),
		orderBy: { createdAt: "desc" },
		select: { createdAt: true },
	});
}

/** The caller claims the retry inside the same transaction, before enqueue. */
export async function watchRetryConflict(
	tx: AppTransactionClient,
	job: WatchJob,
	proof?: PollCheck,
): Promise<WatchConflict | null> {
	const { id: encodingJobId, organizationId, watchedObjects } = job;
	const [link] = watchedObjects;
	if (!link) return "WATCH_RECEIPT_MISSING";
	if (watchedObjects.length !== 1 || job.watchHandoff != null)
		return "WATCH_UPLOAD_CHANGED";
	const [rule] = await tx.$queryRaw<
		{ enabled: boolean; maxConcurrentJobs: number }[]
	>`
		SELECT CASE WHEN "triggerMode" = 'POLL' THEN enabled ELSE "eventEnabled" END AS enabled,
			"maxConcurrentJobs" FROM "WatchRule"
		WHERE id = ${link.watchRuleId}::uuid AND "organizationId" = ${organizationId}::uuid
		FOR UPDATE`;
	if (!rule) return "WATCH_UPLOAD_CHANGED";
	if (!rule.enabled) return "WATCH_RULE_DISABLED";
	// Use a fresh READ COMMITTED snapshot after a concurrent re-arm, reset or
	// rule deletion. Losing the original link cannot authorize this retry.
	const source = await tx.watchedObject.findFirst({
		where: {
			id: link.id,
			watchRuleId: link.watchRuleId,
			organizationId,
			encodingJobId,
			state: { in: ["SUBMITTED", "ERROR"] },
		},
		select: watchReceiptFields,
	});
	if (!source || !(await isCurrentWatchUpload(tx, source, link.id)))
		return "WATCH_UPLOAD_CHANGED";
	// Match the worker's admission checks. Even an unlinked SUBMITTED row
	// holds a slot, and a newer POLL upload can still occupy the same key.
	const active = await tx.watchedObject.findMany({
		where: {
			watchRuleId: link.watchRuleId,
			state: { in: ["SUBMITTED", "ERROR"] },
			OR: activeReservations,
		},
		select: { objectKey: true },
		take: rule.maxConcurrentJobs,
	});
	if (active.length >= rule.maxConcurrentJobs) return "WATCH_RULE_CAPACITY";
	if (active.some(({ objectKey }) => objectKey === source.objectKey))
		return "WATCH_OBJECT_BUSY";
	return pollSourceConflict(
		tx,
		source,
		job.status === "ERROR" ? (proof ?? "WATCH_SOURCE_UNVERIFIED") : undefined,
	);
}

async function isCurrentWatchUpload(
	tx: AppTransactionClient,
	source: Upload & Pick<WatchedObject, "createdAt">,
	receiptId: string,
) {
	const latest = await latestWatchRearm(tx, source);
	const root = uploadId(source.contentId);
	if (source.contentId === root) return !latest;
	if (latest?.createdAt.getTime() !== source.createdAt.getTime()) return false;
	// Legacy timestamps can tie. A nested re-arm appends another suffix,
	// so only the last suffix dates the attempt. Reject unresolved ties.
	const peers = await tx.watchedObject.findMany({
		where: {
			...rearmScope(source),
			createdAt: source.createdAt,
			id: { not: receiptId },
		},
		select: { contentId: true },
	});
	const suffix = (id: string) => Number(id.split("#rearm-").at(-1));
	for (const { contentId } of peers) {
		if (source.contentId.startsWith(`${contentId}#rearm-`)) continue;
		if (
			contentId.startsWith(`${source.contentId}#rearm-`) ||
			!(suffix(contentId) < suffix(source.contentId))
		)
			return false;
	}
	// An older retry may already be running from before this guard was
	// installed. Distinct uploads are checked separately against capacity.
	const sibling = await tx.watchedObject.findFirst({
		where: {
			watchRuleId: source.watchRuleId,
			objectKey: source.objectKey,
			id: { not: receiptId },
			OR: [
				{ contentId: root },
				{ contentId: { startsWith: `${root}#rearm-` } },
			],
			AND: pendingWatchWork,
		},
		select: { id: true },
	});
	return !sibling;
}
