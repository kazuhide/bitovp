import { webhookResourceAccount, webhookResourceIds } from "@bitovp/core";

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
	// Pre-versioned single-ID jobs have no stamp. A known conflict always
	// vetoes the column fallback, including AISA Live resolutions.
	const owns = (id: string) => {
		const stamp = webhookResourceAccount(job.stepLog, id);
		return (
			stamp === undefined ||
			(stamp !== "conflict" &&
				stamp.id === account &&
				stamp.version === version)
		);
	};
	return {
		encodingIds: (single ? [single] : encodingIds).filter(owns),
		manifestIds: manifestIds.filter(owns),
	};
}
