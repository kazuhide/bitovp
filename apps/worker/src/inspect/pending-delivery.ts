import { QUEUE_NAMES } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import type { RecoveryLookup } from "../tenant/queue";
import { requireOrganizationId } from "../tenant/scope";

const PAGE_SIZE = 100;
const GRACE_MS = 120_000;
const CONFIRM_MS = 30_000;
const LOOKUP_MS = 2_000;
const select = {
	id: true,
	createdAt: true,
	handoffKind: true,
	handoffMissingSince: true,
	handoffGeneration: true,
} as const;

type Options = {
	prisma: AppPrismaClient;
	queue: RecoveryLookup & { name: string };
	live: boolean;
	clock?: () => Promise<Date>;
	owns?: () => Promise<boolean>;
};

async function check({ queue, live }: Options, id: string) {
	try {
		const job = await queue.getJobForRecovery(id);
		if (!job) return "missing";
		if (
			job.id !== id ||
			job.name !== (live ? "vmaf" : "storage-inspect") ||
			(live ? job.data?.vmafJobId : job.data?.storageInspectionId) !== id
		)
			return "unavailable";
		const state = await job.getState();
		if (state === "failed" || state === "completed") return "missing";
		return state === "unknown" ? "unavailable" : "present";
	} catch {
		// In particular, the tenant wrapper refuses a foreign envelope.
		return "unavailable";
	}
}

// The BullMQ client can wait for a reconnect. Never count an answer
// delayed by an outage as evidence against a delivery.
async function boundedCheck(options: Options, id: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			check(options, id),
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), LOOKUP_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** One cursor per tenant. Only the owner of this queue may run the sweep.
 * Observation is the default. No recovery path submits a second job. */
export function createPendingDeliverySweep(options: Options) {
	const { prisma, queue, live } = options;
	if (
		queue.name !== (live ? QUEUE_NAMES.vmafRunner : QUEUE_NAMES.storageInspect)
	)
		throw new Error("Wrong inspection recovery queue");
	const clock =
		options.clock ??
		(async () => {
			const [row] = await prisma.$queryRaw<
				{ now: Date }[]
			>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
			if (!row) throw new Error("Database time unavailable");
			return row.now;
		});
	let cursor: string | undefined;
	return async function sweep(
		enforce = process.env.BITOVP_INSPECTION_RECOVERY === "enforce",
	) {
		const organizationId = requireOrganizationId();
		const now = await clock();
		const page = {
			where: {
				organizationId,
				status: "PENDING" as const,
				createdAt: { lt: new Date(now.getTime() - GRACE_MS) },
				...(cursor && { id: { gt: cursor } }),
			},
			orderBy: { id: "asc" as const },
			take: PAGE_SIZE,
			select,
		};
		// Include pre-migration rows for visibility only. Never infer a
		// handoff from a pending VOD measurement or a historical timestamp.
		const rows = live
			? await prisma.vmafJob.findMany({
					...page,
					where: { ...page.where, mode: "LIVE" },
				})
			: await prisma.storageInspection.findMany(page);
		cursor = rows.length === PAGE_SIZE ? rows.at(-1)?.id : undefined;
		const stats = {
			organizationId,
			queue: queue.name,
			enforce,
			scanned: rows.length,
			oldestMs: 0,
			unavailable: 0,
			missing: 0,
			races: 0,
			retired: 0,
		};
		let timedOut = false;
		for (const row of rows) {
			stats.oldestMs = Math.max(
				stats.oldestMs,
				now.getTime() - row.createdAt.getTime(),
			);
			const { id, handoffKind, handoffMissingSince, handoffGeneration } = row;
			if (
				live
					? handoffKind !== "LIVE_VMAF"
					: handoffKind !== "STORAGE" && handoffKind !== "SLATE"
			)
				continue;
			const state = timedOut ? "timeout" : await boundedCheck(options, id);
			if (state === "timeout") timedOut = true;
			if (state === "unavailable" || state === "timeout") stats.unavailable++;
			if (state === "missing") stats.missing++;
			if (!enforce) continue;
			if (state !== "missing" && !handoffMissingSince) continue;
			// Stamp the first absence AFTER Redis answers. The second lookup
			// must have started at least 30s later, even with slow Redis.
			const retire = state === "missing" && handoffMissingSince !== null;
			if (retire && now.getTime() - handoffMissingSince.getTime() < CONFIRM_MS)
				continue;
			// Ownership can move between the beginning of a tenant scan and
			// the conditional write (dedicated and standard QC workers).
			if (retire && options.owns && !(await options.owns())) break;
			const where = {
				organizationId,
				id,
				handoffKind,
				handoffMissingSince,
				handoffGeneration,
				status: "PENDING" as const,
			};
			const data = {
				handoffGeneration: { increment: 1 },
				handoffMissingSince:
					state === "missing" && !retire ? await clock() : null,
				...(retire && {
					status: "ERROR" as const,
					handoffFailure: "QUEUE_DELIVERY_FAILED",
					error:
						"The queue did not deliver this request. Start a new check to retry.",
				}),
			};
			const { count } = live
				? await prisma.vmafJob.updateMany({
						where: { ...where, mode: "LIVE" },
						data,
					})
				: await prisma.storageInspection.updateMany({ where, data });
			if (count === 0) {
				stats.races++;
				const query = {
					where: { id, organizationId },
					select: { status: true },
				};
				if (live) await prisma.vmafJob.findUnique(query);
				else await prisma.storageInspection.findUnique(query);
			} else if (retire) stats.retired++;
		}
		if (rows.length) console.info("[inspection] pending delivery", stats);
		return stats;
	};
}
