import type { Prisma } from "../generated/client";
import type { AppTransactionClient } from "./client";

/** A scan can use a different key while a measurement reads this one's
 * outputs. The measurement does not consume an additional encoding slot. */
export const watchMeasurementReservation = {
	encodingJob: {
		is: {
			vmafJobs: {
				some: { mode: "VOD", status: { in: ["PENDING", "RUNNING"] } },
			},
		},
	},
} satisfies Prisma.WatchedObjectWhereInput;

function root(contentId: string) {
	return contentId.split("#rearm-", 1)[0] ?? contentId;
}

// Older installations could create multiple re-arms in the same millisecond.
// A nested re-arm follows its ancestor. For parallel re-arms the final suffix
// must establish a strict order, or the output owner is ambiguous.
function precedes(peer: string, current: string) {
	if (root(peer) !== root(current)) return false;
	if (current.startsWith(`${peer}#rearm-`)) return true;
	if (peer.startsWith(`${current}#rearm-`)) return false;
	const suffix = (id: string) => Number(/#rearm-(\d+)$/.exec(id)?.[1]);
	const a = suffix(peer);
	const b = suffix(current);
	return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a < b;
}

/**
 * A second encoding can replace the QC mirror even for an unchanged upload.
 * Serialize a FINISHED job's measurement admission with re-arm and dispatch.
 * Use READ COMMITTED, before locking the encoding, and create or claim the
 * measurement in this transaction. Never hold the rule across storage I/O.
 * The second statement sees receipts committed while the rule lock waited.
 * Source identity and the parent generation are separate caller checks.
 */
export async function watchMeasurementOutput(
	tx: AppTransactionClient,
	encodingJobId: string,
): Promise<"current" | "superseded" | "missing"> {
	const locked = await tx.$queryRaw<{ id: string; watchRuleId: string }[]>`
		SELECT receipt.id, rule.id AS "watchRuleId"
		FROM "WatchRule" AS rule
		JOIN "WatchedObject" AS receipt ON receipt."watchRuleId" = rule.id
			AND receipt."organizationId" = rule."organizationId"
		WHERE receipt."encodingJobId" = ${encodingJobId}::uuid
		ORDER BY rule.id, receipt.id LIMIT 2 FOR UPDATE OF rule`;
	const [link] = locked;
	if (!link) return "missing";
	if (locked.length !== 1) return "superseded";
	const records = await tx.watchedObject.findMany({
		where: { encodingJobId },
		take: 2,
		select: {
			id: true,
			watchRuleId: true,
			objectKey: true,
			contentId: true,
			createdAt: true,
			state: true,
			encodingJob: { select: { watchSourceDetached: true, createdAt: true } },
		},
	});
	const [source] = records;
	if (
		!source ||
		records.length !== 1 ||
		source.id !== link.id ||
		source.watchRuleId !== link.watchRuleId ||
		!source.encodingJob ||
		source.encodingJob.watchSourceDetached ||
		(source.state !== "SUBMITTED" && source.state !== "ERROR")
	)
		return "superseded";
	const other = {
		watchRuleId: source.watchRuleId,
		objectKey: source.objectKey,
		id: { not: source.id },
	};
	const newer = await tx.watchedObject.findFirst({
		where: {
			...other,
			OR: [
				// A reservation can already be in flight before the job is linked.
				{ state: "SUBMITTED", encodingJobId: null },
				{ createdAt: { gt: source.createdAt } },
				{
					encodingJob: {
						is: { createdAt: { gt: source.encodingJob.createdAt } },
					},
				},
				{
					encodingJob: {
						is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
					},
				},
				watchMeasurementReservation,
			],
		},
		select: { id: true },
	});
	if (newer) return "superseded";
	const peers = await tx.watchedObject.findMany({
		where: { ...other, createdAt: source.createdAt },
		select: { contentId: true },
	});
	return peers.every((peer) => precedes(peer.contentId, source.contentId))
		? "current"
		: "superseded";
}
