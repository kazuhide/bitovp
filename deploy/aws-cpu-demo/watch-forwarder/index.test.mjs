import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
	createForwarder,
	createWatchHandler,
	readAll,
	replayTargets,
	routeRecord,
} from "./index.mjs";

const id = "00000000-0000-4000-a000-000000000001";
const origin = "https://t01.eval.example";
const old = "A".repeat(43),
	next = "B".repeat(43);
const route = {
	organizationId: id,
	webhookUrl: `${origin}/api/webhooks/watch-folders/${id}/${id}`,
	bucket: "media",
	prefix: "incoming/",
	extensions: ["mov"],
	configRevision: 2,
	windows: [
		[10, 30, 1],
		[55, null, 2],
	],
	pendingTransition: null,
	windowOverflowBeforeMs: null,
	enabled: true,
};
const record = (ms, ext = "mp4") => ({
	eventSource: "aws:s3",
	eventVersion: "2.1",
	eventName: "ObjectCreated:Put",
	eventTime: new Date(ms).toISOString(),
	s3: {
		bucket: { name: "media" },
		object: {
			key: `incoming%2Fvideo+one.${ext}`,
			size: 2,
			eTag: "abc",
			sequencer: "2",
		},
	},
});
const token = { current: old, next, revoked: false };
function make(response, override = route, credentials = token) {
	const calls = [];
	const send = createForwarder({
		origin,
		load: async () => [{ id, route: override }],
		token: async () => credentials,
		fetch: async (url, opts) => {
			calls.push([
				url,
				opts.headers.Authorization,
				JSON.parse(opts.body).Records,
			]);
			const status = response.shift();
			return Response.json({ accepted: 0 }, { status });
		},
	});
	return { send, calls };
}
test("PBT routing uses half-open millisecond windows before current extension", () => {
	fc.assert(
		fc.property(fc.integer({ min: 0, max: 100 }), fc.boolean(), (t, mov) => {
			const r = record(t, mov ? "MOV" : "mp4");
			const action = routeRecord(route, r);
			assert.equal(action !== null, (t >= 10 && t < 30) || (t >= 55 && mov));
			assert.notEqual(
				routeRecord({ ...route, pendingTransition: { transitionId: id } }, r),
				null,
			);
			assert.notEqual(
				routeRecord({ ...route, windowOverflowBeforeMs: 101 }, r),
				null,
			);
		}),
		{ numRuns: 600 },
	);
});
test("one record per receipt, no current-filter loss and fallback only on 404", async () => {
	const { send, calls } = make([404, 202, 202]);
	const events = [record(29), record(30), record(56, "mov")];
	const result = await send({ Records: events });
	assert.equal(result.forwarded, 2);
	assert.equal(result.accepted, 0);
	assert.deepEqual(
		calls.map(([, auth, items]) => [auth, items]),
		[
			[`Bearer ${old}`, [events[0]]],
			[`Bearer ${next}`, [events[0]]],
			[`Bearer ${old}`, [events[2]]],
		],
	);
});
test("no calls on OFF, test notification, or unrelated bucket", async () => {
	const { send, calls } = make(
		[],
		{ ...route, windows: [[10, 30, 1]], enabled: false },
		{ revoked: true },
	);
	assert.equal((await send({ Records: [record(35)] })).forwarded, 0);
	assert.equal((await send({ Event: "s3:TestEvent" })).accepted, 0);
	assert.equal(calls.length, 0);
	assert.equal(routeRecord({ ...route, bucket: "else" }, record(15)), null);
});
test("stopped, paused, revision change, revoked or expired tokens retain event for AWS retry", async () => {
	for (const status of [409, 502, 504, 403, 429, 500, 404]) {
		const { send, calls } = make([status, status]);
		await assert.rejects(send({ Records: [record(20)] }));
		assert.equal(calls.length, status === 404 ? 2 : 1);
	}
	await assert.rejects(
		make([], route, { revoked: true }).send({ Records: [record(11)] }),
	);
	await assert.rejects(
		make([], { ...route, webhookUrl: "https://other.invalid" }).send({
			Records: [record(11)],
		}),
	);
});
test("SSM empty intermediate page, backoff, no cross-invocation cache", async () => {
	let n = 0;
	const page = async (t) => {
		n++;
		if (n < 3)
			throw Object.assign(new Error(), { name: "ThrottlingException" });
		return t ? { Parameters: [{ Name: "item" }] } : { NextToken: "n" };
	};
	assert.deepEqual(await readAll(page, async () => {}), [{ Name: "item" }]);
	assert.equal(n, 4);
	await readAll(page, async () => {});
	assert.equal(n, 6);
	await assert.rejects(
		readAll(async () => {
			throw new Error("SSM unavailable");
		}),
	);
});

const cloudOrigin = "https://d123abc.cloudfront.net";
const endpoint = "/bitovp/t01/endpoint/public-base-url";
const event = { Records: [record(56, "mov")] };
function runtime(readEndpoint, custom = "") {
	const calls = [];
	const urls = [];
	const binding = `${custom || cloudOrigin}/api/webhooks/watch-folders/${id}/${id}`;
	const meta = { ...route, webhookUrl: binding };
	const handle = createWatchHandler({
		env: {
			TENANT_CODE: "t01",
			PUBLIC_BASE_URL: custom,
			PUBLIC_BASE_URL_PARAMETER: endpoint,
		},
		control: async (op, input) => {
			calls.push(input.Name || input.Path);
			if (op === "GetParametersByPath") {
				assert.equal(input.Path, "/bitovp/t01/watch-routes/meta");
				return {
					Parameters: [
						{ Name: `${input.Path}/${id}`, Value: JSON.stringify(meta) },
					],
				};
			}
			assert.equal(op, "GetParameter");
			if (input.Name === endpoint) {
				assert.equal(input.WithDecryption, false);
				return { Parameter: { Value: readEndpoint() } };
			}
			assert.equal(input.Name, `/bitovp/t01/watch-routes/token/${id}`);
			assert.equal(input.WithDecryption, true);
			return { Parameter: { Value: JSON.stringify(token) } };
		},
		sleep: async () => calls.push("backoff"),
		fetch: async (url, options) => {
			assert.equal(options.headers.Authorization, `Bearer ${old}`);
			urls.push(String(url));
			return Response.json({ accepted: 1 }, { status: 202 });
		},
	});
	return { handle, calls, urls, meta, binding };
}

test("CloudFront endpoint retries throttling and is cached independently of routes and tokens", async () => {
	let reads = 0;
	const { handle, calls, urls, meta, binding } = runtime(() => {
		if (!reads++)
			throw Object.assign(new Error(), { name: "ThrottlingException" });
		return cloudOrigin;
	});
	for (let i = 0; i < 2; i++) assert.equal((await handle(event)).accepted, 1);
	assert.deepEqual(urls, [binding, binding]);
	assert.deepEqual(calls, [
		"/bitovp/t01/watch-routes/meta",
		endpoint,
		"backoff",
		endpoint,
		`/bitovp/t01/watch-routes/token/${id}`,
		"/bitovp/t01/watch-routes/meta",
		`/bitovp/t01/watch-routes/token/${id}`,
	]);
	meta.webhookUrl = binding.replace(
		cloudOrigin,
		"https://other.cloudfront.net",
	);
	await assert.rejects(handle(event), /Invalid receiver binding/);
	assert.equal(calls.at(-1), "/bitovp/t01/watch-routes/meta");
	meta.windows = [];
	assert.equal((await handle(event)).forwarded, 0);
	assert.equal(urls.length, 2);
	assert.equal(reads, 2);
});

test("S3 probes and ignored events do not need the public endpoint on a cold start", async () => {
	const { handle, calls, urls, meta } = runtime(() => {
		throw new Error("endpoint unavailable");
	});
	assert.deepEqual(await handle({ Event: "s3:TestEvent" }), {
		forwarded: 0,
		accepted: 0,
	});
	assert.deepEqual(calls, []);
	meta.windows = [];
	assert.deepEqual(await handle(event), {
		forwarded: 0,
		accepted: 0,
		complete: true,
	});
	assert.deepEqual(calls, ["/bitovp/t01/watch-routes/meta"]);
	assert.deepEqual(urls, []);
});

test("SSM outage and malformed origins fail delivery without reading Watch tokens, then recover", async () => {
	let endpointValue;
	let failed = false;
	const { handle, calls, urls } = runtime(() => {
		if (!failed) {
			failed = true;
			throw new Error("SSM down");
		}
		return endpointValue;
	});
	await assert.rejects(handle(event), /SSM down/);
	const invalid = [
		undefined,
		"https://-bad.cloudfront.net",
		"https://bad-.cloudfront.net",
		`https://${"a".repeat(64)}.cloudfront.net`,
		origin,
		`${cloudOrigin}/`,
		`${cloudOrigin}:443`,
	];
	for (const value of invalid) {
		endpointValue = value;
		await assert.rejects(handle(event), /Invalid CloudFront endpoint/);
	}
	assert.deepEqual(
		calls,
		Array(invalid.length + 1)
			.fill(["/bitovp/t01/watch-routes/meta", endpoint])
			.flat(),
	);
	endpointValue = cloudOrigin;
	assert.deepEqual(urls, []);
	assert.equal((await handle(event)).accepted, 1);
});
test("legacy custom origin takes precedence without an SSM endpoint request", async () => {
	const { handle, calls, binding, urls } = runtime(() => {
		throw new Error("unexpected read");
	}, origin);
	assert.equal((await handle(event)).accepted, 1);
	assert.deepEqual(urls, [binding]);
	assert.ok(!calls.includes(endpoint));
});

test("a stale replay approval cannot fan out after a generation or target change", async () => {
	const current = { ...route, syncVersion: 10 };
	const records = [record(60, "mov")];
	const routes = [{ id, route: current }];
	const payload = {
		replay: "bitovp-cli-v2",
		approvedRecords: records,
		targets: replayTargets(records, routes),
		uploadRevisions: [2],
	};
	const calls = [];
	const send = createForwarder({
		origin,
		load: () => routes,
		token: () => token,
		fetch: async (url) => {
			calls.push(String(url));
			return Response.json({ accepted: 1 }, { status: 202 });
		},
	});
	await assert.rejects(send({ Records: records, replay: "bitovp-cli-v1" }));
	await assert.rejects(
		send({ ...payload, uploadRevisions: [1] }),
		/Invalid upload revision/,
	);
	current.syncVersion++;
	await assert.rejects(send(payload), /changed after approval/);
	current.syncVersion--;
	routes.push({ id: id.replace(/1$/, "2"), route: current });
	await assert.rejects(send(payload), /changed after approval/);
	routes.pop();
	await assert.rejects(
		send({ ...payload, approvedRecords: [...records, record(35)] }),
		/Missing active route/,
	);
	await assert.rejects(
		send({
			...payload,
			approvedRecords: [
				...records,
				{ ...records[0], eventName: "ObjectCreated:Unknown" },
			],
		}),
		/Invalid S3/,
	);
	assert.deepEqual(calls, []);
	assert.equal((await send(payload)).accepted, 1);
	assert.deepEqual(calls, [current.webhookUrl]);
});
