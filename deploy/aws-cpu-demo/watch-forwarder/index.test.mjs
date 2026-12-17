import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { createForwarder, readAll, routeRecord } from "./index.mjs";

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
	eventName: "ObjectCreated:Put",
	eventTime: new Date(ms).toISOString(),
	s3: {
		bucket: { name: "media" },
		object: { key: `incoming%2Fvideo+one.${ext}` },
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
