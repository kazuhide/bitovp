import type { AppTransactionClient, Prisma, WatchedObject } from "@bitovp/db";

type Upload = Pick<WatchedObject, "watchRuleId" | "objectKey" | "contentId">;

// The receiver and poller generate the base content ID. Explicit re-arms
// append a suffix, including when the selected receipt is itself a re-arm.
const uploadId = (contentId: string) =>
	contentId.split("#rearm-", 1)[0] ?? contentId;

// A manually retried job can still have an ERROR receipt.
export const pendingWatchWork = {
	OR: [
		{ state: { in: ["SEEN", "STABLE"] } },
		{ state: "SUBMITTED", encodingJobId: null },
		{ encodingJob: { is: { status: { in: ["QUEUED", "RUNNING"] } } } },
	],
} satisfies Prisma.WatchedObjectWhereInput;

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
export async function watchRetryAllowed(
	tx: AppTransactionClient,
	link: Pick<WatchedObject, "watchRuleId" | "id">,
	organizationId: string,
	encodingJobId: string,
) {
	const [rule] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "WatchRule"
		WHERE id = ${link.watchRuleId}::uuid AND "organizationId" = ${organizationId}::uuid
		FOR UPDATE`;
	if (!rule) return false;
	// Use a fresh READ COMMITTED snapshot after a concurrent re-arm, reset or
	// rule deletion. Losing the original link cannot authorize this retry.
	const source = await tx.watchedObject.findFirst({
		where: {
			id: link.id,
			watchRuleId: link.watchRuleId,
			organizationId,
			encodingJobId,
		},
		select: {
			watchRuleId: true,
			objectKey: true,
			contentId: true,
			createdAt: true,
		},
	});
	if (!source) return false;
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
			id: { not: link.id },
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
	// installed. A different poll upload at the same key is independent.
	const sibling = await tx.watchedObject.findFirst({
		where: {
			watchRuleId: source.watchRuleId,
			objectKey: source.objectKey,
			id: { not: link.id },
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
