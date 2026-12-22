import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyUploadPath } from "../artifacts.mjs";
import { releaseCommand, run, selectZone, validateTenant } from "../cli.mjs";
import { watchRetirement } from "./watch-retirement.mjs";

const tenant = "dev01";
const account = "000000000000";
const stackId = `arn:aws:cloudformation:ap-northeast-1:${account}:stack/bitovp-${tenant}/00000000-0000-0000-0000-000000000001`;
const forwarder = `arn:aws:lambda:ap-northeast-1:${account}:function:bitovp-${tenant}-watch`;
const queue = `https://sqs.ap-northeast-1.amazonaws.com/${account}/bitovp-${tenant}-watch-failures`;
const retirementMs = 365 * 60000;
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
			StackId: `arn:aws:cloudformation:us-east-1:000000000000:stack/${StackName}/11111111-1111-1111-1111-111111111111`,
			StackStatus: "CREATE_COMPLETE",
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
		HostBootstrapVersion: "ssm-only-v1",
		AppInstanceId: app,
		NatInstanceId: nat,
		AppUrl: "https://dev01.eval.example.org",
		LauncherUrl: "https://dev01.eval.example.org/_launcher",
		ArtifactBucket: "private-artifacts",
		WatchForwarderLambdaArn: forwarder,
		WatchFailureQueueUrl: queue,
	});
	stack.Stacks[0].StackId = stackId;
	const clock = { now: Date.parse("2026-12-01T00:00:00Z") };
	let marker;
	stack.Stacks[0].Parameters = Object.entries({
		WatchFolderLambdaEnabled: "true",
		RotateSecretsVersion: "2",
		AvailabilityZone: zone.ZoneName,
		EvalBaseDomain: "eval.example.org",
		HostedZoneId: "Z123",
	}).map(([ParameterKey, ParameterValue]) => ({
		ParameterKey,
		ParameterValue,
	}));
	const env = { CONFIRM_STACK_DELETE: tenant, ALERT_EMAIL: "mail@example.org" };
	const probes = [];
	const health = (url, init) => {
		probes.push({ url, init });
		return overrides.health
			? overrides.health(url, init)
			: new Response(null, { headers: { "x-bitovp-launcher-ready": "1" } });
	};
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
				if (/--(poweroff|retire)$/.test(sent))
					states[app] = states[nat] = "stopped";
				return {
					Status: "Success",
					ResponseCode: 0,
					StandardOutputContent:
						'{"ok":true,"stopProtocol":1,"retirementProtocol":1,"blockers":[],"poweroff":true}',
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
			case "head-object":
				if (!marker)
					throw Object.assign(new Error("absent"), { awsCode: "403" });
				return marker;
			case "put-object": {
				if (!args.includes("--metadata")) return {};
				const arg = (key) => args[args.indexOf(key) + 1];
				assert.equal(arg("--bucket"), "private-artifacts");
				assert.equal(arg("--expected-bucket-owner"), account);
				assert.equal(
					arg("--key"),
					`bitovp/dev01/watch-retirement/${stackId.split("/").at(-1)}`,
				);
				if (
					marker
						? arg("--if-match") !== marker.ETag
						: arg("--if-none-match") !== "*"
				)
					throw new Error("PreconditionFailed");
				const ETag = JSON.stringify(readFileSync(arg("--body"), "utf8"));
				marker = {
					ETag,
					Metadata: JSON.parse(arg("--metadata")),
					LastModified: new Date(clock.now).toISOString(),
				};
				return { ETag };
			}
			case "deploy":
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
			env,
			health,
			pack: async (code, options, use) => {
				assert.equal(code, tenant);
				return use(
					options
						? payload
						: { key: `bitovp/dev01/${sha}.zip`, file: "code.zip" },
				);
			},
		});
	const watch = (recovery) =>
		watchRetirement(
			aws,
			stackId,
			Object.fromEntries(
				stack.Stacks[0].Outputs.map(({ OutputKey, OutputValue }) => [
					OutputKey,
					OutputValue,
				]),
			),
			recovery,
		);
	return { calls, printed, states, invoke, stack, env, probes, watch, clock };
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
test("never send changed user data to an existing tenant created before SSH masking", async () => {
	const { calls, stack, env, invoke } = fixture();
	stack.Stacks[0].Outputs = stack.Stacks[0].Outputs.filter(
		(x) => x.OutputKey !== "HostBootstrapVersion",
	);
	env.ROTATE_SECRETS_VERSION = "3";
	await assert.rejects(invoke("stack-deploy"), /bootstrap/i);
	assert.ok(
		!calls.some((c) =>
			["put-object", "deploy", "send-command", "stop-instances"].includes(
				c.command,
			),
		),
	);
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
		const { invoke, calls, watch, clock } = fixture(fail);
		watch().edit(true, () => {});
		clock.now += retirementMs;
		await assert.rejects(invoke("stack-delete"));
		assert.ok(
			!calls.some((c) =>
				["delete-stack", "stop-instances"].includes(c.command),
			),
		);
	}
	const { invoke, calls, watch, clock } = fixture();
	watch().edit(true, () => {});
	clock.now += retirementMs;
	calls.length = 0;
	await invoke("stack-delete");
	assert.ok(
		calls.some(
			(c) =>
				c.command === "send-command" &&
				JSON.stringify(c.args).includes("--retire"),
		),
	);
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

test("retrying a committed rotation reacquires both locks and checks the public gateway", async () => {
	let attempts = 0;
	const { invoke, calls, env, probes } = fixture({
		"get-command-invocation": () =>
			++attempts === 1
				? { Status: "Failed", ResponseCode: 1 }
				: { Status: "Success", ResponseCode: 0 },
	});
	env.ROTATE_SECRETS_VERSION = "2";
	await assert.rejects(invoke("stack-deploy"), /ended with Failed/);
	assert.equal(probes.length, 0);
	await invoke("stack-deploy");
	const sent = calls.filter((c) => c.command === "send-command");
	assert.equal(sent.length, 2);
	const script = JSON.parse(sent[1].args.at(-1)).commands[0];
	assert.match(script, /bitovp-deploy\.lock\nflock -n 8/);
	assert.match(script, /bitovp-safe-stop\.lock\nflock -n 9/);
	assert.match(script, /test ! -e \/run\/bitovp-gateway\/draining/);
	assert.match(script, /test ! -e \.deploy-pending\/journal\.json/);
	assert.match(
		script,
		/refresh-origin\.sh\ndocker compose .*--no-deps --force-recreate -d gateway\n.*wait-healthy\.sh/,
	);
	assert.doesNotMatch(script, /ORIGIN_VERIFY|if test -x/);
	assert.equal(probes.length, 1);
	assert.equal(probes[0].url, "https://dev01.eval.example.org/api/health");
	assert.equal(probes[0].init.redirect, "error");
	assert.deepEqual(probes[0].init.headers, { "x-bitovp-launcher-probe": "1" });
});
test("public 403, missing readiness or network failure cannot confirm a rotated gateway", async () => {
	for (const health of [
		() => new Response(null, { status: 403 }),
		() => new Response(null),
		() => {
			throw new Error("unreachable");
		},
	]) {
		const { invoke, env, probes } = fixture({ health });
		env.ROTATE_SECRETS_VERSION = "2";
		await assert.rejects(invoke("stack-deploy"), /Public CloudFront health/);
		assert.ok(probes.length > 1);
	}
});
test("rotation on a stopped app defers verification to a deliberate start", async () => {
	const { invoke, calls, env, probes, states, printed } = fixture();
	states[app] = states[nat] = "stopped";
	env.ROTATE_SECRETS_VERSION = "2";
	await invoke("stack-deploy");
	assert.ok(
		!calls.some(({ command }) =>
			["send-command", "start-instances"].includes(command),
		),
	);
	assert.ok(printed.some((line) => line.includes("deferred")));
	assert.equal(probes.length, 0);
	await invoke("up");
	assert.equal(probes.length, 1);
});

test("only the final detach starts the retirement window; a reattach invalidates it", async () => {
	let grants = [{ Sid: "otherBucket" }];
	const { watch, invoke, clock, calls } = fixture({
		"get-policy": () => ({ Policy: JSON.stringify({ Statement: grants }) }),
	});
	const retirement = watch();
	assert.equal(retirement.edit(true, () => {}).state, "open");
	await assert.rejects(invoke("stack-delete"), /External permissions/);
	const initial = retirement.edit(true, () => {
		grants = [];
	});
	assert.equal(initial.deleteAfter, "2026-12-01T06:05:00.000Z");
	const template = readFileSync(
		"deploy/aws-cpu-demo/tenant-stack-ap-northeast-1.yaml",
		"utf8",
	);
	const eventAge = Number(
		template.match(
			/WatchFailureRouting:[\s\S]*?MaximumEventAgeInSeconds: (\d+)/,
		)?.[1],
	);
	const timeout = Number(
		template.match(/WatchForwarder:[\s\S]*?Timeout: (\d+)/)?.[1],
	);
	assert.ok(
		Date.parse(initial.deleteAfter) - clock.now >=
			(eventAge + timeout + 180) * 1000,
	);
	clock.now += retirementMs - 1000;
	await assert.rejects(invoke("stack-delete"), /06:05:00/);
	assert.equal(
		retirement.edit(false, () => {
			grants = [{ Sid: "newBucket" }];
		}).state,
		"open",
	);
	clock.now += 1000;
	const last = retirement.edit(true, () => {
		grants = [];
	});
	assert.equal(last.deleteAfter, "2026-12-01T12:10:00.000Z");
	await assert.rejects(invoke("stack-delete"), /12:10:00/);
	assert.ok(
		!calls.some(({ command }) =>
			["send-command", "delete-stack"].includes(command),
		),
	);
	clock.now += retirementMs;
	await invoke("stack-delete");
	assert.throws(
		() => retirement.edit(false, () => assert.fail()),
		/being deleted/,
	);
});
test("a missing detach record starts a server-timed window without stopping or deleting", async () => {
	const { invoke, clock, watch, calls } = fixture();
	await assert.rejects(invoke("stack-delete"), /06:05:00/);
	clock.now += 60 * 60 * 1000;
	await assert.rejects(invoke("stack-delete"), /06:05:00/);
	assert.ok(
		!calls.some(({ command }) =>
			["send-command", "delete-stack"].includes(command),
		),
	);
	clock.now += retirementMs;
	await invoke("stack-delete");
	assert.equal(watch().describe().state, "deleting");
	assert.equal(
		calls.find(({ command }) => command === "delete-stack").args[1],
		stackId,
	);
});
test("an edit in progress or a complete attach/detach racing shutdown blocks deletion", async () => {
	let race;
	const { watch, invoke, clock, calls } = fixture({
		"get-queue-attributes": (args) => {
			race?.();
			return {
				Attributes: Object.fromEntries(args.slice(3).map((key) => [key, "0"])),
			};
		},
	});
	const control = watch();
	control.edit(true, () => {
		assert.throws(
			() => watch().edit(false, () => assert.fail()),
			/Watch edit in progress/,
		);
		assert.throws(() => watch().ready(), /Watch edit in progress/);
	});
	clock.now += retirementMs;
	race = () => {
		race = undefined;
		watch().edit(false, () => {});
		watch().edit(true, () => {});
	};
	await assert.rejects(invoke("stack-delete"), /PreconditionFailed/);
	assert.equal(control.describe().state, "detached");
	assert.ok(!calls.some(({ command }) => command === "delete-stack"));
});
test("late visible, delayed, in-flight or unknown failures retain the stack after safe stop", async () => {
	for (const [key, value] of [
		["ApproximateNumberOfMessages", "1"],
		["ApproximateNumberOfMessagesDelayed", "1"],
		["ApproximateNumberOfMessagesNotVisible", "1"],
		["ApproximateNumberOfMessages", null],
	]) {
		let scans = 0;
		const { watch, invoke, clock, calls } = fixture({
			"get-queue-attributes": (args) => {
				const Attributes = Object.fromEntries(
					args.slice(3).map((k) => [k, "0"]),
				);
				if (++scans === 2) Attributes[key] = value;
				return { Attributes };
			},
		});
		watch().edit(true, () => {});
		clock.now += retirementMs;
		await assert.rejects(invoke("stack-delete"), /queue/);
		assert.equal(scans, 2);
		assert.ok(!calls.some(({ command }) => command === "delete-stack"));
	}
});
test("Watch disabled requires explicit stack evidence; cross-tenant or missing outputs fail closed", async () => {
	const f = fixture();
	const s = f.stack.Stacks[0];
	s.Outputs.find((o) => o.OutputKey === "WatchForwarderLambdaArn").OutputValue =
		forwarder.replace("dev01", "dev02");
	await assert.rejects(f.invoke("stack-delete"), /identity/);
	s.Outputs = s.Outputs.filter((o) => !o.OutputKey.startsWith("Watch"));
	await assert.rejects(f.invoke("stack-delete"), /identity/);
	s.Parameters.find(
		(o) => o.ParameterKey === "WatchFolderLambdaEnabled",
	).ParameterValue = "false";
	await f.invoke("stack-delete");
	assert.ok(
		!f.calls.some(({ command }) =>
			["head-object", "get-policy", "get-queue-attributes"].includes(command),
		),
	);
	assert.equal(f.calls.at(-2).command, "delete-stack");
});

test("stale or blank rotation parameters never refresh the live gateway", async () => {
	for (const version of ["3", ""]) {
		const { invoke, env, calls, probes } = fixture();
		env.ROTATE_SECRETS_VERSION = version;
		await assert.rejects(
			invoke("stack-deploy"),
			/rotation version|ROTATE_SECRETS_VERSION/,
		);
		assert.ok(!calls.some(({ command }) => command === "send-command"));
		assert.equal(probes.length, 0);
	}
});
test("unknown, interrupted, or replaced edit receipts cannot authorize stack deletion", async () => {
	const { watch, invoke } = fixture();
	// Simulate a dead process by snapshotting the live editor and reclaiming
	// it. The original editor must not be able to release the new lease.
	let token;
	assert.throws(
		() =>
			watch().edit(true, () => {
				assert.throws(
					() => watch().edit(false, () => assert.fail()),
					(error) => {
						token = /WATCH_EDIT_RECOVERY=([a-f0-9]+)/.exec(error.message)?.[1];
						return Boolean(token);
					},
				);
				assert.throws(
					() => watch("wrong").edit(true, () => assert.fail()),
					/in progress/,
				);
				watch(token).edit(false, () => {});
			}),
		/PreconditionFailed/,
	);
	assert.equal(watch().describe().state, "open");
	await assert.rejects(invoke("stack-delete"), /pending/);
	assert.throws(
		() =>
			watch().edit(true, () => {
				throw new Error("interrupted");
			}),
		/interrupted/,
	);
	assert.equal(watch().describe().state, "open");
});
test("new non-S3 invoke permissions during shutdown reset the recorded retirement", async () => {
	let scans = 0;
	const { watch, invoke, clock, calls } = fixture({
		"get-policy": () => ({
			Policy: JSON.stringify({
				Statement:
					++scans === 3
						? [
								{
									Principal: { Service: "events.amazonaws.com" },
									Action: "lambda:InvokeFunction",
								},
							]
						: [],
			}),
		}),
	});
	watch().edit(true, () => {});
	clock.now += retirementMs;
	await assert.rejects(invoke("stack-delete"), /permissions changed/);
	assert.equal(watch().describe().state, "open");
	assert.ok(!calls.some(({ command }) => command === "delete-stack"));
});

test("delete refuses outdated hosts and rejects a legacy receipt even if the preflight was current", async () => {
	for (const current of [false, true]) {
		let sent = 0;
		const { watch, clock, invoke, calls } = fixture({
			"get-command-invocation": () => ({
				Status: "Success",
				ResponseCode: 0,
				StandardOutputContent: JSON.stringify({
					ok: true,
					poweroff: true,
					blockers: [],
					stopProtocol: 1,
					...(++sent === 1 && current
						? { stopProtocol: 1, retirementProtocol: 1 }
						: {}),
				}),
			}),
		});
		watch().edit(true, () => {});
		clock.now += retirementMs;
		await assert.rejects(invoke("stack-delete"), /shutdown protocol/);
		assert.equal(sent, current ? 2 : 1);
		assert(!calls.some((c) => c.command === "delete-stack"));
	}
});

test("a restrictive local umask does not prevent non-root containers from reading source", () => {
	const parent = mkdtempSync(join(tmpdir(), "bitovp-modes-"));
	const stage = join(parent, "stage");
	try {
		mkdirSync(stage, { mode: 0o700 });
		mkdirSync(join(stage, "src"), { mode: 0o700 });
		for (const [path, mode] of [
			[".env", 0o600],
			["stage/src/index.ts", 0o600],
			["stage/start.sh", 0o700],
		]) {
			writeFileSync(join(parent, path), "test");
			chmodSync(join(parent, path), mode);
		}
		const script = releaseCommand("private-artifacts", payload)
			.split("rm source.tgz\n")[1]
			.split("./deploy/aws-cpu-demo/host-scripts/install.sh")[0];
		const result = spawnSync("bash", ["-eu", "-c", script], {
			cwd: stage,
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		const mode = (path) => statSync(join(parent, path)).mode & 0o777;
		assert.equal(mode("stage/src/index.ts"), 0o644);
		assert.equal(mode("stage/start.sh"), 0o755);
		assert.equal(mode("stage/src"), 0o755);
		assert.equal(mode("stage"), 0o700);
		assert.equal(mode(".env"), 0o600);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

async function startSetup(changeShared = (s) => s, changeTenant = () => {}) {
	let tenantReads = 0;
	const zoneId = "Z123",
		base = "eval.example.org",
		sharedName = "bitovp-eval-shared";
	const created = new Map();
	const { calls, env, invoke, printed, probes, stack } = fixture({
		"get-caller-identity": () => ({ Account: account }),
		"describe-stacks": (args) => {
			const found = created.get(args[1]);
			if (!found)
				throw Object.assign(new Error("does not exist"), {
					awsCode: "ValidationError",
				});
			if (args[1] === "bitovp-dev01")
				changeTenant(found.Stacks[0], ++tenantReads);
			return found;
		},
		"get-hosted-zone": () => ({
			HostedZone: {
				Id: zoneId,
				Name: "example.org.",
				Config: { PrivateZone: false },
			},
		}),
		"list-resource-record-sets": () => ({ ResourceRecordSets: [] }),
		"get-service-quota": (args) => ({
			Quota: { QuotaCode: args.at(-1), Value: 5 },
		}),
		"describe-vpcs": () => ({ Vpcs: [] }),
		"describe-internet-gateways": () => ({ InternetGateways: [] }),
		"create-stack": (args) => {
			const name = args[1];
			const shared = name === sharedName;
			const id = shared
				? stackId
						.replace("ap-northeast-1", "us-east-1")
						.replace("bitovp-dev01", name)
				: stackId;
			const template = shared
				? "shared-cert-us-east-1"
				: "tenant-stack-ap-northeast-1";
			assert.equal(
				args[args.indexOf("--template-body") + 1],
				spawnSync(
					"git",
					["show", `HEAD:deploy/aws-cpu-demo/${template}.yaml`],
					{ encoding: "utf8" },
				).stdout,
			);
			const p = Object.fromEntries(
				JSON.parse(args.at(-1)).map((x) => [x.ParameterKey, x.ParameterValue]),
			);
			assert.equal(p.HostedZoneId, zoneId);
			assert.equal(p.EvalBaseDomain, base);
			if (!shared) assert.equal(p.WildcardCertificateArn, "arn:acm");
			const result = shared
				? mockStack(name, { ...p, WildcardCertificateArn: "arn:acm" })
				: stack;
			if (!shared) {
				result.Stacks[0].Outputs.push({
					OutputKey: "DomainMode",
					OutputValue: p.DomainMode,
				});
				result.Stacks[0].Parameters.push(
					{ ParameterKey: "DomainMode", ParameterValue: p.DomainMode },
					{ ParameterKey: "WebAclArn", ParameterValue: p.WebAclArn },
				);
			}
			result.Stacks[0].StackId = id;
			result.Stacks[0].StackStatus = "CREATE_COMPLETE";
			if (shared) changeShared(result.Stacks[0]);
			created.set(name, result);
			return { StackId: id };
		},
	});
	Object.assign(env, {
		HOSTED_ZONE_ID: zoneId,
		EVAL_BASE_DOMAIN: base,
		EXPECTED_AWS_ACCOUNT_ID: account,
		ARTIFACT_BUCKET: "private-artifacts",
	});
	await invoke("setup", "--apply");
	return { calls, created, printed, probes, sharedName };
}
test("setup refuses a replaced shared stack or a WAF change before creating the tenant", async () => {
	await assert.rejects(
		startSetup((s) => {
			s.StackId += "-replaced";
		}),
		/Shared stack/,
	);
	await assert.rejects(
		startSetup((s) => {
			s.Parameters = [
				{ ParameterKey: "AllowedUiCidrs", ParameterValue: "192.0.2.1/32" },
			];
		}),
		/Shared stack/,
	);
});
test("setup drives both create-only stacks through verified public readiness before handoff", async () => {
	const { calls, created, printed, probes, sharedName } = await startSetup();
	assert.deepEqual([...created.keys()], [sharedName, "bitovp-dev01"]);
	assert.equal(calls.filter((c) => c.command === "wait").length, 2);
	assert.equal(calls.filter((c) => c.command === "send-command").length, 1);
	assert.equal(probes[0].url, "https://dev01.eval.example.org/api/health");
	assert.ok(
		!calls.some((c) =>
			["deploy", "delete-parameter", "start-session"].includes(c.command),
		),
	);
	assert.match(
		printed.join("\n"),
		/https:\/\/dev01\.eval\.example\.org\/setup/,
	);
});
test("setup-code uses a separate interactive administrator session, never a logged Run Command", async () => {
	const { invoke, calls, printed } = fixture({ "start-session": () => ({}) });
	await invoke("setup-code");
	const session = calls.at(-1);
	assert.equal(session.command, "start-session");
	assert.equal(session.mode, "session");
	assert.deepEqual(session.args.slice(0, 4), [
		"--target",
		app,
		"--document-name",
		"AWS-StartInteractiveCommand",
	]);
	assert.match(
		JSON.parse(session.args.at(-1)).command[0],
		/logs --no-color --no-log-prefix --since 59m web .*setup-code:.*tail -1/,
	);
	assert.deepEqual(printed, []);
});

test("a replacement instance in the same stack is never given a setup command", async () => {
	for (const trigger of [2, 3]) {
		await assert.rejects(
			startSetup(undefined, (stack, read) => {
				if (read === trigger)
					stack.Outputs.find(
						(o) => o.OutputKey === "AppInstanceId",
					).OutputValue = "i-abc";
			}),
			/Deployment target changed/,
		);
	}
});

test("the handoff never reads or burns codes after an account or stack ARN mismatch", async () => {
	for (const args of [["setup-code"], ["launcher-code", "--burn"]]) {
		for (const mismatch of ["caller", "stack"]) {
			const other = "111111111111";
			const { invoke, env, stack, calls } = fixture({
				"get-caller-identity": () => ({
					Account: mismatch === "caller" ? other : account,
				}),
				"start-session": () => ({}),
			});
			env.EXPECTED_AWS_ACCOUNT_ID = account;
			if (mismatch === "stack")
				stack.Stacks[0].StackId = stackId.replace(account, other);
			await assert.rejects(invoke(...args), /AWS account/);
			assert.ok(
				!calls.some((c) =>
					["start-session", "get-parameter", "delete-parameter"].includes(
						c.command,
					),
				),
			);
		}
	}
});
test("setup does not follow an update in progress", async () => {
	await assert.rejects(
		startSetup(undefined, (stack, read) => {
			if (read === 2) stack.StackStatus = "UPDATE_IN_PROGRESS";
		}),
		/Deployment target changed/,
	);
});
test("setup-code rejects missing or stale logs and shows only a recent setup line", async () => {
	const { invoke, calls } = fixture({ "start-session": () => ({}) });
	await invoke("setup-code");
	const cmd = JSON.parse(calls.at(-1).args.at(-1)).command[0];
	assert.match(cmd, /^sudo sh -c '.*'$/s);
	const script = cmd
		.slice("sudo sh -c '".length, -1)
		.replace("cd /opt/bitovp", "cd .");
	const sample =
		"[auth] setup-code: example-code (valid 60 minutes; enter it at /setup)";
	for (const age of ["none", "old", "fresh"]) {
		const probe = spawnSync(
			"sh",
			[
				"-c",
				`docker(){
 echo unrelated
 if [ "$age" = old ];then
   case " $* " in *" --since 59m "*) return;;esac
 fi
 if [ "$age" != none ];then echo "$sample";fi
}
${script}`,
			],
			{ encoding: "utf8", env: { age, sample, PATH: process.env.PATH } },
		);
		if (age === "fresh") {
			assert.equal(probe.status, 0);
			assert.equal(probe.stdout.trim(), sample);
		} else {
			assert.equal(probe.status, 1);
			assert.match(probe.stderr, /60/);
			assert.doesNotMatch(probe.stdout, /example-code/);
		}
	}
});

test("setup recovery pins the verified stack, instance, URL, bucket and revision without creating resources", async () => {
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).stdout.trim();
	for (const change of [
		"none",
		"stack",
		"instance",
		"late",
		"status",
		"bucket",
		"origin",
		"revision",
		"unbound",
	]) {
		let reads = 0;
		const setOutput = (name, value) =>
			(stack.Stacks[0].Outputs.find((o) => o.OutputKey === name).OutputValue =
				value);
		const { invoke, env, stack, calls, printed } = fixture({
			"get-caller-identity": () => ({ Account: account }),
			"describe-stacks": () => {
				reads++;
				if (change === "late" && reads === 2)
					setOutput("AppInstanceId", "i-abc");
				return stack;
			},
		});
		Object.assign(env, {
			HOSTED_ZONE_ID: "Z123",
			ARTIFACT_BUCKET: "private-artifacts",
			EXPECTED_AWS_ACCOUNT_ID: account,
			EVAL_BASE_DOMAIN: "eval.example.org",
		});
		stack.Stacks[0].StackStatus = "CREATE_COMPLETE";
		if (change === "instance") setOutput("AppInstanceId", "i-abc");
		if (change === "stack")
			stack.Stacks[0].StackId = stackId.replace(/1$/, "2");
		if (change === "status") stack.Stacks[0].StackStatus = "UPDATE_IN_PROGRESS";
		if (change === "bucket") setOutput("ArtifactBucket", "different");
		if (change === "origin")
			setOutput("AppUrl", "https://different.example.org");
		if (change === "unbound") delete env.EXPECTED_AWS_ACCOUNT_ID;
		const attempt = invoke(
			"setup",
			"--resume",
			stackId,
			app,
			change === "revision" ? "HEAD" : revision,
		);
		if (change === "none") {
			await attempt;
			assert.ok(printed.some((x) => x.includes("/setup")));
		} else
			await assert.rejects(
				attempt,
				/Deployment target|commit|EXPECTED_AWS_ACCOUNT_ID/,
			);
		const count = (cmd) => calls.filter((c) => c.command === cmd).length;
		assert.equal(count("send-command"), change === "none" ? 1 : 0);
		assert.equal(
			count("put-object"),
			["none", "late"].includes(change) ? 1 : 0,
		);
		assert.equal(count("delete-object"), count("put-object"));
		assert.equal(count("create-stack"), 0);
	}
});

const cfHost = "d123.cloudfront.net";
const cfUrl = `https://${cfHost}`;
const ranges = "192.0.2.0/24";
const aclArn = `arn:aws:wafv2:us-east-1:${account}:global/webacl/shared/11111111-1111-1111-1111-111111111111`;
const sharedName = "bitovp-eval-shared";
function describeTenant(stack, webAcl = "") {
	const s = stack.Stacks[0];
	const parameters = {
		...Object.fromEntries(
			s.Parameters.map((p) => [p.ParameterKey, p.ParameterValue]),
		),
		DomainMode: "cloudfront",
		HostedZoneId: "",
		EvalBaseDomain: "",
		WildcardCertificateArn: "",
		WebAclArn: webAcl,
	};
	const outputs = {
		...Object.fromEntries(s.Outputs.map((o) => [o.OutputKey, o.OutputValue])),
		DomainMode: "cloudfront",
		AppUrl: cfUrl,
		LauncherUrl: `${cfUrl}/_launcher`,
		DistributionDomainName: cfHost,
		HostBootstrapVersion: "ssm-only-v2-cloudfront",
	};
	s.Outputs = mockStack(s.StackName, outputs).Stacks[0].Outputs;
	s.Parameters = Object.entries(parameters).map(
		([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }),
	);
	s.StackStatus = "CREATE_COMPLETE";
	return s;
}

function sharedWaf(mode) {
	const shared = mockStack(sharedName, {
		DomainMode: mode,
		WebAclArn: aclArn,
		...(mode === "custom"
			? {
					HostedZoneId: "Z123",
					EvalBaseDomain: "eval.example.org",
					WildcardCertificateArn: "arn:acm",
				}
			: {}),
	});
	shared.Stacks[0].Parameters = [
		{ ParameterKey: "DomainMode", ParameterValue: mode },
		{ ParameterKey: "AllowedUiCidrs", ParameterValue: ranges },
	];
	return shared;
}

test("setup propagates --domain-mode to both child stacks and installer, with no edge calls unless WAF is requested", async () => {
	for (const initial of ["none", "create", "custom", "cloudfront"]) {
		const waf = initial !== "none";
		let edge = ["custom", "cloudfront"].includes(initial)
			? sharedWaf(initial)
			: undefined;
		let appStack;
		const missing = () => {
			throw Object.assign(new Error("does not exist"), {
				awsCode: "ValidationError",
			});
		};
		const { calls, env, invoke, stack, printed, probes } = fixture({
			"get-caller-identity": () => ({ Account: account }),
			"describe-stacks": ([, name]) =>
				(name === sharedName ? edge : appStack) ?? missing(),
			"get-service-quota": (args) => ({
				Quota: { QuotaCode: args.at(-1), Value: 5 },
			}),
			"describe-vpcs": () => ({ Vpcs: [] }),
			"describe-internet-gateways": () => ({ InternetGateways: [] }),
			"create-stack": (args) => {
				const p = Object.fromEntries(
					JSON.parse(args.at(-1)).map((i) => [
						i.ParameterKey,
						i.ParameterValue,
					]),
				);
				assert.equal(p.DomainMode, "cloudfront");
				assert.equal(p.HostedZoneId, "");
				assert.equal(p.EvalBaseDomain, "");
				if (args[1] === sharedName) {
					assert.equal(initial, "create");
					assert.equal(p.AllowedUiCidrs, ranges);
					edge = sharedWaf("cloudfront");
					return edge.Stacks[0];
				}
				assert.equal(p.WebAclArn, waf ? aclArn : "");
				assert.equal(p.WildcardCertificateArn, "");
				appStack = stack;
				return describeTenant(stack, p.WebAclArn);
			},
		});
		Object.assign(env, {
			ARTIFACT_BUCKET: "private-artifacts",
			EXPECTED_AWS_ACCOUNT_ID: account,
			...(waf ? { ALLOWED_UI_CIDRS: ranges } : {}),
		});
		await invoke("setup", "--domain-mode", "cloudfront");
		assert.match(printed.join("\n"), /--domain-mode cloudfront --apply/);
		assert.ok(!calls.some((c) => c.command === "create-stack"));
		await invoke("setup", "--apply", "--domain-mode", "cloudfront");
		assert.equal(
			calls.some((c) => c.target === "us-east-1"),
			waf,
		);
		assert.ok(
			!calls.some((c) => c.service === "route53" || c.command === "deploy"),
		);
		assert.equal(
			calls.filter((c) => c.command === "create-stack").length,
			initial === "create" ? 2 : 1,
		);
		assert.equal(probes[0].url, `${cfUrl}/api/health`);
		assert.ok(printed.some((line) => line.includes(`${cfUrl}/setup`)));
		assert.match(
			JSON.parse(calls.find((c) => c.command === "send-command").args.at(-1))
				.commands[0],
			/export EXPECTED_PUBLIC_BASE_URL=https:\/\/d123\.cloudfront\.net\n/,
		);
	}
});
test("public CloudFront checks cover up, non-executing change set, committed rotation and pinned resume", async () => {
	const { env, stack, calls, invoke, probes } = fixture({
		"get-caller-identity": () => ({ Account: account }),
	});
	describeTenant(stack, aclArn);
	env.ROTATE_SECRETS_VERSION = "2";
	await invoke("stack-deploy", "--no-execute-changeset");
	assert.ok(
		calls
			.find((c) => c.command === "deploy")
			.args.includes("--no-execute-changeset"),
	);
	assert.ok(!calls.some((c) => c.command === "send-command"));
	await invoke("stack-deploy");
	await invoke("up");
	Object.assign(env, {
		ARTIFACT_BUCKET: "private-artifacts",
		EXPECTED_AWS_ACCOUNT_ID: account,
	});
	delete env.ROTATE_SECRETS_VERSION;
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).stdout.trim();
	await invoke(
		"setup",
		"--domain-mode",
		"cloudfront",
		"--resume",
		stackId,
		app,
		revision,
	);
	assert.equal(
		calls.some((c) => c.target === "us-east-1" || c.service === "route53"),
		false,
	);
	assert.ok(
		calls
			.filter((c) => c.command === "deploy")
			.every((c) => c.args.includes(`WebAclArn=${aclArn}`)),
	);
	assert.deepEqual(
		probes.map((p) => p.url),
		Array(3).fill(`${cfUrl}/api/health`),
	);
});
test("incorrect endpoint or mode never starts an instance or delivers a setup command", async () => {
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).stdout.trim();
	for (const [key, value] of [
		["AppUrl", "https://d456.cloudfront.net"],
		["DistributionDomainName", "d456.cloudfront.net"],
		["DomainMode", "custom"],
		["HostBootstrapVersion", "ssm-only-v1"],
	]) {
		const { env, stack, invoke, states, calls } = fixture({
			"get-caller-identity": () => ({ Account: account }),
		});
		const s = describeTenant(stack);
		s.Outputs.find((o) => o.OutputKey === key).OutputValue = value;
		states[app] = states[nat] = "stopped";
		if (key !== "HostBootstrapVersion")
			await assert.rejects(invoke("up"), /URL|DomainMode/);
		states[app] = "running";
		Object.assign(env, {
			DOMAIN_MODE: "cloudfront",
			ARTIFACT_BUCKET: "private-artifacts",
			EXPECTED_AWS_ACCOUNT_ID: account,
		});
		await assert.rejects(
			invoke("setup", "--resume", stackId, app, revision),
			/URL|DomainMode|Deployment target/,
		);
		assert.ok(
			!calls.some((c) =>
				["start-instances", "put-object", "send-command"].includes(c.command),
			),
		);
	}
});
test("adding the shared WAF to an existing standard domain updates WebAclArn and verifies readback", async () => {
	for (const apply of [false, true]) {
		const { invoke, stack, env, calls } = fixture({
			"get-caller-identity": () => ({ Account: account }),
			"describe-stacks": ([, name]) =>
				name === sharedName ? sharedWaf("custom") : stack,
			deploy: (args) => {
				assert.ok(args.includes(`WebAclArn=${aclArn}`));
				if (apply) describeTenant(stack, aclArn);
				return {};
			},
		});
		describeTenant(stack);
		env.ALLOWED_UI_CIDRS = ranges;
		if (apply) await invoke("stack-deploy");
		else await assert.rejects(invoke("stack-deploy"), /WAF/);
		assert.equal(calls.filter((c) => c.command === "deploy").length, 1);
	}
});

test("resume binds explicit UI ranges and the selected WAF until the command is sent", async () => {
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).stdout.trim();
	for (const scenario of [
		"valid",
		"unprotected",
		"cleared",
		"invalid",
		"other",
		"changed",
		"midway",
	]) {
		const edge = sharedWaf("cloudfront");
		let reads = 0;
		const { env, stack, invoke, calls } = fixture({
			"get-caller-identity": () => ({ Account: account }),
			"describe-stacks": ([, name]) => {
				if (name !== sharedName) return stack;
				if (++reads === 2 && scenario === "midway")
					edge.Stacks[0].Parameters[1].ParameterValue = "192.0.2.1/32";
				return edge;
			},
		});
		describeTenant(
			stack,
			scenario === "unprotected"
				? ""
				: scenario === "other"
					? aclArn.replace("/shared/", "/another/")
					: aclArn,
		);
		Object.assign(env, {
			DOMAIN_MODE: "cloudfront",
			ARTIFACT_BUCKET: "private-artifacts",
			EXPECTED_AWS_ACCOUNT_ID: account,
			ALLOWED_UI_CIDRS:
				{ invalid: "oops", cleared: "", changed: "192.0.2.0/25" }[scenario] ??
				ranges,
		});
		const result = invoke("setup", "--resume", stackId, app, revision);
		if (scenario === "valid") await result;
		else await assert.rejects(result, /WAF|ALLOWED_UI_CIDRS/);
		const count = (command) =>
			calls.filter((c) => c.command === command).length;
		assert.equal(count("send-command"), scenario === "valid" ? 1 : 0, scenario);
		assert.equal(
			count("put-object"),
			["valid", "midway"].includes(scenario) ? 1 : 0,
			scenario,
		);
		assert.equal(count("delete-object"), count("put-object"));
		assert.equal(count("create-stack"), 0);
	}
});

test("the release command rejects pre-CloudFront archives before installation only on standard domains", (t) => {
	const root = mkdtempSync(join(tmpdir(), "bitovp-release-mode-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const scripts = join(root, "deploy/aws-cpu-demo/host-scripts");
	mkdirSync(scripts, { recursive: true });
	writeFileSync(
		join(scripts, "install.sh"),
		'#!/bin/bash\necho "install $EXPECTED_DOMAIN_MODE $EXPECTED_PUBLIC_BASE_URL"\n',
		{ mode: 0o755 },
	);
	const start = (origin) => {
		const script = releaseCommand("private-artifacts", payload, origin).replace(
			"/opt/bitovp/.env",
			"./host.env",
		);
		const body = script.replace(
			/export PATH=[\s\S]*?find \. -type f [^\n]*\n/,
			"",
		);
		assert.ok(!body.includes("aws s3api"));
		return spawnSync("bash", ["-c", body], {
			cwd: root,
			encoding: "utf8",
			env: { PATH: process.env.PATH },
		});
	};
	const legacy = start(undefined);
	assert.equal(legacy.status, 0, legacy.stderr);
	assert.match(legacy.stdout, /install/);
	const invalid = start(cfUrl);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /CloudFront/);
	assert.equal(invalid.stdout, "");
	writeFileSync(join(scripts, "sync-public-url.sh"), "#!/bin/bash\n", {
		mode: 0o755,
	});
	// Earlier executable helpers ignored the expected mode. The release wrapper
	// must enforce it even if the archived installer never checks the host.
	for (const mode of ["", "DOMAIN_MODE=custom\n"]) {
		writeFileSync(
			join(root, "host.env"),
			`${mode}PUBLIC_BASE_URL=${cfUrl}\nPUBLIC_HOST=${cfHost}\n`,
		);
		const drift = start(cfUrl);
		assert.equal(drift.status, 1);
		assert.match(drift.stderr, /domain mode/);
		assert.equal(drift.stdout, "");
	}
	writeFileSync(join(root, "host.env"), "DOMAIN_MODE=cloudfront\n");
	const current = start(cfUrl);
	assert.equal(current.status, 0, current.stderr);
	assert.equal(current.stdout.trim(), `install cloudfront ${cfUrl}`);
});
