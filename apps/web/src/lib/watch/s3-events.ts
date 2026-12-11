import { isManagedEditingObjectKey, watchObjectExtension } from "@bitovp/core";
import { z } from "zod";

const objectCreated = new Set([
	"ObjectCreated:Put",
	"ObjectCreated:Post",
	"ObjectCreated:Copy",
	"ObjectCreated:CompleteMultipartUpload",
]);

const objectRecord = z.object({
	eventVersion: z.string().regex(/^2\.\d+$/),
	s3: z.object({
		bucket: z.object({ name: z.string().min(1).max(255) }),
		object: z.object({
			key: z.string().min(1).max(3072),
			size: z.number().int().nonnegative(),
			eTag: z.string().regex(/^[\x21\x23-\x7e]{1,128}$/),
			versionId: z.string().min(1).max(1024).nullish(),
			sequencer: z.string().regex(/^[0-9a-f]{1,128}$/i),
		}),
	}),
});
const recordEnvelope = z.object({
	Records: z
		.array(
			z
				.object({
					eventSource: z.string(),
					eventName: z.string(),
				})
				.passthrough(),
		)
		.min(1)
		.max(25),
});
const s3TestEvent = z.object({
	Service: z.literal("Amazon S3"),
	Event: z.literal("s3:TestEvent"),
});

export function s3WatchWebhookPath(
	organizationId: string,
	ruleId: string,
): string {
	return `/api/webhooks/watch-folders/${organizationId}/${ruleId}`;
}

export type S3WatchObject = {
	bucket: string;
	objectKey: string;
	contentId: string;
	size: number;
	s3Event: { etag: string; versionId?: string };
};

export function parseS3WatchEvents(body: unknown): S3WatchObject[] | null {
	if (s3TestEvent.safeParse(body).success) return [];
	const batch = recordEnvelope.safeParse(body);
	if (!batch.success) return null;
	const objects: S3WatchObject[] = [];
	for (const record of batch.data.Records) {
		if (record.eventSource !== "aws:s3" || !objectCreated.has(record.eventName))
			continue;
		const parsed = objectRecord.safeParse(record);
		if (!parsed.success) return null;
		const { bucket, object } = parsed.data.s3;
		let objectKey: string;
		try {
			// S3 uses form URL encoding. Percent escapes in the resulting key
			// are literal and must survive when the plan selects the input.
			objectKey = decodeURIComponent(object.key.replace(/\+/g, " "));
		} catch {
			return null;
		}
		if (
			objectKey.length === 0 ||
			Buffer.byteLength(objectKey) > 1024 ||
			Buffer.from(objectKey).toString() !== objectKey ||
			objectKey.includes("\0")
		)
			return null;
		const sequencer = object.sequencer
			.toLowerCase()
			.replace(/^0+(?=[0-9a-f])/, "");
		objects.push({
			bucket: bucket.name,
			objectKey,
			size: object.size,
			contentId: `s3:${sequencer}`,
			s3Event: {
				etag: object.eTag,
				...(object.versionId && object.versionId !== "null"
					? { versionId: object.versionId }
					: {}),
			},
		});
	}
	return objects;
}

export function isWatchedS3Object(
	object: S3WatchObject,
	rule: { bucket: string; prefix: string; extensions: string[] },
): boolean {
	return (
		object.bucket === rule.bucket &&
		object.objectKey.startsWith(rule.prefix) &&
		object.size > 0 &&
		!object.objectKey.startsWith("/") &&
		!object.objectKey.endsWith("/") &&
		!object.objectKey.includes("\\") &&
		!object.objectKey
			.split("/")
			.some((part) => part === "." || part === "..") &&
		!isManagedEditingObjectKey(object.objectKey) &&
		(rule.extensions.length === 0 ||
			rule.extensions.includes(watchObjectExtension(object.objectKey)))
	);
}
