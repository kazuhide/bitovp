import { type AppPrismaClient, autoTriggerKey, type Prisma } from "@bitovp/db";
import type { RecoveryLookup } from "../tenant/queue";
import {
	watchMeasurementParent,
	withLockedWatchParent,
} from "./watch-measurement";

export const WATCH_MEASUREMENT_GRACE_MS = 5 * 60_000;
export const MISSING_WATCH_REPORT =
	"Watch Folder QC has no automatic measurement. Check the QC configuration and use Retry to resume the encoding.";
export const INTERRUPTED_WATCH_REPORT =
	"Watch Folder measurement was not started. Check the job history before requesting another measurement.";
const PAGE_SIZE = 100;

async function deliveryEnded(queue: RecoveryLookup, id: string) {
	const job = await queue.getJobForRecovery(id);
	if (!job) return true;
	if (job.id !== id || job.name !== "vmaf" || job.data?.vmafJobId !== id)
		return false;
	const state = await job.getState();
	return state === "failed" || state === "completed";
}

/** The gate can be parked before any report exists, so start at the parent.
 * Include Lab and manual retries on finished Watch jobs: a pending report
 * still owns the source receipt. Never re-enqueue measurement work here. */
export function createWatchMeasurementRecovery(
	prisma: AppPrismaClient,
	queue: RecoveryLookup,
) {
	let cursor: string | undefined;
	return async (now: Date) => {
		const lt = new Date(now.getTime() - WATCH_MEASUREMENT_GRACE_MS);
		const pending = {
			mode: "VOD",
			status: "PENDING",
			updatedAt: { lt },
		} satisfies Prisma.VmafJobWhereInput;
		const parents = await prisma.encodingJob.findMany({
			where: {
				...watchMeasurementParent,
				updatedAt: { lt },
				AND: [
					{
						OR: [
							{
								status: "AWAITING_QC",
								queueGeneration: { gt: 0 },
								qcOverriddenAt: null,
							},
							{
								status: { in: ["FINISHED", "ERROR", "QC_FAILED", "CANCELED"] },
								vmafJobs: { some: pending },
							},
						],
					},
				],
				...(cursor && { id: { gt: cursor } }),
			},
			select: {
				id: true,
				queueGeneration: true,
				status: true,
				updatedAt: true,
				vmafJobs: {
					where: {
						mode: "VOD",
						OR: [
							{ status: "PENDING" },
							{ triggerKey: { startsWith: "vod-auto:" } },
						],
					},
					select: { id: true, status: true, triggerKey: true, updatedAt: true },
				},
			},
			orderBy: { id: "asc" },
			take: PAGE_SIZE,
		});
		cursor = parents.length === PAGE_SIZE ? parents.at(-1)?.id : undefined;
		for (const {
			id,
			queueGeneration,
			status,
			updatedAt,
			vmafJobs,
		} of parents) {
			const owner = {
				...watchMeasurementParent,
				id,
				queueGeneration,
				status,
				updatedAt,
				...(status === "AWAITING_QC" && { qcOverriddenAt: null }),
			};
			const triggerKey = autoTriggerKey(id);
			if (
				status === "AWAITING_QC" &&
				!vmafJobs.some((report) => report.triggerKey === triggerKey)
			) {
				// Recheck absence after taking the same lock as the automatic
				// creator. A concurrent insert or a new generation wins.
				await withLockedWatchParent(prisma, id, async (tx) => {
					await tx.encodingJob.updateMany({
						where: {
							...owner,
							vmafJobs: { none: { mode: "VOD", triggerKey } },
						},
						data: { status: "ERROR", error: MISSING_WATCH_REPORT },
					});
				});
				continue;
			}
			for (const report of vmafJobs) {
				if (report.status !== "PENDING" || report.updatedAt >= lt) continue;
				try {
					if (!(await deliveryEnded(queue, report.id))) continue;
				} catch {
					// Hidden tenant jobs and unavailable queue state prove nothing.
					console.warn(
						"[vmaf] Watch measurement delivery could not be verified",
					);
					continue;
				}
				// The worker's PENDING -> RUNNING claim and this retirement
				// contend on the same report. Late Redis delivery cannot start
				// a retired measurement. The regular terminal sweep wakes gates.
				await withLockedWatchParent(prisma, id, async (tx) => {
					await tx.vmafJob.updateMany({
						where: {
							id: report.id,
							mode: "VOD",
							status: "PENDING",
							triggerKey: report.triggerKey,
							updatedAt: report.updatedAt,
							encodingJobId: id,
							encodingJob: { is: owner },
						},
						data: { status: "ERROR", error: INTERRUPTED_WATCH_REPORT },
					});
				});
			}
		}
	};
}
