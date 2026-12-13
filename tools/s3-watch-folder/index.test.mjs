import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createCloudHandler, createHandler } from "./index.mjs";

const receiver =
	"https://bitovp.example/api/webhooks/watch-folders/8131b873-07b9-4c29-ac86-fb0a72ac2b61/e6f69361-2953-4375-9ffd-ba616799d932";
const directEnv = {
	BITOVP_WEBHOOK_URL: receiver,
	BITOVP_WATCH_TOKEN: "a".repeat(43),
};
const env = {
	...directEnv,
	CF_ACCESS_CLIENT_ID: "example.access",
	CF_ACCESS_CLIENT_SECRET: "example-access-secret",
};

function record(index) {
	return {
		eventSource: "aws:s3",
		eventVersion: "2.1",
		eventName: "ObjectCreated:CompleteMultipartUpload",
		s3: {
			bucket: { name: "source-bucket" },
			object: {
				key: `incoming%2F%E7%B4%A0%E6%9D%90+${index}%2B%2520.mov`,
				size: 1024,
				eTag: "c8bbec4aadf772f3c809a68c590cba77-2",
				sequencer: index.toString(16),
			},
		},
	};
}

test("forwards encoded keys and splits AWS deliveries by record count", async () => {
	const records = Array.from({ length: 51 }, (_, index) => record(index));
	records[0].s3.object.versionId = "a.1+V4/reserved-chars";
	const posted = [];
	const handler = createHandler({
		env,
		fetch: async (url, options) => {
			assert.equal(url.toString(), receiver);
			assert.equal(options.method, "POST");
			assert.equal(options.redirect, "manual");
			assert.equal(
				options.headers.Authorization,
				`Bearer ${env.BITOVP_WATCH_TOKEN}`,
			);
			assert.equal(options.headers["CF-Access-Client-Id"], "example.access");
			assert.equal(
				options.headers["CF-Access-Client-Secret"],
				"example-access-secret",
			);
			const { Records } = JSON.parse(options.body);
			posted.push(Records);
			// A valid receipt may report duplicates or filtered keys.
			return Response.json({ accepted: Records.length - 1 }, { status: 202 });
		},
	});

	assert.deepEqual(await handler({ Records: records }), {
		forwarded: 51,
		accepted: 48,
	});
	assert.deepEqual(
		posted.map((batch) => batch.length),
		[25, 25, 1],
	);
	assert.deepEqual(posted.flat(), records);
});

test("splits at the UTF-8 byte limit and rejects an oversized record before sending", async () => {
	const burst = Array.from({ length: 10 }, (_, index) => ({
		...record(index),
		extra: "あ".repeat(11_000),
	}));
	const posted = [];
	const handler = createHandler({
		env: directEnv,
		fetch: async (_url, { body, headers }) => {
			assert.ok(Buffer.byteLength(body) <= 256 * 1024);
			assert.equal(headers["CF-Access-Client-Id"], undefined);
			assert.equal(headers["CF-Access-Client-Secret"], undefined);
			const { Records } = JSON.parse(body);
			posted.push(Records);
			return Response.json({ accepted: Records.length }, { status: 202 });
		},
	});

	assert.deepEqual(await handler({ Records: burst }), {
		forwarded: 10,
		accepted: 10,
	});
	assert.deepEqual(posted.flat(), burst);
	assert.equal(posted.length, 2);
	posted.length = 0;
	await assert.rejects(
		handler({ Records: [record(0), { extra: "あ".repeat(100_000) }] }),
		/record exceeds/,
	);
	assert.equal(posted.length, 0);
});

test("ignores the S3 configuration test event", async () => {
	const handler = createHandler({
		env: {},
		fetch: async () => assert.fail("A test event must not make a request"),
	});
	assert.deepEqual(
		await handler({ Service: "Amazon S3", Event: "s3:TestEvent" }),
		{ forwarded: 0, accepted: 0 },
	);
});

test("fails closed for redirects, proxy pages, server errors and malformed receipts", async () => {
	const cases = [
		[
			() =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://another.example" },
				}),
			/HTTP 302/,
		],
		[() => new Response("Access login", { status: 200 }), /HTTP 200/],
		[() => new Response(env.BITOVP_WATCH_TOKEN, { status: 502 }), /HTTP 502/],
		[
			() => new Response(env.CF_ACCESS_CLIENT_SECRET, { status: 202 }),
			/invalid delivery receipt/,
		],
		[
			() => Response.json({ accepted: 2 }, { status: 202 }),
			/invalid delivery receipt/,
		],
	];
	for (const [response, expected] of cases) {
		const handler = createHandler({ env, fetch: async () => response() });
		await assert.rejects(handler({ Records: [record(0)] }), (error) => {
			assert.match(error.message, expected);
			assert.ok(!error.message.includes(env.BITOVP_WATCH_TOKEN));
			assert.ok(!error.message.includes(env.CF_ACCESS_CLIENT_SECRET));
			return true;
		});
	}
});

test("throws when a later batch fails, allowing Lambda to replay the event", async () => {
	const records = Array.from({ length: 26 }, (_, index) => record(index));
	let calls = 0;
	const handler = createHandler({
		env,
		fetch: async () => {
			calls += 1;
			return calls === 1
				? Response.json({ accepted: 25 }, { status: 202 })
				: new Response(null, { status: 502 });
		},
	});
	await assert.rejects(handler({ Records: records }), /HTTP 502/);
	assert.equal(calls, 2);
});

test("bounds request time by the remaining Lambda invocation", async () => {
	const handler = createHandler({
		env,
		fetch: async (_url, { signal }) => {
			await setTimeout(1000, undefined, { signal });
			assert.fail("Expected the Lambda request to be aborted");
		},
	});
	await assert.rejects(
		handler({ Records: [record(0)] }, { getRemainingTimeInMillis: () => 20 }),
		/timed out/,
	);
});

test("rejects invalid targets and partial access credentials without a request", async () => {
	for (const badEnv of [
		{ ...env, BITOVP_WEBHOOK_URL: receiver.replace("https:", "http:") },
		{ ...env, BITOVP_WEBHOOK_URL: `${receiver}?token=unwanted` },
		{ ...env, BITOVP_WEBHOOK_URL: "https://bitovp.example/api/other" },
		{ ...env, BITOVP_WEBHOOK_URL: receiver.replace("://", "://secret@") },
		{ ...env, BITOVP_WATCH_TOKEN: "old-or-incomplete-token" },
		{ ...env, CF_ACCESS_CLIENT_SECRET: "" },
	]) {
		const handler = createHandler({
			env: badEnv,
			fetch: async () => assert.fail("Invalid configuration reached fetch"),
		});
		await assert.rejects(handler({ Records: [record(0)] }), /configuration/);
	}
});

test("Pub/Sub forwards only the configured topic's finalized object identity", async () => {
	const source = "//pubsub.googleapis.com/projects/fixture/topics/watch";
	const metadata = {
		kind: "storage#object",
		name: "in/映像 +%20.mp4",
		bucket: "fixture",
		generation: "123456789012345678",
		size: "1234",
	};
	const attributes = {
		eventType: "OBJECT_FINALIZE",
		payloadFormat: "JSON_API_V1",
		bucketId: metadata.bucket,
		objectId: metadata.name,
		objectGeneration: metadata.generation,
	};
	const event = {
		source,
		type: "google.cloud.pubsub.topic.v1.messagePublished",
		data: {
			message: {
				attributes,
				data: Buffer.from(
					JSON.stringify({ ...metadata, metadata: { other: "private" } }),
				).toString("base64"),
			},
		},
	};
	let sent = 0;
	const handler = createCloudHandler("GCS_PUBSUB", {
		env: { ...env, BITOVP_WATCH_SOURCE: source },
		fetch: async (url, options) => {
			sent++;
			assert.equal(String(url), receiver);
			assert.equal(
				options.headers.Authorization,
				`Bearer ${env.BITOVP_WATCH_TOKEN}`,
			);
			assert.equal(options.redirect, "manual");
			const { message } = JSON.parse(options.body).data;
			assert.deepEqual(message.attributes, attributes);
			assert.deepEqual(
				JSON.parse(Buffer.from(message.data, "base64").toString()),
				metadata,
			);
			return Response.json({ accepted: 1 }, { status: 202 });
		},
	});
	await assert.rejects(
		handler({ ...event, source: "unrelated" }),
		/Unexpected upload/,
	);
	assert.deepEqual(await handler(event), { forwarded: 1, accepted: 1 });
	attributes.eventType = "OBJECT_DELETE";
	assert.deepEqual(await handler(event), { forwarded: 0, accepted: 0 });
	assert.equal(sent, 1);
});

test("Event Grid forwards committed block blobs from the configured storage account and propagates refusals", async () => {
	const topic =
		"/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/sample/providers/Microsoft.Storage/storageAccounts/sample";
	const data = {
		api: "PutBlockList",
		blobType: "BlockBlob",
		contentLength: 100,
		eTag: "0x123",
		url: "https://sample.blob.core.windows.net/source/in/test.mp4",
	};
	const event = {
		topic,
		eventType: "Microsoft.Storage.BlobCreated",
		subject: "/blobServices/default/containers/source/blobs/in/test.mp4",
		data,
	};
	let sent = 0;
	const handler = createCloudHandler("AZURE_EVENT_GRID", {
		env: { ...env, BITOVP_WATCH_SOURCE: topic },
		fetch: async (_, options) => {
			sent++;
			assert.deepEqual(JSON.parse(options.body), event);
			return new Response(null, { status: 409 });
		},
	});
	await assert.rejects(
		handler({ ...event, topic: "unrelated" }),
		/Unexpected upload/,
	);
	await assert.rejects(
		handler({ ...event, data: { ...data, url: `${data.url}?sig=private` } }),
		/Blob Storage event/,
	);
	assert.equal(
		(await handler({ ...event, data: { ...data, api: "CreateFile" } }))
			.forwarded,
		0,
	);
	await assert.rejects(
		handler({ ...event, data: { ...data, diagnostics: "private" } }),
		/HTTP 409/,
	);
	assert.equal(sent, 1);
	await assert.rejects(
		handler({
			...event,
			data: { ...data, versionId: { diagnostics: "private" } },
		}),
		/Invalid Blob version ID/,
	);
	data.versionId = "2026-12-13T09:14:08.0000000Z";
	await assert.rejects(
		handler({ ...event, data: { ...data, diagnostics: "private" } }),
		/HTTP 409/,
	);
	assert.equal(sent, 2);
});
