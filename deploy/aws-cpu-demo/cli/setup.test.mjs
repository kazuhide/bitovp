import assert from "node:assert/strict";
import test from "node:test";
import { createStack, setup } from "./setup.mjs";

const account = "123456789012";
const revision = "c".repeat(40);
const region = "ap-northeast-1";
const zone = "ap-northeast-1a";
const tenant = "dev01";
const dns = { HostedZoneId: "ZABC", EvalBaseDomain: "eval.example.org" };
const shared = {
	id: "shared-id",
	status: "CREATE_COMPLETE",
	params: { ...dns, AllowedUiCidrs: "192.0.2.0/24" },
	output: { ...dns, WildcardCertificateArn: "certificate", WebAclArn: "acl" },
};

function scenario({ overrides, current, existingShared, full = false } = {}) {
	const env = {
		HOSTED_ZONE_ID: "/hostedzone/ZABC",
		EVAL_BASE_DOMAIN: dns.EvalBaseDomain,
		ALERT_EMAIL: "operator@example.org",
		ARTIFACT_BUCKET: "demo-artifacts",
		EXPECTED_AWS_ACCOUNT_ID: account,
		...overrides,
	};
	const reads = {
		"sts/get-caller-identity": { Account: account },
		"route53/get-hosted-zone": {
			HostedZone: {
				Id: dns.HostedZoneId,
				Name: "example.org.",
				Config: { PrivateZone: false },
			},
		},
		"route53/list-resource-record-sets": { ResourceRecordSets: [] },
		"s3api/get-bucket-location": { LocationConstraint: region },
		"s3api/get-public-access-block": {
			PublicAccessBlockConfiguration: {
				BlockPublicAcls: true,
				IgnorePublicAcls: true,
				BlockPublicPolicy: true,
				RestrictPublicBuckets: true,
			},
		},
		"ec2/describe-availability-zones": {
			AvailabilityZones: [{ ZoneName: zone, ZoneId: "apne1-az1" }],
		},
		"ec2/describe-vpcs": { Vpcs: full ? [{ OwnerId: account }] : [] },
		"ec2/describe-internet-gateways": { InternetGateways: [] },
	};
	const steps = [];
	const lines = [];
	const calls = [];
	const start = (options = ["--apply"]) =>
		setup({
			head: () => revision,
			tenant,
			name: "tenant",
			sharedName: "shared",
			options,
			env,
			required(key) {
				assert.ok(env[key], key);
				return env[key];
			},
			bucketName: (value) => value,
			selectZone: ([first]) => first.ZoneName,
			stack: (name) => (name === "tenant" ? current : existingShared),
			print: (line) => lines.push(line),
			aws(service, operation, args) {
				const key = `${service}/${operation}`;
				calls.push(key);
				if (key === "service-quotas/get-service-quota")
					return { Quota: { QuotaCode: args.at(-1), Value: 1 } };
				assert.ok(Object.hasOwn(reads, key), key);
				return reads[key];
			},
			async run(args, context) {
				assert.equal(context.HOSTED_ZONE_ID, dns.HostedZoneId);
				assert.equal(context.AVAILABILITY_ZONE, zone);
				steps.push(args);
				if (args[0] === "stack-deploy")
					return { id: "tenant-id", output: { AppInstanceId: "i-app" } };
				return "shared-id";
			},
		});
	return { start, steps, lines, calls };
}

test("preview identifies the account and target without writes", async () => {
	const { start, steps, lines } = scenario({
		overrides: { EXPECTED_AWS_ACCOUNT_ID: undefined },
	});
	await start([]);
	assert.deepEqual(steps, []);
	assert.match(lines.join("\n"), /123456789012.*dev01\.eval\.example\.org/);
});

test("apply checks the account before looking up resources", async () => {
	for (const expected of [undefined, "000000000000"]) {
		const { start, calls, steps } = scenario({
			overrides: { EXPECTED_AWS_ACCOUNT_ID: expected },
		});
		await assert.rejects(start(), /AWS アカウント|EXPECTED_AWS_ACCOUNT_ID/);
		assert.deepEqual(calls, ["sts/get-caller-identity"]);
		assert.deepEqual(steps, []);
	}
});

test("a full VPC quota blocks creation of even the shared stack", async () => {
	const { start, steps, lines } = scenario({ full: true });
	await assert.rejects(start(), /事前確認/);
	assert.match(lines.join("\n"), /VPC.*1.*1.*L-F678F1CE/);
	assert.deepEqual(steps, []);
});

test("setup never updates an existing tenant", async () => {
	const { start, steps } = scenario({
		current: {
			params: { ...dns, AvailabilityZone: zone },
			output: { TenantCode: tenant, AppInstanceId: "instance" },
		},
	});
	await assert.rejects(start(), /status dev01/);
	assert.deepEqual(steps, []);
});

test("invalid UI ranges block setup before creating either stack", async () => {
	for (const ALLOWED_UI_CIDRS of [
		"0.0.0.0/0",
		"192.0.2.1",
		"256.0.0.1/32",
		"192.0.2.1/33",
		"192.0.2.1/32,",
		"192.0.2.1/32, 198.51.100.1/32",
	]) {
		const { start, steps } = scenario({ overrides: { ALLOWED_UI_CIDRS } });
		await assert.rejects(start(), /ALLOWED_UI_CIDRS/);
		assert.deepEqual(steps, []);
	}
});

test("explicitly clearing an existing shared WAF restriction fails closed", async () => {
	const { start, steps } = scenario({
		existingShared: shared,
		overrides: { ALLOWED_UI_CIDRS: "" },
	});
	await assert.rejects(start(), /許可 IP/);
	assert.deepEqual(steps, []);
});

test("setup never starts a new deployment while shared resources are still changing", async () => {
	const { start, steps } = scenario({
		existingShared: { ...shared, status: "UPDATE_IN_PROGRESS" },
	});
	await assert.rejects(start(), /共有スタック/);
	assert.deepEqual(steps, []);
});
test("apply provisions in order, reuses existing shared resources and deploys HEAD", async () => {
	for (const existingShared of [undefined, shared]) {
		const { start, steps } = scenario({ existingShared });
		await start();
		assert.deepEqual(steps, [
			...(existingShared ? [] : [["stack-shared"]]),
			["stack-deploy", tenant],
			["deploy", tenant, "--branch", revision],
		]);
	}
});

test("a concurrent stack creation cannot turn into an update", () => {
	const operations = [];
	const conflict = new Error("AlreadyExistsException");
	const aws = (service, operation) => {
		operations.push([service, operation]);
		throw conflict;
	};
	assert.throws(
		() => createStack(aws, { name: tenant, target: region, params: {} }),
		conflict,
	);
	assert.deepEqual(operations, [["cloudformation", "create-stack"]]);
});

test("inherited settings cannot silently change the guided deployment or fail after a partial write", async () => {
	for (const overrides of [
		{ ROTATE_SECRETS_VERSION: "" },
		{ INSTANCE_TYPE: "t4g.2xlarge" },
		{ EGRESS_MODE: "nat-gateway" },
		{ IDLE_SHUTDOWN_MINUTES: "0" },
		{ WATCH_FOLDER_LAMBDA_ENABLED: "false" },
		{ NIGHTLY_STOP_CRON_JST: "broken" },
	]) {
		for (const options of [[], ["--apply"]]) {
			const { start, steps } = scenario({ overrides });
			await assert.rejects(
				start(options),
				new RegExp(Object.keys(overrides)[0]),
			);
			assert.deepEqual(steps, []);
		}
	}
	const { start, lines } = scenario();
	await start([]);
	assert.match(lines.join("\n"), /nat-instance/);
});
