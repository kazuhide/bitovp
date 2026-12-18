import assert from "node:assert/strict";
import test from "node:test";
import { preflight } from "./preflight.mjs";

const account = "000000000000";
const region = "ap-northeast-1";
const tenant = "dev01";
const base = "eval.example.org";
const zone = "ap-northeast-1a";
const params = {
	HostedZoneId: "Z123",
	EvalBaseDomain: base,
	AvailabilityZone: zone,
};
const host = `${tenant}.${base}`;
const bucket = "private-artifacts";
const shared = { params, output: { WildcardCertificateArn: "arn:cert" } };
const current = {
	params,
	output: {
		TenantCode: tenant,
		AppInstanceId: "i-app",
		WatchForwarderLambdaArn: "arn:watch",
		ArtifactBucket: bucket,
	},
};
function fixture({ records = [], options = {}, overrides = {} } = {}) {
	const calls = [];
	const aws = (service, action, args, where) => {
		const key = `${service} ${action}`;
		calls.push({ key, args, where });
		if (Object.hasOwn(overrides, action)) {
			const result = overrides[action];
			if (result instanceof Error) throw result;
			return result;
		}
		switch (key) {
			case "route53 get-hosted-zone":
				return {
					HostedZone: {
						Id: "/hostedzone/Z123",
						Name: "EXAMPLE.ORG.",
						Config: { PrivateZone: false },
					},
				};
			case "route53 list-resource-record-sets":
				return {
					ResourceRecordSets: records.map(([Name, Type]) => ({ Name, Type })),
				};
			case "s3api get-bucket-location":
				return { LocationConstraint: region };
			case "s3api get-public-access-block":
				return {
					PublicAccessBlockConfiguration: {
						BlockPublicAcls: true,
						BlockPublicPolicy: true,
						IgnorePublicAcls: true,
						RestrictPublicBuckets: true,
					},
				};
			case "ec2 describe-availability-zones":
				return { AvailabilityZones: [{ ZoneId: "apne1-az1", ZoneName: zone }] };
			case "service-quotas get-service-quota":
				return { Quota: { QuotaCode: args[3], Value: 2 } };
			case "ec2 describe-vpcs":
			case "ec2 describe-internet-gateways":
				return {
					[action === "describe-vpcs" ? "Vpcs" : "InternetGateways"]: [
						{ OwnerId: account },
						{ OwnerId: "111111111111" },
					],
				};
			default:
				throw new Error(key);
		}
	};
	const report = preflight({
		account,
		tenant,
		aws,
		hostedZoneId: params.HostedZoneId,
		evalBaseDomain: base,
		artifactBucket: bucket,
		hasCommand: () => true,
		selectZone(zones, preferred) {
			if (preferred && preferred !== zone) throw new Error("bad zone");
			return zones[0].ZoneName;
		},
		...options,
	});
	return {
		...report,
		calls,
		check: (name) => report.checks.find((c) => c.name === name),
	};
}

test("diagnosis uses only reads for the selected account and regional targets", () => {
	const r = fixture({
		records: [
			["example.org.", "NS"],
			["example.org.", "CAA"],
			["elsewhere.example.org.", "A"],
			[host, "TXT"],
		],
	});
	assert.ok(r.ok, JSON.stringify(r.checks));
	assert.equal(r.target.account, account);
	assert.equal(r.target.url, "https://dev01.eval.example.org");
	assert.equal(r.zone, zone);
	assert.equal(r.calls.length, 9);
	for (const { key, args, where } of r.calls) {
		assert.match(key, / (describe-|get-|list-)/);
		assert.equal(where, key.startsWith("route53 ") ? "us-east-1" : region);
		if (key.startsWith("s3api "))
			assert.deepEqual(args, [
				"--bucket",
				bucket,
				"--expected-bucket-owner",
				account,
			]);
	}
	assert.deepEqual(
		r.calls
			.filter((c) => c.key.startsWith("service-quotas "))
			.map((c) => c.args[3]),
		["L-F678F1CE", "L-A4707A72"],
	);
});

test("a full quota and missing local tools are reported together before deployment", () => {
	const full = [{ OwnerId: account }, { OwnerId: account }];
	const r = fixture({
		options: { hasCommand: (name) => name !== "tar" },
		overrides: {
			"describe-vpcs": { Vpcs: full },
			"describe-internet-gateways": { InternetGateways: full },
		},
	});
	assert.equal(r.ok, false);
	assert.match(r.check("local").message, /tar/);
	for (const key of ["vpc", "igw"]) {
		assert.equal(r.check(key).status, "error");
		assert.match(r.check(key).message, /2.*2.*3 以上/);
	}
});

test("new stacks refuse existing CAA, delegated subzones and competing host aliases", () => {
	for (const record of [
		[`${base}.`, "CAA"],
		[base, "CNAME"],
		[base, "NS"],
		[host, "CNAME"],
		[host, "A"],
		[host, "AAAA"],
	]) {
		assert.equal(fixture({ records: [record] }).check("dns").status, "error");
	}
	for (const [Name, PrivateZone] of [
		["example.org.", true],
		["ample.org.", false],
	]) {
		const r = fixture({
			overrides: {
				"get-hosted-zone": {
					HostedZone: { Id: "Z123", Name, Config: { PrivateZone } },
				},
			},
		});
		assert.equal(r.check("dns").status, "error");
	}
});

test("stack updates reuse matching records and consume no additional network quota", () => {
	const records = [
		[base, "CAA"],
		[host, "A"],
	];
	const r = fixture({ records, options: { shared, current } });
	assert.ok(r.ok, JSON.stringify(r.checks));
	assert.equal(r.check("vpc").status, "skip");
	assert.equal(r.check("igw").status, "skip");
	assert.ok(!r.calls.some((c) => c.key.startsWith("service-quotas ")));
	assert.equal(fixture({ records, options: { shared } }).ok, false);
	assert.equal(
		fixture({ options: { current, shared, artifactBucket: "other" } }).ok,
		false,
	);
});

test("missing evidence never passes; untrusted AWS stderr is omitted", () => {
	const denied = Object.assign(new Error("private context"), {
		awsCode: "AccessDenied",
	});
	for (const [name, action, result] of [
		[
			"dns",
			"list-resource-record-sets",
			{ ResourceRecordSets: [], NextToken: "more" },
		],
		["s3", "get-bucket-location", denied],
		["s3", "get-public-access-block", {}],
		["vpc", "describe-vpcs", { Vpcs: [{}] }],
		[
			"igw",
			"describe-internet-gateways",
			{ InternetGateways: [{ OwnerId: "unknown" }] },
		],
		[
			"igw",
			"describe-internet-gateways",
			{ InternetGateways: [], NextToken: "more" },
		],
		["igw", "get-service-quota", denied],
		["availability-zone", "describe-availability-zones", {}],
	]) {
		const r = fixture({ overrides: { [action]: result } });
		assert.equal(r.ok, false);
		assert.equal(r.check(name).status, "unknown");
		assert.doesNotMatch(JSON.stringify(r.checks), /private context/);
	}
	const wrongRegion = fixture({
		overrides: { "get-bucket-location": { LocationConstraint: null } },
	});
	assert.equal(wrongRegion.check("s3").status, "error");
	const publicBucket = fixture({
		overrides: {
			"get-public-access-block": {
				PublicAccessBlockConfiguration: {
					BlockPublicAcls: false,
					IgnorePublicAcls: true,
					BlockPublicPolicy: true,
					RestrictPublicBuckets: true,
				},
			},
		},
	});
	assert.equal(publicBucket.check("s3").status, "error");
});

test("an explicitly absent S3 block setting gives remediation instead of a generic access error", () => {
	const missing = Object.assign(new Error(), {
		awsCode: "NoSuchPublicAccessBlockConfiguration",
	});
	const { status, message } = fixture({
		overrides: { "get-public-access-block": missing },
	}).check("s3");
	assert.equal(status, "error");
	assert.match(message, /Block Public Access/);
});

test("only a complete inventory with fewer owned resources than the quota passes", () => {
	for (const [name, action, key] of [
		["vpc", "describe-vpcs", "Vpcs"],
		["igw", "describe-internet-gateways", "InternetGateways"],
	]) {
		for (let owned = 0; owned <= 3; owned++) {
			for (let foreign = 0; foreign <= 3; foreign++) {
				const rows = [
					...Array(foreign).fill({ OwnerId: "111111111111" }),
					...Array(owned).fill({ OwnerId: account }),
				];
				const run = (inventory, expected) => {
					const r = fixture({ overrides: { [action]: inventory } });
					const context = JSON.stringify({ name, inventory });
					assert.equal(r.check(name).status, expected, context);
					assert.equal(r.ok, expected === "ok", context);
					return r.check(name).message;
				};
				const message = run({ [key]: rows }, owned < 2 ? "ok" : "error");
				assert.match(message, new RegExp(`使用数 ${owned} / 上限 2`));
				run({ [key]: rows, NextToken: "more" }, "unknown");
				for (const OwnerId of [undefined, 111111111111, [account]]) {
					run({ [key]: [...rows, { OwnerId }] }, "unknown");
				}
			}
		}
	}
});

test("DNS zone suffixes match only on a label boundary, independent of case and root dot", () => {
	const domain = `nested.${base}`;
	for (let i = 0; i <= domain.indexOf("example.org"); i++) {
		if (domain[i] === ".") continue;
		const suffix = domain.slice(i);
		const covers = i === 0 || domain[i - 1] === ".";
		for (const Name of [suffix, `${suffix.toUpperCase()}.`]) {
			const r = fixture({
				options: { evalBaseDomain: domain },
				overrides: {
					"get-hosted-zone": {
						HostedZone: { Id: "Z123", Name, Config: { PrivateZone: false } },
					},
				},
			});
			assert.equal(r.check("dns").status, covers ? "ok" : "error", Name);
			assert.equal(r.ok, covers, Name);
		}
	}
});
