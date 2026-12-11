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

async function postBatch(fetch, { url, headers }, batch, context) {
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
			body: `{"Records":[${batch.join(",")}]}`,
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
		receipt.accepted > batch.length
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
			accepted += await postBatch(fetch, target, batch, context);
		}
		return { forwarded: event.Records.length, accepted };
	};
}

export const handler = createHandler();
