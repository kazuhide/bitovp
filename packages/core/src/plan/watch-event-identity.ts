import { z } from "zod";
import { watchEventTriggerFor } from "./watch-instantiate";

// Preserve already committed AWS receipts, which predate the provider tag.
const identity = z.union([
	z.strictObject({
		provider: z.literal("GCS_SERVICE_ACCOUNT"),
		generation: z.string().regex(/^[1-9]\d{0,19}$/),
	}),
	z.strictObject({
		provider: z.literal("AZURE_BLOB"),
		accountName: z.string().regex(/^[a-z0-9]{3,24}$/),
		etag: z.string().regex(/^0x[\da-f]+$/i),
		versionId: z.string().min(1).max(1024).optional(),
	}),
	z.strictObject({
		provider: z.literal("AWS_S3").default("AWS_S3"),
		etag: z.string().min(1),
		versionId: z.string().min(1).optional(),
		sequencer: z.string().optional(),
	}),
]);

export function watchEventIdentity(
	rule: { triggerMode: string; credential: { provider: string } },
	observation: { size: bigint | null; s3Event: unknown },
) {
	const parsed = identity.safeParse(observation.s3Event);
	if (
		observation.size === null ||
		observation.size <= 0n ||
		!parsed.success ||
		parsed.data.provider !== rule.credential.provider ||
		watchEventTriggerFor(parsed.data.provider) !== rule.triggerMode
	)
		return null;
	return parsed.data;
}

/** The GCS JSON SDK converts a generation to Number for a versioned GET.
 * S3-compatible and Azure drivers enforce If-Match on the reference. */
export function canPinWatchReference(
	provider: string,
	current: { generation?: string; etag?: string },
): boolean {
	if (provider === "GCS_SERVICE_ACCOUNT")
		return (
			!!current.generation &&
			/^[1-9]\d*$/.test(current.generation) &&
			Number.isSafeInteger(Number(current.generation))
		);
	const etag = current.etag?.trim();
	return !!etag && etag !== "*";
}

/** Check the current unversioned key. S3 records versioning even when
 * absent. Azure receipts always require the account and ETag, and can
 * additionally carry a Blob version if the sender reported one. */
export function compareWatchEvent(
	event: z.infer<typeof identity>,
	size: bigint,
	current: {
		size: number;
		etag?: string;
		generation?: string;
		versionId?: string;
	},
): "match" | "changed" | "unverified" {
	const actual =
		event.provider === "GCS_SERVICE_ACCOUNT"
			? current.generation
			: current.etag?.replace(/^"(.*)"$/, "$1");
	if (!actual || !Number.isSafeInteger(current.size)) return "unverified";
	const expected =
		event.provider === "GCS_SERVICE_ACCOUNT" ? event.generation : event.etag;
	if (
		actual !== expected ||
		BigInt(current.size) !== size ||
		(event.provider === "AWS_S3" && current.versionId !== event.versionId) ||
		(event.provider === "AZURE_BLOB" &&
			event.versionId !== undefined &&
			current.versionId !== event.versionId)
	)
		return "changed";
	return "match";
}
