import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyAcl } from "../../../scripts/verify-eval-output-acl.mjs";

const bucket = "evaluation-output",
	prefix = "job-1/";
const owner = "a".repeat(64);
const grant = {
	Grantee: { Type: "CanonicalUser", ID: owner },
	Permission: "FULL_CONTROL",
};
const baseAcl = { Owner: { ID: owner }, Grants: [grant] };
function fixture(alter = () => {}) {
	const calls = [];
	let pages = 0;
	const check = () =>
		verifyAcl(bucket, prefix, (op, params) => {
			const { Bucket, Prefix, Key, ContinuationToken: token } = params;
			calls.push(op);
			assert.equal(Bucket, bucket);
			if (op === "get-bucket-acl") return { Owner: { ID: owner } };
			if (op === "list-objects-v2") {
				pages++;
				assert.equal(Prefix, prefix);
				assert.equal(token, pages % 2 ? undefined : "after");
				const row = {
					Key: prefix + (token ? "audio.m4s" : "master.m3u8"),
					Size: 22,
					ETag: "etag",
					LastModified: "2026-12-22",
				};
				const page = {
					Name: bucket,
					Prefix: prefix,
					IsTruncated: !token,
					KeyCount: 1,
					Contents: [row],
					...(!token && { NextContinuationToken: "after" }),
				};
				alter(page, pages);
				return page;
			}
			assert.equal(op, "get-object-acl");
			if (Key === prefix + "audio.m4s") {
				const acl = structuredClone(baseAcl);
				alter(acl, 0);
				return acl;
			}
			assert.equal(Key, prefix + "master.m3u8");
			return baseAcl;
		});
	return { check, calls };
}
test("audits the full job and compares two complete inventories", () => {
	const { check, calls } = fixture();
	assert.deepEqual(check(), { ok: true, total: 2, checked: 2, ownerOnly: 2 });
	assert.equal(calls.filter((op) => op === "list-objects-v2").length, 4);
});
test("extra grant, wrong owner or absent owner control is not private", () => {
	for (const mutate of [
		(a) => a.Grants.push({ Grantee: { Type: "Group" }, Permission: "READ" }),
		(a) => (a.Owner.ID = "b".repeat(64)),
		(a) => (a.Grants = []),
		(a) => (a.Grants[0].Permission = "READ"),
		(a) => (a.Grants[0].Grantee.ID = "b".repeat(64)),
	]) {
		const result = fixture((o, n) => {
			if (!n) mutate(o);
		}).check();
		assert.deepEqual(result, { ok: false, total: 2, checked: 2, ownerOnly: 1 });
	}
});
test("empty, unstable, incomplete, ambiguous and inaccessible evidence fails closed", () => {
	for (const mutate of [
		(_o, n) => {
			if (!n) throw new Error("denied: sensitive key");
		},
		(o, n) => {
			if (n === 1) {
				o.Contents = [];
				o.KeyCount = 0;
				o.IsTruncated = false;
				delete o.NextContinuationToken;
			}
		},
		(o, n) => {
			if (n === 1) delete o.NextContinuationToken;
		},
		(o, n) => {
			if (n === 2) o.IsTruncated = true;
		},
		(o, n) => {
			if (n === 2) o.Contents[0].Key = prefix + "master.m3u8";
		},
		(o, n) => {
			if (n === 1) o.Contents[0].Key = "job-10/out.ts";
		},
		(o, n) => {
			if (n === 2) o.KeyCount = 3;
		},
		(o, n) => {
			if (n === 3) o.Contents[0].ETag = "rewritten";
		},
	])
		assert.throws(fixture(mutate).check);
	for (const path of ["", "/", "one", "/a/", "../", "./", "job/*/", "a//b/"]) {
		let called = false;
		assert.throws(() =>
			verifyAcl(bucket, path, () => {
				called = true;
			}),
		);
		assert.equal(called, false);
	}
});
