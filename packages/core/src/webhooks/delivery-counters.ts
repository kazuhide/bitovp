/** One small, expiring hash per organization and UTC hour. No receiver URLs,
 * token hashes, payloads, provider IDs or HTTP headers are used as labels. */
export const webhookOutcomes = [
	"accepted",
	"duplicates",
	"signatureRejected",
	"limited",
	"invalid",
	"failed",
	"processingFailures",
] as const;
export type WebhookOutcome = (typeof webhookOutcomes)[number];
export function webhookCounterWindow(organizationId: string, at: number) {
	const hour = Math.floor(at / 3_600_000);
	return {
		key: `bitovp:webhook-outcomes:v1:${organizationId}:${hour}`,
		since: new Date(hour * 3_600_000).toISOString(),
	};
}
export async function incrementWebhookCounter(
	redis: {
		eval(
			script: string,
			numKeys: number,
			key: string,
			field: string,
		): Promise<unknown>;
	},
	organizationId: string,
	outcome: WebhookOutcome,
	at = Date.now(),
) {
	const { key } = webhookCounterWindow(organizationId, at);
	await redis.eval(
		"redis.call('HINCRBY',KEYS[1],ARGV[1],1) return redis.call('EXPIRE',KEYS[1],7200)",
		1,
		key,
		outcome,
	);
}
