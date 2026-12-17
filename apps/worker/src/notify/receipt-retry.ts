import {
	tenantQueueEnvelopeSchema,
	verifiedWebhookJobSchema,
} from "@bitovp/core";
import { DelayedError, type Job, UnrecoverableError } from "bullmq";
import { INACTIVE_ORGANIZATION_ERROR } from "../tenant/admission";

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/** The database receipt is pending until consumption succeeds. Persist a
 * delayed retry in the queue even when a transient outage lasts longer than
 * the normal job attempt allowance. This watches only work that failed. */
export function withPendingReceiptRetry<T>(
	consume: (job: Job) => Promise<T>,
	onRetry?: (organizationId: string) => void,
) {
	return async (job: Job): Promise<T> => {
		try {
			return await consume(job);
		} catch (error) {
			if (
				!job.token ||
				error instanceof UnrecoverableError ||
				error instanceof DelayedError ||
				(error instanceof Error &&
					error.message === INACTIVE_ORGANIZATION_ERROR)
			)
				throw error;
			const envelope = tenantQueueEnvelopeSchema.safeParse(job.data);
			if (!envelope.success) throw error;
			const work = verifiedWebhookJobSchema.safeParse(envelope.data.payload);
			if (!work.success || work.data.kind !== "receipt") throw error;

			onRetry?.(envelope.data.organizationId);
			const attempt = Math.min(6, Math.max(0, job.attemptsStarted - 1));
			const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** attempt);
			await job.moveToDelayed(Date.now() + delay, job.token);
			if (attempt === 0)
				console.warn(
					"[dispatch] verified receipt delayed after processing failure",
				);
			throw new DelayedError();
		}
	};
}
