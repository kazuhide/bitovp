import { watchDeliveryId } from "@bitovp/core";
import type { RecoveryLookup } from "../tenant/queue";

export type WatchQueueState = "MISSING" | "ACTIVE" | "TERMINAL";

/** BullMQ retains terminal records under their original job IDs. Re-adding
 * that ID is a no-op. Never mutate a retained record to force a replay. */
export async function watchQueueState(
	queue: RecoveryLookup,
	id: string,
	queueGeneration = 0,
): Promise<WatchQueueState> {
	const deliveryId = watchDeliveryId(id, queueGeneration);
	const job = await queue.getJobForRecovery(deliveryId);
	if (!job) return "MISSING";
	if (
		job.id !== deliveryId ||
		job.name !== "orchestrate" ||
		job.data?.encodingJobId !== id ||
		(job.data.queueGeneration !== queueGeneration &&
			!(queueGeneration === 0 && job.data.queueGeneration === undefined))
	)
		throw new Error("Watch queue record does not match the linked encoding");
	switch (await job.getState()) {
		case "failed":
		case "completed":
			return "TERMINAL";
		case "active":
		case "delayed":
		case "waiting":
		case "waiting-children":
		case "prioritized":
			return "ACTIVE";
		default:
			// The record could have disappeared between getJob and getState.
			// Wait for a conclusive read before replacing or failing anything.
			throw new Error("Watch queue state is uncertain");
	}
}
