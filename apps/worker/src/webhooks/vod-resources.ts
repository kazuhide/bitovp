import { webhookResourceIds } from "@bitovp/core";

/** The worker may subscribe to, and accept receipts for, the same resources. */
export function vodWebhookResources(job: {
	stepLog: unknown;
	bitmovinEncodingId: string | null;
	bitmovinAccountId: string | null;
	bitmovinAccount: { resourceScopeVersion: string } | null;
}): { encodingIds: string[]; manifestIds: string[] } {
	const account = job.bitmovinAccountId;
	const version = job.bitmovinAccount?.resourceScopeVersion;
	if (!account || !version) return { encodingIds: [], manifestIds: [] };
	const { encodingIds, manifestIds } = webhookResourceIds(
		job.stepLog,
		account,
		version,
	);
	const single = job.bitmovinEncodingId;
	if (!single) return { encodingIds, manifestIds };
	// The single-ID column predates journal account stamps. A recorded
	// conflicting scope always vetoes this historical fallback.
	const conflicting =
		Array.isArray(job.stepLog) &&
		job.stepLog.some(
			(step) =>
				step?.kind === "CREATE_ENCODING" &&
				step.status === "DONE" &&
				step.resourceId === single &&
				step.resourceAccount != null &&
				(step.resourceAccount.id !== account ||
					step.resourceAccount.version !== version),
		);
	return { encodingIds: conflicting ? [] : [single], manifestIds };
}
