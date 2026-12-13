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

export function unconfirmedVodEnqueue() {
	return jsonError(
		500,
		"Queue delivery could not be confirmed. Check the job status before retrying.",
		{
			code: "QUEUE_ACK_UNCONFIRMED",
		},
	);
}
