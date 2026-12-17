import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSync, routeMeta } from "./route-sync.mjs";

const org = "00000000-0000-4000-a000-000000000003";
const ruleId = "00000000-0000-4000-a000-000000000001";
const transitionId = "00000000-0000-4000-a000-000000000002";
const url = "https://t01.eval.example";
const token = "A".repeat(43);
const hash = (s) => createHash("sha256").update(s).digest("hex");
function setup() {
	const row = {
		organizationId: org,
		id: ruleId,
		awsManagedEventRouting: true,
		bucket: "input",
		prefix: "",
		extensions: ["mp4"],
		configRevision: 1,
		syncVersion: 2,
		tokenVersion: 2,
		windows: [],
		eventEnabled: false,
		s3EventTokenHash: null,
	};
	const params = new Map();
	let locked = false;
	const db = {
		rule: async (_, lock, fn) => {
			if (lock && locked) throw Object.assign(new Error(), { code: "55P03" });
			return fn(row, async () => {});
		},
	};
	const store = {
		get: async (k) => params.get(k),
		put: async (k, _, v) => {
			params.set(k, v);
		},
		remove: async (k) => {
			params.delete(k);
		},
	};
	const sync = createSync({ db, store, origin: url });
	return {
		row,
		params,
		lock: (v) => {
			locked = v;
		},
		send: (operation, fields = {}) =>
			sync.request({ organizationId: org, ruleId, operation, ...fields }),
	};
}
test("commit gap preserves delivery on delayed OFF or concurrent reconciliation", async () => {
	const { row, params, send, lock } = setup();
	await send("syncMeta", { expectedSyncVersion: 2 });
	lock(true);
	await send("beginTransition", {
		transitionId,
		targetSyncVersion: 3,
		bucket: "input",
		prefix: "",
		configRevision: 1,
		extensions: [],
	});
	await send("syncMeta", { expectedSyncVersion: 2 });
	await assert.rejects(send("repair"));
	assert.equal(params.get("meta").pendingTransition.transitionId, transitionId);
	row.syncVersion = 3;
	row.eventEnabled = true;
	lock(false);
	await send("syncMeta", { expectedSyncVersion: 3, transitionId });
	await send("syncMeta", { expectedSyncVersion: 2 });
	assert.equal(params.get("meta").enabled, true);
	assert.equal(params.get("meta").pendingTransition, null);
});
test("delayed reset and reconciler cannot revoke a token being re-issued", async () => {
	const { row, params, send, lock } = setup();
	await send("revokeTokenAndSyncMeta", { resetTokenVersion: 2 });
	assert.equal(params.get("token").revoked, true);
	lock(true);
	await send("stageToken", {
		tokenVersion: 3,
		newToken: token,
		oldTokenHash: null,
	});
	await assert.rejects(send("repair"));
	row.tokenVersion = 3;
	row.s3EventTokenHash = hash(token);
	lock(false);
	await send("promoteToken", { tokenVersion: 3 });
	await send("revokeTokenAndSyncMeta", { resetTokenVersion: 2 });
	assert.equal(params.get("token").current, token);
	assert.equal(params.get("token").revoked, false);
	const another = "B".repeat(43);
	await send("stageToken", {
		tokenVersion: 4,
		newToken: another,
		oldTokenHash: hash(token),
	});
	await send("promoteToken", { tokenVersion: 3 });
	assert.equal(params.get("token").next, another);
	row.tokenVersion = 4;
	row.s3EventTokenHash = hash(another);
	await send("repair");
	assert.equal(params.get("token").current, another);
	assert.equal(params.get("token").next, null);
});
test("unmanaged rules never write SSM even when socket is present", async () => {
	const { row, params, send } = setup();
	row.awsManagedEventRouting = false;
	await send("repair");
	await send("syncMeta", { expectedSyncVersion: 2 });
	assert.equal(params.size, 0);
});
test("bounded history delegates older events and counts UTF8 bytes", () => {
	const { row } = setup();
	row.windows = Array.from({ length: 21 }, (_, i) => [i * 2, i * 2 + 1, i + 1]);
	const meta = routeMeta(row, url);
	assert.equal(meta.windows.length, 20);
	assert.equal(meta.windowOverflowBeforeMs, 2);
	assert.throws(() => routeMeta({ ...row, prefix: "あ".repeat(1450) }, url));
});
test("a deleted route must wait the full 30 seconds to recreate its token and metadata", async () => {
	let elapsed = 0;
	const params = new Map([
		["token", { current: token }],
		["meta", { organizationId: org }],
	]);
	const sync = createSync({
		db: {
			rule: async (_request, _lock, fn) => fn(null),
			absent: async () => true,
		},
		store: {
			get: async (kind) => params.get(kind),
			put: async (kind, _id, value) => params.set(kind, value),
			remove: async (kind) => params.delete(kind),
		},
		now: () => elapsed,
		origin: url,
	});
	const request = (operation, fields = {}) =>
		sync.request({ operation, ruleId, organizationId: org, ...fields });
	await request("deleteRoute");
	assert.equal(params.size, 0);
	const begin = () =>
		request("beginTransition", {
			transitionId,
			targetSyncVersion: 1,
			bucket: "input",
			prefix: "",
			extensions: [],
			configRevision: 1,
		});
	const issue = () =>
		request("stageToken", {
			oldTokenHash: null,
			newToken: token,
			tokenVersion: 1,
		});
	for (const [ms, retryAfter] of [
		[0, 30],
		[29500, 1],
		[29999, 1],
	]) {
		elapsed = ms;
		for (const operation of [issue, begin])
			await assert.rejects(operation(), { retryAfter });
		assert.equal(params.size, 0);
	}
	elapsed = 30000;
	await begin();
	await issue();
	assert.equal(params.get("token").current, token);
	assert.equal(params.get("meta").pendingTransition.transitionId, transitionId);
});
test("explicit token reissue repairs missing or revoked SSM slots but refuses an unrelated active token", async () => {
	for (const pair of [
		undefined,
		{ revoked: true, current: null, next: null, tokenVersion: 2 },
		{ revoked: false, current: "Q".repeat(43), tokenVersion: 2 },
	]) {
		const { row, send, params } = setup();
		row.s3EventTokenHash = hash(token);
		if (pair) params.set("token", pair);
		await assert.rejects(send("repair"), /Cannot restore/);
		const newToken = "N".repeat(43);
		const staged = send("stageToken", {
			oldTokenHash: hash(token),
			tokenVersion: 3,
			newToken,
		});
		if (pair && !pair.revoked) {
			await assert.rejects(staged);
			continue;
		}
		await staged;
		row.tokenVersion = 3;
		row.s3EventTokenHash = hash(newToken);
		await send("promoteToken", { tokenVersion: 3 });
		assert.deepEqual(params.get("token"), {
			revoked: false,
			current: newToken,
			next: null,
			tokenVersion: 3,
		});
	}
});
test("a token-only orphan is reaped only after the staging window and a cross-tenant absence check", async () => {
	const removed = [];
	let exists = false,
		foundMeta = false,
		age = 1;
	const sync = createSync({
		db: { list: async () => [], absent: async () => !exists },
		store: {
			list: async () => [
				{ ruleId, tokenOnly: true, modifiedMs: Date.now() - age },
			],
			get: async () => (foundMeta ? {} : null),
			remove: async (kind, id) => removed.push([kind, id]),
		},
		origin: url,
	});
	await sync.reconcile();
	age = 150000;
	exists = true;
	await sync.reconcile();
	exists = false;
	foundMeta = true;
	await sync.reconcile();
	assert.deepEqual(removed, []);
	foundMeta = false;
	await sync.reconcile();
	assert.deepEqual(removed, [["token", ruleId]]);
});
test("a lost-slot reissue can be repeated after rollback only against the original committed generation", async () => {
	const { row, params, send } = setup();
	row.s3EventTokenHash = hash(token);
	const issue = (newToken) =>
		send("stageToken", {
			newToken,
			oldTokenHash: row.s3EventTokenHash,
			tokenVersion: row.tokenVersion + 1,
		});
	await issue("B".repeat(43));
	// No DB commit, including no hash write. An unrelated DB identity must fail.
	await assert.rejects(send("repair"), /Cannot restore/);
	row.s3EventTokenHash = hash("D".repeat(43));
	await assert.rejects(issue("C".repeat(43)), /Committed token missing/);
	row.s3EventTokenHash = hash(token);
	row.tokenVersion++;
	await assert.rejects(issue("C".repeat(43)), /Committed token missing/);
	row.tokenVersion--;
	const replacement = "E".repeat(43);
	await issue(replacement);
	row.s3EventTokenHash = hash(replacement);
	row.tokenVersion++;
	await send("repair");
	assert.deepEqual(params.get("token"), {
		current: replacement,
		next: null,
		tokenVersion: 3,
		revoked: false,
	});
});
