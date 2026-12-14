import { isManagedEditingObjectKey, watchObjectExtension } from "@bitovp/core";
import { z } from "zod";
import { parseS3WatchEvents, type S3WatchObject } from "./s3-events";
import type { WatchRuleCreate } from "./schemas";

type WatchObject = Omit<S3WatchObject, "s3Event"> & {
	// The original inbox column name is retained for upgrades.
	s3Event:
		| S3WatchObject["s3Event"]
		| { provider: "GCS_SERVICE_ACCOUNT"; generation: string }
		| {
				provider: "AZURE_BLOB";
				accountName: string;
				etag: string;
				versionId?: string;
		  };
};

const objectName = z
	.string()
	.min(1)
	.refine(
		(key) =>
			!key.includes("\0") &&
			Buffer.byteLength(key) <= 1024 &&
			Buffer.from(key).toString() === key,
	);
const generation = z.string().regex(/^[1-9]\d{0,19}$/);
const pubsubEnvelope = z.object({
	type: z.literal("google.cloud.pubsub.topic.v1.messagePublished"),
	source: z
		.string()
		.regex(/^\/\/pubsub\.googleapis\.com\/projects\/[^/]+\/topics\/[^/]+$/),
	data: z.object({
		message: z.object({
			attributes: z.object({
				eventType: z.literal("OBJECT_FINALIZE"),
				payloadFormat: z.literal("JSON_API_V1"),
				bucketId: z.string(),
				objectId: z.string(),
				objectGeneration: generation,
			}),
			data: z.string().min(1),
		}),
	}),
});
const gcsMetadata = z.object({
	kind: z.literal("storage#object"),
	name: objectName,
	bucket: z.string().min(1).max(255),
	generation,
	size: z
		.string()
		.regex(/^(0|[1-9]\d{0,15})$/)
		.transform(Number)
		.pipe(z.int().nonnegative()),
});

function gcsObject(body: unknown): WatchObject | null {
	const envelope = pubsubEnvelope.safeParse(body);
	if (!envelope.success) return null;
	const { data, attributes } = envelope.data.data.message;
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data) return null;
	let decoded: unknown;
	try {
		decoded = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
	} catch {
		return null;
	}
	const metadata = gcsMetadata.safeParse(decoded);
	if (!metadata.success) return null;
	// Pub/Sub carries both the Cloud Storage attributes and object metadata.
	// They must name the same immutable generation. Names are literal here.
	const object = metadata.data;
	if (
		object.bucket !== attributes.bucketId ||
		object.name !== attributes.objectId ||
		object.generation !== attributes.objectGeneration
	)
		return null;
	return {
		bucket: object.bucket,
		objectKey: object.name,
		size: object.size,
		s3Event: { provider: "GCS_SERVICE_ACCOUNT", generation: object.generation },
	};
}

const azureEnvelope = z.object({
	topic: z.string(),
	eventType: z.literal("Microsoft.Storage.BlobCreated"),
	subject: z.string(),
	data: z.object({
		api: z.enum(["PutBlob", "PutBlockList"]),
		blobType: z.literal("BlockBlob"),
		contentLength: z.int().nonnegative(),
		eTag: z.string().regex(/^(?:0x[\da-f]+|"0x[\da-f]+")$/i),
		versionId: z.string().min(1).max(1024).nullish(),
		url: z.string(),
	}),
});
const azureTopic =
	/^\/subscriptions\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/resourceGroups\/[^/]+\/providers\/Microsoft\.Storage\/storageAccounts\/([a-z0-9]{3,24})$/i;

function azureObject(body: unknown): WatchObject | null {
	const envelope = azureEnvelope.safeParse(body);
	if (!envelope.success) return null;
	const { topic, subject, data } = envelope.data;
	const accountName = azureTopic.exec(topic)?.[1]?.toLowerCase();
	if (!accountName) return null;
	// Do not fetch the supplied URL. Parse the path exactly once, and only
	// for a Blob endpoint on the account named by this Event Grid topic.
	const base = `https://${accountName}.blob.core.windows.net/`;
	if (!data.url.startsWith(base) || /[?#\\]/.test(data.url)) return null;
	const path = data.url.slice(base.length);
	const slash = path.indexOf("/");
	const bucket = path.slice(0, slash);
	if (slash < 1 || !/^[a-z0-9-]{3,63}$/.test(bucket)) return null;
	const encoded = path.slice(slash + 1);
	let objectKey: string;
	try {
		objectKey = decodeURIComponent(encoded);
	} catch {
		return null;
	}
	const prefix = `/blobServices/default/containers/${bucket}/blobs/`;
	if (
		!objectName.safeParse(objectKey).success ||
		(subject !== prefix + encoded && subject !== prefix + objectKey)
	)
		return null;
	return {
		bucket,
		objectKey,
		size: data.contentLength,
		s3Event: {
			provider: "AZURE_BLOB",
			accountName,
			etag: data.eTag.replace(/^"(.*)"$/, "$1"),
			...(data.versionId ? { versionId: data.versionId } : {}),
		},
	};
}

// The rule selects the parser. An authenticated sender cannot switch cloud
// providers by changing its payload.
export function parseWatchEvents(
	trigger: WatchRuleCreate["triggerMode"],
	body: unknown,
): WatchObject[] | null {
	if (trigger === "AWS_S3_EVENT") return parseS3WatchEvents(body);
	const object =
		trigger === "GCS_PUBSUB"
			? gcsObject(body)
			: trigger === "AZURE_EVENT_GRID"
				? azureObject(body)
				: null;
	return object ? [object] : null;
}

export function watchWebhookPath(
	organizationId: string,
	ruleId: string,
): string {
	return `/api/webhooks/watch-folders/${organizationId}/${ruleId}`;
}

export function isWatchedObject(
	object: Pick<S3WatchObject, "bucket" | "objectKey" | "size">,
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
