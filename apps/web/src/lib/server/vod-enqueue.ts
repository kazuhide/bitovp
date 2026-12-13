import type { AppPrismaClient } from "@bitovp/db";
import { jsonError } from "./http";

/** A rejected Redis call can mean the reply was lost. The worker takes
 * its lease while the row is still QUEUED, and a newer retry can already
 * be back in QUEUED. Only revert the exact unclaimed attempt we sent. */
export function unclaimedVodAttempt(id: string, queueGeneration: number) {
	return {
		id,
		status: "QUEUED" as const,
		queueGeneration,
		attemptClaimedAt: null,
	};
}

/** Called after creation commits. Only the exact rollback proves this
 * handoff failed. A worker, later attempt or deletion can already own the
 * outcome, and a failed recovery write proves nothing about queue delivery. */
export async function markInitialVodEnqueueFailed(
	prisma: Pick<AppPrismaClient, "encodingJob">,
	jobId: string,
): Promise<"retained" | undefined> {
	try {
		const { count } = await prisma.encodingJob.updateMany({
			where: unclaimedVodAttempt(jobId, 0),
			data: { status: "ERROR", error: "Enqueue failed — retry the job" },
		});
		if (count === 1) return undefined;
	} catch {
		console.error(
			"[api] Could not establish the initial queue handoff for job",
			jobId,
		);
	}
	return "retained";
}

export function unconfirmedVodEnqueue() {
	return jsonError(
		500,
		"Queue delivery could not be confirmed. Check the job status before retrying.",
		{
			code: "QUEUE_ACK_UNCONFIRMED",
		},
	);
}
