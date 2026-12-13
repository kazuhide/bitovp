const MAX_RECORDS = 25;
const MAX_BYTES = 256 * 1024;
const MAX_REQUEST_MS = 5_000;
const ENVELOPE_BYTES = Buffer.byteLength('{"Records":[]}');
const id = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const receiverPath = new RegExp(`^/api/webhooks/watch-folders/${id}/${id}$`);
const watchToken = /^[A-Za-z0-9_-]{43}$/;
const accessTokenPart = /^[A-Za-z0-9._~-]+$/;

function deliveryConfig(env) {
	const token = env.BITOVP_WATCH_TOKEN;
	const accessId = env.CF_ACCESS_CLIENT_ID;
	const accessSecret = env.CF_ACCESS_CLIENT_SECRET;
	let url;
	try {
		url = new URL(env.BITOVP_WEBHOOK_URL);
	} catch {
		throw new Error("Invalid bitovp watch folder URL configuration");
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!receiverPath.test(url.pathname)
	) {
		throw new Error("Invalid bitovp watch folder URL configuration");
	}
	if (!token || !watchToken.test(token)) {
		throw new Error("Invalid bitovp watch folder token configuration");
	}
	const headers = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
	};
	if (accessId || accessSecret) {
		if (
			!accessId ||
			!accessSecret ||
			!accessTokenPart.test(accessId) ||
			!accessTokenPart.test(accessSecret)
		) {
			throw new Error("Invalid Cloudflare Access token configuration");
		}
		headers["CF-Access-Client-Id"] = accessId;
		headers["CF-Access-Client-Secret"] = accessSecret;
	}
	return { url, headers };
}

function* partitionRecords(records) {
	let batch = [];
	let bytes = ENVELOPE_BYTES;
	for (const record of records) {
		const encoded = JSON.stringify(record);
		if (encoded === undefined) throw new Error("Invalid S3 event record");
		const length = Buffer.byteLength(encoded);
		if (length + ENVELOPE_BYTES > MAX_BYTES) {
			throw new Error("An S3 event record exceeds the bitovp delivery limit");
		}
		if (
			batch.length === MAX_RECORDS ||
			(batch.length && bytes + length + 1 > MAX_BYTES)
		) {
			yield batch;
			batch = [];
			bytes = ENVELOPE_BYTES;
		}
		if (batch.length) bytes += 1;
		batch.push(encoded);
		bytes += length;
	}
	if (batch.length) yield batch;
}

async function postBody(fetch, { url, headers }, body, count, context) {
	if (Buffer.byteLength(body) > MAX_BYTES)
		throw new Error("Event exceeds the bitovp delivery limit");
	const timeout = Math.min(
		MAX_REQUEST_MS,
		context?.getRemainingTimeInMillis() ?? MAX_REQUEST_MS,
	);
	if (timeout <= 0) throw new Error("bitovp watch folder delivery timed out");
	const signal = AbortSignal.timeout(timeout);
	let response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers,
			body,
			redirect: "manual",
			signal,
		});
	} catch {
		throw new Error(
			signal.aborted
				? "bitovp watch folder delivery timed out"
				: "Could not reach the bitovp watch folder receiver",
		);
	}
	if (response.status !== 202) {
		void response.body?.cancel().catch(() => {});
		throw new Error(
			`bitovp watch folder receiver returned HTTP ${response.status}`,
		);
	}
	const receipt = await response.json().catch(() => null);
	if (
		!Number.isInteger(receipt?.accepted) ||
		receipt.accepted < 0 ||
		receipt.accepted > count
	) {
		throw new Error(
			signal.aborted
				? "bitovp watch folder delivery timed out"
				: "bitovp watch folder receiver returned an invalid delivery receipt",
		);
	}
	return receipt.accepted;
}

export function createHandler({
	env = process.env,
	fetch = globalThis.fetch,
} = {}) {
	return async function forwardS3Event(event, context) {
		if (event?.Event === "s3:TestEvent") {
			return { forwarded: 0, accepted: 0 };
		}
		if (!Array.isArray(event?.Records)) {
			throw new Error("Expected an Amazon S3 event with a Records array");
		}
		// Keep AWS's original URL-encoded keys for the receiver to decode once.
		// Validate the whole delivery before posting any smaller batches.
		const batches = [...partitionRecords(event.Records)];
		if (!batches.length) return { forwarded: 0, accepted: 0 };
		const target = deliveryConfig(env);
		let accepted = 0;
		for (const batch of batches) {
			accepted += await postBody(
				fetch,
				target,
				`{"Records":[${batch.join(",")}]}`,
				batch.length,
				context,
			);
		}
		return { forwarded: event.Records.length, accepted };
	};
}

export const handler = createHandler();

// These handlers receive one event from a private, provider-managed trigger.
// Forward only the fields used by the receiver. In particular, object metadata
// can contain customer-provided values which must stay in the source cloud.
function pubsubUpload(event) {
	if (event.type !== "google.cloud.pubsub.topic.v1.messagePublished") {
		throw new Error("Expected a Pub/Sub CloudEvent");
	}
	const message = event.data?.message;
	const attrs = message?.attributes;
	if (!attrs?.eventType) throw new Error("Expected Cloud Storage attributes");
	if (attrs.eventType !== "OBJECT_FINALIZE") return null;
	const { eventType, payloadFormat, bucketId, objectId, objectGeneration } =
		attrs;
	let metadata;
	try {
		const bytes = Buffer.from(message.data, "base64");
		if (bytes.toString("base64") !== message.data) throw new Error();
		metadata = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
		if (!metadata || typeof metadata !== "object") throw new Error();
	} catch {
		throw new Error("Expected JSON_API_V1 Cloud Storage metadata");
	}
	const { kind, name, bucket, generation, size } = metadata;
	const data = Buffer.from(
		JSON.stringify({ kind, name, bucket, generation, size }),
	).toString("base64");
	return {
		type: event.type,
		source: event.source,
		data: {
			message: {
				attributes: {
					eventType,
					payloadFormat,
					bucketId,
					objectId,
					objectGeneration,
				},
				data,
			},
		},
	};
}

function eventGridUpload(event) {
	const { topic, subject, eventType } = event;
	if (!eventType) throw new Error("Expected an Event Grid event");
	if (eventType !== "Microsoft.Storage.BlobCreated") return null;
	const { api, blobType, contentLength, eTag, url, versionId } =
		event.data ?? {};
	if (!api || !blobType || typeof url !== "string" || /[?#]/.test(url))
		throw new Error("Expected a Blob Storage event");
	if (
		versionId != null &&
		(typeof versionId !== "string" || !versionId || versionId.length > 1024)
	)
		throw new Error("Invalid Blob version ID");
	if (blobType !== "BlockBlob" || !["PutBlob", "PutBlockList"].includes(api))
		return null;
	return {
		topic,
		subject,
		eventType,
		data: {
			api,
			blobType,
			contentLength,
			eTag,
			url,
			...(versionId ? { versionId } : {}),
		},
	};
}

export function createCloudHandler(
	mode,
	{ env = process.env, fetch = globalThis.fetch } = {},
) {
	if (mode !== "GCS_PUBSUB" && mode !== "AZURE_EVENT_GRID")
		throw new Error("Unsupported watch trigger");
	return async function forward(event) {
		const source = mode === "GCS_PUBSUB" ? event?.source : event?.topic;
		if (!env.BITOVP_WATCH_SOURCE || source !== env.BITOVP_WATCH_SOURCE)
			throw new Error("Unexpected upload notification source");
		const upload =
			mode === "GCS_PUBSUB" ? pubsubUpload(event) : eventGridUpload(event);
		if (!upload) return { forwarded: 0, accepted: 0 };
		const accepted = await postBody(
			fetch,
			deliveryConfig(env),
			JSON.stringify(upload),
			1,
		);
		return { forwarded: 1, accepted };
	};
}

export const gcsPubsub = createCloudHandler("GCS_PUBSUB");
export const azureEventGrid = createCloudHandler("AZURE_EVENT_GRID");
