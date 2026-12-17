import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { verifyUploadPath } from "../artifacts.mjs";
import { releaseCommand, run, selectZone, validateTenant } from "../cli.mjs";

const tenant = "dev01";
const app = "i-aaa",
	nat = "i-bbb";
const sha = "3".repeat(64);
const payload = {
	sha,
	key: `bitovp/dev01/releases/${sha}.tgz`,
	file: "release.tgz",
	installArgs: ["unknown"],
};
const zone = {
	ZoneType: "availability-zone",
	State: "available",
	RegionName: "ap-northeast-1",
	ZoneId: "apne1-az1",
	ZoneName: "ap-northeast-1a",
};
const excluded = { ...zone, ZoneId: "apne1-az3", ZoneName: "ap-northeast-1c" };
const enabledBlock = {
	BlockPublicAcls: true,
	BlockPublicPolicy: true,
	IgnorePublicAcls: true,
	RestrictPublicBuckets: true,
};
const mockStack = (StackName, values) => ({
	Stacks: [
		{
			StackName,
			Outputs: Object.entries(values).map(([OutputKey, OutputValue]) => ({
				OutputKey,
				OutputValue,
			})),
		},
	],
});
function fixture(overrides = {}) {
	const calls = [],
		printed = [];
	const states = { [app]: "running", [nat]: "running" };
	const stack = mockStack("bitovp-dev01", {
		TenantCode: tenant,
		AppInstanceId: app,
		NatInstanceId: nat,
		AppUrl: "https://dev01.eval.example.org",
		LauncherUrl: "https://dev01.eval.example.org/_launcher",
		ArtifactBucket: "private-artifacts",
		WatchForwarderLambdaArn: "watch",
		WatchFailureQueueUrl: "queue",
	});
	stack.Stacks[0].Parameters = Object.entries({
		AvailabilityZone: zone.ZoneName,
		EvalBaseDomain: "eval.example.org",
		HostedZoneId: "Z123",
	}).map(([ParameterKey, ParameterValue]) => ({
		ParameterKey,
		ParameterValue,
	}));
	let sent;
	const aws = (service, command, args = [], target, mode) => {
		calls.push({ service, command, args, target, mode });
		if (overrides[command]) return overrides[command](args, calls);
		switch (command) {
			case "describe-stacks":
				if (target === "us-east-1")
					return mockStack("bitovp-eval-shared", {
						HostedZoneId: "Z123",
						EvalBaseDomain: "eval.example.org",
						WildcardCertificateArn: "arn:acm",
					});
				return stack;
			case "describe-instances":
				return {
					Reservations: [
						{
							Instances: [
								{ InstanceId: args[1], State: { Name: states[args[1]] } },
							],
						},
					],
				};
			case "start-instances":
				states[args[1]] = "running";
				return {};
			case "stop-instances":
				states[args[1]] = "stopped";
				return {};
			case "describe-instance-information":
				return {
					InstanceInformationList: [{ InstanceId: app, PingStatus: "Online" }],
				};
			case "send-command":
				sent = JSON.parse(args.at(-1)).commands[0];
				return { Command: { CommandId: "command" } };
			case "get-command-invocation":
				if (sent.endsWith("--poweroff")) states[app] = states[nat] = "stopped";
				return {
					Status: "Success",
					ResponseCode: 0,
					StandardOutputContent: '{"ok":true,"poweroff":true}',
				};
			case "get-bucket-location":
				return { LocationConstraint: "ap-northeast-1" };
			case "get-public-access-block":
				return { PublicAccessBlockConfiguration: enabledBlock };
			case "get-parameter":
				return {
					Parameter: {
						Value: args[1].startsWith("/aws/") ? "ami-abc" : "a".repeat(24),
					},
				};
			case "get-policy":
				throw Object.assign(new Error(), {
					awsCode: "ResourceNotFoundException",
				});
			case "get-queue-attributes":
				return {
					Attributes: Object.fromEntries(
						args.slice(3).map((key) => [key, "0"]),
					),
				};
			case "describe-availability-zones":
				return { AvailabilityZones: [excluded, zone] };
			case "deploy":
			case "put-object":
			case "delete-object":
			case "delete-parameter":
			case "delete-stack":
			case "wait":
				return {};
			default:
				assert.fail(command);
		}
	};
	const invoke = (command, ...args) =>
		run([command, tenant, ...args], {
			aws,
			wait: async () => {},
			print: (value) => printed.push(value),
			env: { CONFIRM_STACK_DELETE: tenant, ALERT_EMAIL: "mail@example.org" },
			pack: async (code, options, use) => {
				assert.equal(code, tenant);
				return use(
					options
						? payload
						: { key: `bitovp/dev01/${sha}.zip`, file: "code.zip" },
				);
			},
		});
	return { calls, printed, states, invoke, stack };
}
test("CLI accepts only abstract tenant IDs and chooses a supported zone by ID, independent of account mapping", () => {
	for (const name of ["dev01", "t11", "t000000"]) validateTenant(name);
	for (const name of ["real", "x01", "dev1", "t1234567", "dev01/foo"])
		assert.throws(() => validateTenant(name));
	assert.equal(selectZone([excluded, zone]), zone.ZoneName);
	assert.throws(() => selectZone([excluded, zone], excluded.ZoneName));
	assert.throws(() => selectZone([{ ...zone, ZoneId: "" }]));
	const check = spawnSync(
		"bash",
		["scripts/aws-demo.sh", "status", "customer"],
		{ encoding: "utf8" },
	);
	assert.equal(check.status, 2);
});
test("stack deployment uses shared outputs and a private, same-region artifact bucket", async () => {
	const { invoke, calls } = fixture();
	await invoke("stack-deploy");
	const deploy = calls.find((call) => call.command === "deploy");
	assert.equal(deploy.mode, "deploy");
	assert.equal(deploy.target, "ap-northeast-1");
	assert.ok(deploy.args.includes(`AvailabilityZone=${zone.ZoneName}`));
	assert.ok(deploy.args.includes("HostedZoneId=Z123"));
	assert.equal(calls.filter((call) => call.command === "put-object").length, 1);
	const bad = fixture({
		"get-public-access-block": () => ({
			PublicAccessBlockConfiguration: {
				...enabledBlock,
				BlockPublicPolicy: false,
			},
		}),
	});
	await assert.rejects(bad.invoke("stack-deploy"), /Block Public/);
	assert.ok(!bad.calls.some((call) => call.command === "put-object"));
});
test("launcher-code does not burn the first access code unless requested", async () => {
	const { invoke, calls, printed } = fixture();
	await invoke("launcher-code");
	assert.ok(!calls.some((item) => item.command === "delete-parameter"));
	await invoke("launcher-code", "--burn");
	assert.equal(calls.at(-1).command, "delete-parameter");
	assert.deepEqual(printed, ["a".repeat(24), "a".repeat(24)]);
});
test("up waits for both instances and the host health script, down uses only safe shutdown", async () => {
	const { invoke, states, calls } = fixture();
	states[app] = states[nat] = "stopped";
	await invoke("up");
	assert.deepEqual(
		calls.filter((c) => c.command === "start-instances").map((c) => c.args[1]),
		[nat, app],
	);
	assert.match(
		calls.find((c) => c.command === "send-command").args.at(-1),
		/wait-healthy\.sh/,
	);
	await invoke("down");
	assert.ok(!calls.some((c) => c.command === "stop-instances"));
	assert.equal(states[app], "stopped");
});
test("stack-delete refuses remaining bucket, SQS, and active-job evidence and requires successful safe stop", async () => {
	for (const fail of [
		{
			"get-policy": () => ({
				Policy: JSON.stringify({ Statement: [{ Sid: "present" }] }),
			}),
		},
		{
			"get-queue-attributes": () => ({
				Attributes: { ApproximateNumberOfMessages: "1" },
			}),
		},
		{
			"get-command-invocation": () => ({
				Status: "Failed",
				ResponseCode: 1,
				StandardOutputContent: '{"ok":false}',
			}),
		},
		{
			"get-command-invocation": () => ({
				Status: "Success",
				ResponseCode: 0,
				StandardOutputContent: '{"ok":true}',
			}),
		},
	]) {
		const { invoke, calls } = fixture(fail);
		await assert.rejects(invoke("stack-delete"));
		assert.ok(
			!calls.some((c) =>
				["delete-stack", "stop-instances"].includes(c.command),
			),
		);
	}
	const { invoke, calls } = fixture();
	await invoke("stack-delete");
	assert.deepEqual(
		calls.slice(-2).map((c) => c.command),
		["delete-stack", "wait"],
	);
	assert.equal(calls.filter((c) => c.command === "get-policy").length, 2);
});
test("deployment sends a hash-checked source bundle, cleans it on failure and never passes credentials", async () => {
	const { invoke, calls } = fixture({
		"get-command-invocation": () => ({ Status: "Failed", ResponseCode: 1 }),
	});
	await assert.rejects(invoke("deploy", "--local"));
	assert.equal(calls.at(-1).command, "delete-object");
	const script = JSON.parse(
		calls.find((c) => c.command === "send-command").args.at(-1),
	).commands[0];
	assert.ok(script.includes("sha256sum --check -"));
	assert.equal(script, releaseCommand("private-artifacts", payload));
	assert.doesNotMatch(script, /MASTER_KEY|AUTH_SESSION_SECRET|PASSWORD/);
	assert.throws(() => releaseCommand("x;", payload));
	for (const path of [
		"apps/.env",
		"scripts/test.pem",
		"scripts/../../file",
		"packages/key.p12",
		"/tmp/foo",
		"docs/private",
	])
		assert.throws(() => verifyUploadPath(path));
});
