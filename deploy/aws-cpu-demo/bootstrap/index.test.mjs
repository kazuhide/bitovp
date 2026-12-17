import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createHandler, resourceHandler } from "./index.mjs";

const tenant = "dev01";
const root = `/bitovp/${tenant}/`;
function memory() {
	const db = new Map();
	const calls = [];
	const params = async (method, arg) => {
		const { Name, Value, Names, Path, NextToken } = arg;
		calls.push([method, arg]);
		assert.ok((Name ?? Path ?? Names?.[0])?.startsWith(root));
		if (method === "GetParameter") {
			assert.equal(arg.WithDecryption, true);
			if (!db.has(Name))
				throw Object.assign(new Error(), { name: "ParameterNotFound" });
			return { Parameter: { Value: db.get(Name) } };
		}
		if (method === "PutParameter") {
			assert.equal(arg.Type, "SecureString");
			if (!arg.Overwrite && db.has(Name))
				throw Object.assign(new Error(), { name: "ParameterAlreadyExists" });
			db.set(Name, Value);
			return {};
		}
		if (method === "DeleteParameter") {
			if (!db.delete(Name))
				throw Object.assign(new Error(), { name: "ParameterNotFound" });
			return {};
		}
		if (method === "GetParametersByPath") {
			assert.equal(arg.Recursive, true);
			assert.equal(arg.WithDecryption, false);
			const keys = [...db.keys()].filter((k) => k.startsWith(`${Path}/`));
			const offset = Number(NextToken ?? "0");
			return {
				Parameters: keys.slice(offset, offset + 2).map((Name) => ({ Name })),
				...(keys.length > offset + 2 ? { NextToken: String(offset + 2) } : {}),
			};
		}
		if (method === "DeleteParameters") {
			assert.ok(Names.length <= 10);
			for (const key of Names) db.delete(key);
			return {};
		}
		assert.fail(method);
	};
	return { db, params, calls };
}
const secrets = (RequestType, version = "1", request = "req-1") => ({
	RequestType,
	ResourceType: "Custom::BitovpSecrets",
	ResourceProperties: { RotateSecretsVersion: version },
	OldResourceProperties: { RotateSecretsVersion: "1" },
	StackId: "stack",
	RequestId: request,
});
function verify(db, origin) {
	assert.match(origin, /^[\w-]{43}$/);
	assert.equal(origin, db.get(`${root}bootstrap/origin-verify`));
	assert.match(db.get(`${root}launcher/cookie-signing-key`), /^[\w-]{43}$/);
	const code = db.get(`${root}launcher/initial-access-code`);
	assert.match(code, /^[\w-]{24}$/);
	assert.equal(
		db.get(`${root}launcher/access-code-hash`),
		createHash("sha256").update(code).digest("hex"),
	);
}
test("Create and unchanged Update are retry safe and never restore a burnt initial code", async () => {
	const { params, db } = memory();
	const handle = resourceHandler({ tenant, params });
	const { OriginVerify } = await handle(secrets("Create"));
	verify(db, OriginVerify);
	db.delete(`${root}launcher/initial-access-code`);
	const before = new Map(db);
	for (const op of ["Create", "Update", "Update"]) {
		assert.deepEqual(await handle(secrets(op)), { OriginVerify });
		assert.deepEqual(before, db);
	}
});
test("rotation converges after every possible interrupted write and never rotates twice", async () => {
	for (let fail = 1; fail <= 7; fail++) {
		const { db, params } = memory();
		const handle = resourceHandler({ tenant, params });
		const { OriginVerify } = await handle(secrets("Create"));
		const event = secrets("Update", "2", "rotation");
		const key = db.get(`${root}launcher/cookie-signing-key`);
		let writes = 0;
		const interrupted = resourceHandler({
			tenant,
			params: async (method, args) => {
				const result = await params(method, args);
				if (method !== "GetParameter" && ++writes === fail)
					throw new Error("lost acknowledgement");
				return result;
			},
		});
		await assert.rejects(interrupted(event), /lost acknowledgement/);
		const done = await handle(event);
		verify(db, done.OriginVerify);
		assert.notEqual(done.OriginVerify, OriginVerify);
		assert.notEqual(db.get(`${root}launcher/cookie-signing-key`), key);
		const state = new Map(db);
		assert.deepEqual(await handle(event), done);
		assert.deepEqual(db, state);
	}
});
test("Delete traverses all pages and is idempotent and tenant-local", async () => {
	const { db, params } = memory();
	const handle = resourceHandler({ tenant, params });
	await handle(secrets("Create"));
	for (let i = 0; i < 23; i++) db.set(`${root}watch-routes/meta/${i}`, "value");
	db.set("/bitovp/dev02/bootstrap/origin-verify", "keep");
	for (let i = 0; i < 2; i++) {
		await handle(secrets("Delete"));
		assert.deepEqual([...db.keys()], ["/bitovp/dev02/bootstrap/origin-verify"]);
	}
});
test("CloudFormation response masks values and error text and preserves resource identity", async () => {
	const event = {
		...secrets("Create"),
		LogicalResourceId: "Secrets",
		ResponseURL: "https://response.example.org",
	};
	const replies = [];
	const reply = async (url, options) => {
		assert.equal(url, event.ResponseURL);
		assert.equal(options.method, "PUT");
		replies.push(JSON.parse(options.body));
		return { ok: true };
	};
	await createHandler(async () => ({ OriginVerify: "secret" }), reply)(event);
	assert.equal(replies[0].NoEcho, true);
	assert.equal(replies[0].Status, "SUCCESS");
	await createHandler(async () => {
		throw new Error("secret data");
	}, reply)(event);
	assert.equal(replies[0].PhysicalResourceId, replies[1].PhysicalResourceId);
	assert.equal(replies[1].Status, "FAILED");
	assert.doesNotMatch(JSON.stringify(replies[1]), /secret data|https:/);
});
test("zone guard rejects excluded and non-Tokyo zones; resolve only this VPC's managed group", async () => {
	const selected = {
		ZoneType: "availability-zone",
		State: "available",
		RegionName: "ap-northeast-1",
		ZoneName: "ap-northeast-1a",
		ZoneId: "apne1-az3",
	};
	let tries = 0;
	const call = async (name) =>
		name === "DescribeAvailabilityZones"
			? { AvailabilityZones: [selected] }
			: {
					SecurityGroups:
						++tries === 1
							? []
							: ["vpc-2", "vpc-1"].map((id) => ({
									GroupId: `sg-${id}`,
									VpcId: id,
									GroupName: "CloudFront-VPCOrigins-Service-SG",
								})),
				};
	const handle = resourceHandler({ tenant, call, wait: async () => {} });
	const event = {
		RequestType: "Create",
		ResourceType: "Custom::BitovpAvailabilityZone",
		ResourceProperties: { AvailabilityZone: selected.ZoneName, VpcId: "vpc-1" },
	};
	await assert.rejects(handle(event), /Unsupported/);
	selected.ZoneId = "apne1-az1";
	assert.deepEqual(await handle(event), { Zone: selected.ZoneName });
	selected.RegionName = "us-east-1";
	await assert.rejects(handle(event), /Unsupported/);
	assert.deepEqual(
		await handle({ ...event, ResourceType: "Custom::BitovpOriginGroup" }),
		{ SecurityGroupId: "sg-vpc-1" },
	);
	assert.equal(tries, 2);
});
