import "server-only";

import type { AppPrismaClient } from "@bitovp/db";

export const ENCODING_JOB_NOT_CANCELABLE =
	"Job is not cancelable (already finished, canceled, or canceling)";

/** Atomically request cancellation while the worker can still honor it. */
export async function requestEncodingJobCancellation(
	prisma: Pick<AppPrismaClient, "encodingJob">,
	id: string,
) {
	const { count } = await prisma.encodingJob.updateMany({
		where: {
			id,
			status: { in: ["QUEUED", "RUNNING"] },
			cancelRequested: false,
			OR: [
				{ fileQcPublicationPhase: null },
				{ fileQcPublicationPhase: { not: "PROMOTING" } },
			],
		},
		data: { cancelRequested: true },
	});
	return count > 0;
}
