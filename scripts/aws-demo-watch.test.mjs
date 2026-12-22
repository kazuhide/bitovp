import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createForwarder } from "../deploy/aws-cpu-demo/watch-forwarder/index.mjs";
import {
	configureBucket,
	discard,
	mergeNotifications,
	replay,
	routes,
} from "./aws-demo-watch.mjs";

const id = "00000000-0000-4000-a000-000000000001",
	arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:example";
const tenant = "dev01",
	bucket = "media-bucket";
const other = {
	QueueConfigurations: [
		{
			Id: "user",
			QueueArn: "q",
			Events: ["s3:ObjectCreated:Put"],
			Filter: { Key: { FilterRules: [{ Name: "prefix", Value: "archive/" }] } },
		},
	],
	EventBridgeConfiguration: {},
};
test("bucket operations preserve unrelated subscriptions and only revoke our own notification", () => {
	assert.throws(
		() => mergeNotifications(other, arn, tenant, "arc", false),
		/Overlapping/,
	);
	const one = mergeNotifications(other, arn, tenant, "in dir/", false);
	const both = mergeNotifications(one, arn, tenant, "new/", false);
	assert.deepEqual(mergeNotifications(both, arn, tenant, "new/", true), one);
	const detached = mergeNotifications(one, arn, tenant, undefined, true);
	assert.deepEqual(detached, { ...other, LambdaFunctionConfigurations: [] });
	assert.deepEqual(mergeNotifications(one, arn, tenant, "in dir/", false), one);
});
test("pre-write reread refuses concurrent edit and source ARN/account are always constrained", () => {
	const calls = [];
	let reads = 0;
	const call = (_, cmd, input) => {
		calls.push([cmd, input]);
		if (cmd === "get-caller-identity") return { Account: "000000000000" };
		if (cmd === "get-bucket-location")
			return { LocationConstraint: "ap-northeast-1" };
		if (cmd === "get-policy") return { Policy: '{"Statement":[]}' };
		if (cmd === "get-bucket-notification-configuration")
			return ++reads === 1 ? {} : other;
	};
	assert.throws(
		() => configureBucket(call, { arn, tenant, bucket }),
		/changed/,
	);
	const policy = calls.find(([op]) => op === "add-permission")[1];
	assert.equal(policy.SourceAccount, "000000000000");
	assert.equal(policy.SourceArn, `arn:aws:s3:::${bucket}`);
	assert(!calls.some(([op]) => op.startsWith("put-")));
	assert.equal(calls.at(-1)[0], "remove-permission");
});
test("routes never reads or decrypts the token subtree", () => {
	routes((service, cmd, input) => {
		assert.equal(service, "ssm");
		assert.equal(cmd, "get-parameters-by-path");
		assert.deepEqual(input, {
			Path: "/bitovp/dev01/watch-routes/meta",
			Recursive: false,
			WithDecryption: false,
		});
		return { Parameters: [] };
	}, tenant);
});
test("incomplete or foreign SSM results never constitute an empty or approved route set", () => {
	assert.throws(
		() => routes(() => ({ NextToken: "more", Parameters: [] }), tenant),
		/Incomplete/,
	);
	assert.throws(
		() =>
			routes(
				() => ({
					Parameters: [
						{ Name: "/bitovp/t22/watch-routes/meta/other", Value: "{}" },
					],
				}),
				tenant,
			),
		/Unexpected SSM/,
	);
});
const event = {
	requestPayload: {
		Records: [
			{
				eventSource: "aws:s3",
				eventVersion: "2.1",
				eventName: "ObjectCreated:Put",
				eventTime: new Date(100).toISOString(),
				s3: {
					bucket: { name: bucket },
					object: { key: "v.mp4", size: 2, eTag: "abc", sequencer: "2" },
				},
			},
		],
	},
};
const origin = "https://dev01.eval.example";
const route = {
	organizationId: id,
	bucket,
	prefix: "",
	extensions: ["mp4"],
	configRevision: 2,
	syncVersion: 3,
	enabled: true,
	windows: [[0, null, 2]],
	webhookUrl: `${origin}/api/webhooks/watch-folders/${id}/${id}`,
};
const destinations = [
	{
		key: "main",
		kind: "S3",
		credentialId: id,
		bucket: "delivered",
		prefixTemplate: "jobs/{uuid}",
	},
];
const diff = (from = 2) => ({
	destinations,
	enabled: true,
	syncVersion: 3,
	organizationId: id,
	from: { watchRuleId: id, revision: from, extensions: ["mp4"] },
	to: { watchRuleId: id, revision: 2, extensions: ["mp4"] },
});
const basic = {
	load: () => [{ id, route }],
	api: () => diff(),
	display: () => {},
	confirm: () => true,
	renew: () => {},
};
test("delete only after synchronous success including idempotent accepted:0", async () => {
	const success = {
		StatusCode: 200,
		payload: { forwarded: 1, accepted: 0, complete: true },
	};
	let deleted = 0;
	const deps = { ...basic, retire: () => deleted++ };
	for (const invalid of [
		{ StatusCode: 202 },
		{ FunctionError: "Unhandled" },
		{ payload: {} },
		{ payload: { forwarded: 1, accepted: 0, complete: false } },
		{ payload: { forwarded: 0, accepted: 1, complete: true } },
		{ payload: { forwarded: 0, accepted: 0, complete: true } },
	])
		await assert.rejects(
			replay({ ...deps, invoke: () => ({ ...success, ...invalid }) }, event),
		);
	assert.equal(deleted, 0);
	await replay({ ...deps, invoke: () => success }, event);
	assert.equal(deleted, 1);
});
test("mixed revisions need approval for every target before even one delivery, then exact receipts", async () => {
	const records = structuredClone(event.requestPayload.Records);
	records.push({ ...records[0], eventTime: new Date(200).toISOString() });
	const mixed = { requestPayload: { Records: records } };
	const calls = [];
	const load = () => [
		{
			id,
			route: {
				...route,
				windows: [
					[0, 150, 1],
					[150, null, 2],
				],
			},
		},
	];
	const forward = createForwarder({
		origin,
		load,
		token: () => ({ current: "T".repeat(43) }),
		fetch: async (_url, req) => {
			calls.push(JSON.parse(req.body).Records[0].eventTime);
			return Response.json({ accepted: 1 }, { status: 202 });
		},
	});
	const deps = {
		load,
		invoke: async (payload) => {
			calls.push("invoked");
			return { StatusCode: 200, payload: await forward(payload) };
		},
		renew: () => {},
		api: async (path, body) => {
			if (!body) return diff(path.includes("100Z") ? 1 : 2);
			calls.push(body);
			return { accepted: 1 };
		},
		display: ({ destinations }) =>
			assert.deepEqual(
				destinations.map((x) => x.target.index),
				[0, 1],
			),
		retire: () => calls.push("deleted"),
	};
	await assert.rejects(replay(deps, mixed), /allow-current/);
	await assert.rejects(replay(deps, mixed, true), /approval/i);
	await assert.rejects(
		replay({ ...deps, confirm: () => false }, mixed, true),
		/approval/i,
	);
	assert.deepEqual(calls, []);
	await replay(
		{
			...deps,
			confirm: (plan) => {
				assert.equal(plan[0].to.revision, 2);
				calls.push("approved");
				return true;
			},
		},
		mixed,
		true,
	);
	assert.deepEqual(calls, [
		"approved",
		"invoked",
		records[1].eventTime,
		{
			record: records[0],
			expectedAcceptedRevision: 1,
			approvedConfigRevision: 2,
		},
		"deleted",
	]);
	calls.length = 0;
	await assert.rejects(
		replay(
			{
				...deps,
				confirm: () => true,
				api: (path, body) => (body ? {} : deps.api(path)),
			},
			mixed,
			true,
		),
		/receipt/,
	);
	assert.ok(!calls.includes("deleted"));
});
test("retry after a failed queue delete still requires approval and honors accepted:0", async () => {
	let attempts = 0;
	const deps = {
		...basic,
		invoke: () => ({
			StatusCode: 200,
			payload: {
				complete: true,
				forwarded: 1,
				accepted: attempts++ === 0 ? 1 : 0,
			},
		}),
		retire: () => {
			if (attempts === 1) throw new Error("SQS unavailable");
		},
	};
	await assert.rejects(replay(deps, event), /SQS unavailable/);
	await assert.rejects(
		replay({ ...deps, confirm: () => false }, event),
		/approval/i,
	);
	assert.equal(attempts, 1);
	await replay(deps, event);
	assert.equal(attempts, 2);
});
test("absent, paused, stale, cross-organization and ineligible routes or an expired lease retain the message", async () => {
	const calls = [];
	const deps = {
		...basic,
		invoke: () => calls.push("invoke"),
		retire: () => calls.push("delete"),
	};
	let reads = 0;
	for (const patch of [
		{ load: () => [] },
		{ load: () => [{ id, route: { ...route, pendingTransition: {} } }] },
		{
			load: () => [
				{ id, route },
				{ id, route: { ...route, organizationId: id.replace(/1$/, "2") } },
			],
		},
		{
			load: () => {
				throw new Error("SSM unavailable");
			},
		},
		{ api: () => ({ ...diff(), enabled: false }) },
		{ api: () => ({ ...diff(), organizationId: "other" }) },
		{ api: () => ({ ...diff(), syncVersion: 9 }) },
		{
			api: () => ({ ...diff(), from: { ...diff().from, extensions: ["mov"] } }),
		},
		{
			api: () => ({
				...diff(),
				to: { ...diff().to, presetName: `name${reads++}` },
			}),
		},
		{
			renew: () => {
				throw new Error("expired");
			},
		},
	])
		await assert.rejects(replay({ ...deps, ...patch }, event, true));
	assert.deepEqual(calls, []);
});
test("S3 title-cases Prefix on readback, including a repeated attach and partial detach", () => {
	let config = structuredClone(other);
	let writes = 0;
	let policy = [];
	const call = (_, cmd, input) => {
		if (cmd === "get-caller-identity") return { Account: "000000000000" };
		if (cmd === "get-bucket-location")
			return { LocationConstraint: "ap-northeast-1" };
		if (cmd === "get-policy")
			return { Policy: JSON.stringify({ Statement: policy }) };
		if (cmd === "add-permission") {
			assert.equal(policy.length, 0);
			policy.push({
				Sid: input.StatementId,
				Effect: "Allow",
				Principal: { Service: input.Principal },
				Action: input.Action,
				Condition: {
					StringEquals: { "AWS:SourceAccount": input.SourceAccount },
					ArnLike: { "AWS:SourceArn": input.SourceArn },
				},
			});
			return;
		}
		if (cmd === "remove-permission") {
			assert.equal(config.LambdaFunctionConfigurations?.length ?? 0, 0);
			policy = [];
			return;
		}
		if (cmd === "get-bucket-notification-configuration")
			return structuredClone(config);
		assert.equal(cmd, "put-bucket-notification-configuration");
		writes++;
		config = structuredClone(input.NotificationConfiguration);
		for (const item of config.LambdaFunctionConfigurations) {
			item.Filter.Key.FilterRules[0].Name = "Prefix";
		}
		if (!config.LambdaFunctionConfigurations.length)
			delete config.LambdaFunctionConfigurations;
	};
	const edit = (prefix, detach = false) =>
		configureBucket(call, { arn, tenant, bucket, prefix, detach });
	edit("incoming/");
	edit("incoming/");
	assert.equal(writes, 1);
	const copy = structuredClone(config);
	copy.LambdaFunctionConfigurations[0].Filter.Key.FilterRules[0].Value =
		"Incoming/";
	assert.throws(
		() => mergeNotifications(copy, arn, tenant, "incoming/", false),
		/identifier in use/,
	);
	edit("second/");
	edit("second/", true);
	assert.equal(policy.length, 1);
	edit(undefined, true);
	assert.deepEqual(config, other);
	assert.equal(policy.length, 0);
	assert.equal(writes, 4);
});

const custom = {
	params: { EvalBaseDomain: "eval.example.org" },
	output: { AppUrl: "https://dev01.eval.example.org" },
};
const cloudfront = {
	params: {
		DomainMode: "cloudfront",
		HostedZoneId: "",
		EvalBaseDomain: "",
		WildcardCertificateArn: "",
	},
	output: {
		DomainMode: "cloudfront",
		DistributionDomainName: "d123abc.cloudfront.net",
		AppUrl: "https://d123abc.cloudfront.net",
	},
};

function runReplay(
	t,
	{ params, output },
	flags = [],
	conflict = false,
	expectedAccount,
	mode = "",
) {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-replay-cli-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	writeFileSync(
		join(dir, "aws"),
		`#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args=process.argv.slice(2);
const arg=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
const arn=${JSON.stringify(arn)};
function emit(value){console.log(JSON.stringify(value))}
const command=args.slice(0,2).join(" ");
fs.appendFileSync(process.env.CALLS,command+"\\n");
switch(command){
 case "sts get-caller-identity": emit({ Account: "000000000000", Arn: "arn:aws:iam::000000000000:user/test" }); break;
 case "ssm get-parameters-by-path": {
  const id=${JSON.stringify(id)};
  const meta={...${JSON.stringify(route)},windows:[[0,null, process.env.CONFLICT?1:2]],webhookUrl:${JSON.stringify(output.AppUrl)}+"/api/webhooks/watch-folders/"+id+"/"+id};
  emit({Parameters:[{Name:"/bitovp/dev01/watch-routes/meta/"+id, Value:JSON.stringify(meta)}]});break;
 }
 case "cloudformation describe-stacks":
  emit({Stacks:[JSON.parse(process.env.STACK)]});break;
 case "sqs receive-message": {
  const input=JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json"))));
  const item={MessageId:"one",ReceiptHandle:"r", Body: JSON.stringify({requestContext:{functionArn:arn},requestPayload:{ Records:[{...${JSON.stringify(event.requestPayload.Records[0])},eventTime:"2026-01-01T00:00:00.000Z"}] }})};
  if (input.VisibilityTimeout===0) {
    assert.equal(input.MaxNumberOfMessages,10);
    emit({Messages:[item,{...item, ReceiptHandle:"r2"},{...item, MessageId:"two", ReceiptHandle:"r3"}]});
  } else if(process.env.MODE==="replace") emit({Messages:[{...item,MessageId:"other"}]});
  else if(process.env.MODE==="duplicate") emit({Messages:[item,item]});
  else if(process.env.MODE==="multiple") emit({Messages:[{MessageId:"two",ReceiptHandle:"r2",Body:"unrelated"},item]});
  else emit({Messages:[item]});
  break;
 }
 case "lambda invoke":
  assert.equal(arg("--function-name"),arn);
  assert.equal(arg("--invocation-type"),"RequestResponse");
  assert.match(arg("--payload"),/^fileb:/);
  const payload=JSON.parse(fs.readFileSync(arg("--payload").slice(8)));
  assert.equal(payload.replay,"bitovp-cli-v2");
  assert.equal(payload.Records,undefined);
  assert.equal(payload.approvedRecords[0].s3.object.key,"v.mp4");
  fs.writeFileSync(args.at(-1),JSON.stringify(process.env.CONFLICT ? {accepted:0,forwarded:0,complete:false,conflicts:[{index:0,id:${JSON.stringify(id)}}]} : {accepted:1,forwarded:1,complete:true}));
  emit({StatusCode:200});break;
 case "sqs delete-message":
  assert.deepEqual(JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json")))),{QueueUrl:"q",ReceiptHandle:"r"});
  emit({});break;
 case "sqs change-message-visibility":
  const change=JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json"))));
  assert.ok([0,960].includes(change.VisibilityTimeout));
  const expected=process.env.MODE==="multiple" && !change.VisibilityTimeout?"r2":"r";
  assert.deepEqual(change,{QueueUrl:"q",ReceiptHandle:expected,VisibilityTimeout:change.VisibilityTimeout});
  emit({});break;
 default: process.exit(2);
}
`,
		{ mode: 0o700 },
	);
	const calls = join(dir, "calls");
	const mockApi = join(dir, "api.cjs");
	writeFileSync(
		mockApi,
		`
if(["approve","multiple"].includes(process.env.MODE)) {
 for(const stream of [process.stdin,process.stdout])Object.defineProperty(stream,"isTTY",{value:true});
 require("node:readline/promises").createInterface=()=>({question:async text=>text.match(/Type ([a-f0-9]+) to approve/)[1],close(){}});
 require("node:module").syncBuiltinESMExports();
}
globalThis.fetch = async (url, options) => {
	require("node:fs").appendFileSync(process.env.CALLS, options.method+" "+url+"\\n");
	require("node:assert/strict").equal(options.headers.Authorization, "Bearer mock");
	if(url.endsWith("discard-access"))return Response.json({organizationId:${JSON.stringify(id)}, actor:"token:mock-admin",arn:${JSON.stringify(arn)}});
	return Response.json(process.env.CONFLICT?${JSON.stringify(diff(1))}:${JSON.stringify(diff())});
};
`,
	);
	const result = spawnSync(
		process.execPath,
		[
			"--require",
			mockApi,
			"scripts/aws-demo-watch.mjs",
			"watch-replay",
			tenant,
			...flags,
		],
		{
			encoding: "utf8",
			env: {
				PATH: [
					dir,
					process.execPath.slice(0, process.execPath.lastIndexOf("/")),
				].join(":"),
				BITOVP_STACK_NAME: "bitovp-dev01",
				BITOVP_API_TOKEN: "mock",
				EXPECTED_AWS_ACCOUNT_ID: expectedAccount,
				CALLS: calls,
				MODE: mode,
				CONFLICT: conflict ? "yes" : "",
				STACK: JSON.stringify({
					StackId:
						"arn:aws:cloudformation:ap-northeast-1:000000000000:stack/bitovp-dev01/id",
					Parameters: Object.entries(params).map(
						([ParameterKey, ParameterValue]) => ({
							ParameterKey,
							ParameterValue,
						}),
					),
					Outputs: Object.entries({
						TenantCode: tenant,
						WatchForwarderLambdaArn: arn,
						WatchFailureQueueUrl: "q",
						...output,
					}).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
				}),
			},
		},
	);
	return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n") };
}
test("watch-replay supplies the required Lambda CLI arguments and deletes only after a valid synchronous receipt", (t) => {
	for (const stack of [custom, cloudfront]) {
		const result = runReplay(
			t,
			stack,
			["--message-id", "one"],
			false,
			undefined,
			"approve",
		);
		assert.equal(result.status, 0, result.stderr);
		const read = `GET ${stack.output.AppUrl}/api/watch-rules/${id}/revisions?eventTime=2026-01-01T00%3A00%3A00.000Z`;
		assert.deepEqual(result.calls, [
			"cloudformation describe-stacks",
			"sqs receive-message",
			"ssm get-parameters-by-path",
			read,
			"ssm get-parameters-by-path",
			read,
			"sqs change-message-visibility",
			"lambda invoke",
			"sqs delete-message",
		]);
	}
});
test("selected message may arrive after another item, which is returned without processing", (t) => {
	const result = runReplay(
		t,
		custom,
		["--message-id", "one"],
		false,
		undefined,
		"multiple",
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.calls[2], "sqs change-message-visibility");
	assert.equal(result.calls.filter((c) => c === "lambda invoke").length, 1);
	assert.equal(result.calls.at(-1), "sqs delete-message");
	assert.doesNotMatch(result.stdout, /unrelated/);
});
test("dry run shows each SQS message once even with zero visibility, while preserving distinct messages for the same key", (t) => {
	for (const stack of [custom, cloudfront]) {
		const result = runReplay(t, stack, ["--dry-run"]);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.calls, [
			"cloudformation describe-stacks",
			"sqs receive-message",
		]);
		assert.deepEqual(
			Array.from(
				result.stdout.matchAll(/"message": "(one|two)"/g),
				([, id]) => id,
			),
			["one", "two"],
		);
	}
});
test("CloudFront conflict review uses the matched origin even without approval and retains the message", (t) => {
	const result = runReplay(t, cloudfront, ["--message-id", "one"], true);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /--allow-current-config/);
	assert.deepEqual(result.calls, [
		"cloudformation describe-stacks",
		"sqs receive-message",
		"ssm get-parameters-by-path",
		`GET ${cloudfront.output.AppUrl}/api/watch-rules/${id}/revisions?eventTime=2026-01-01T00%3A00%3A00.000Z`,
		"sqs change-message-visibility",
	]);
});
test("replay rejects mismatched stack URLs before receipt, invocation, or API access, with or without approval", (t) => {
	for (const stack of [
		{ ...custom, output: { AppUrl: "https://dev02.eval.example.org" } },
		{
			...cloudfront,
			output: { ...cloudfront.output, AppUrl: "https://other.cloudfront.net" },
		},
		{ ...cloudfront, output: { ...cloudfront.output, DomainMode: "custom" } },
		{
			...cloudfront,
			output: { ...cloudfront.output, DistributionDomainName: "" },
		},
	]) {
		for (const flags of [[], ["--allow-current-config"]]) {
			const result = runReplay(t, stack, flags, true);
			assert.equal(result.status, 1);
			assert.deepEqual(result.calls, ["cloudformation describe-stacks"]);
		}
	}
});

test("Watch checks the pinned AWS account before receiving events for a same-name tenant", (t) => {
	const mismatch = runReplay(
		t,
		cloudfront,
		["--allow-current-config"],
		true,
		"111111111111",
	);
	assert.equal(mismatch.status, 1);
	assert.match(mismatch.stderr, /Unexpected AWS account/);
	assert.deepEqual(mismatch.calls, ["sts get-caller-identity"]);
	const pinned = runReplay(
		t,
		cloudfront,
		["--message-id", "one"],
		false,
		"000000000000",
		"approve",
	);
	assert.equal(pinned.status, 0, pinned.stderr);
	assert.equal(pinned.calls.at(-1), "sqs delete-message");
});

test("an unpinned noninteractive replay may not invoke or delete even without a conflict", (t) => {
	const result = runReplay(t, custom);
	assert.equal(result.status, 1);
	assert.ok(!result.calls.some((cmd) => /invoke|delete-message/.test(cmd)));
});

test("message pin, uniqueness and interactive review apply to every paid delivery", (t) => {
	for (const mode of ["replace", "duplicate", ""]) {
		const result = runReplay(
			t,
			cloudfront,
			["--message-id", "one", "--allow-current-config"],
			false,
			undefined,
			mode,
		);
		assert.equal(result.status, 1);
		assert.ok(
			!result.calls.some((command) =>
				/invoke|delete-message|^POST/.test(command),
			),
		);
		assert.equal(result.calls.at(-1), "sqs change-message-visibility");
		if (mode) assert.match(result.stderr, /not received exactly once/);
		else assert.match(result.stderr, /declined/);
	}
});
test("dry-run and discard cannot be combined with other operations or repeated message selectors", (t) => {
	for (const flags of [
		["--dry-run", "--allow-current-config"],
		["--message-id", "one", "--message-id", "two"],
		["--message-id", "one", "--discard"],
		[
			"--message-id",
			"one",
			"--discard",
			"--reason",
			"test",
			"--audit-file",
			"/example",
			"--allow-current-config",
		],
	]) {
		const result = runReplay(t, custom, flags);
		assert.equal(result.status, 1);
		assert.deepEqual(result.calls, ["cloudformation describe-stacks"]);
	}
});
test("explicit discard requires a durable audit of the exact receipt before individual removal", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-discard-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "audit.jsonl");
	const flags = [
		"--message-id",
		"one",
		"--discard",
		"--reason",
		"demo retired",
		"--audit-file",
		path,
	];
	const result = runReplay(t, custom, flags, false, undefined, "approve");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.calls.at(-1), "sqs delete-message");
	assert.equal(
		result.calls.filter((cmd) => cmd.endsWith("/discard-access")).length,
		2,
	);
	assert.ok(!result.calls.some((cmd) => /invoke|^POST/.test(cmd)));
	const raw = readFileSync(path, "utf8");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	const [entry, receipt] = raw
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(entry.action, "discard-approved");
	assert.equal(entry.reason, "demo retired");
	assert.equal(entry.message, "one");
	assert.equal(entry.records[0].key, "v.mp4");
	assert.equal(entry.organizationId, id);
	assert.equal(entry.awsActor, "arn:aws:iam::000000000000:user/test");
	assert.equal(receipt.action, "delete-acknowledged");
	assert.doesNotMatch(raw, /ReceiptHandle|Authorization|Bearer/);
	const conflict = runReplay(t, custom, flags, false, undefined, "approve");
	assert.equal(conflict.status, 1);
	assert.equal(conflict.calls.at(-1), "sqs change-message-visibility");
	assert.ok(!conflict.calls.includes("sqs delete-message"));
	assert.equal(readFileSync(path, "utf8"), raw);
});
test("discard refuses wrong roles, unknown or mixed routes, changed access, SSM errors and denied approvals", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-discard-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const opts = {
		arn,
		receiptInfo: {
			message: "one",
			records: [
				{ bucket, key: "v.mp4", eventTime: new Date(100).toISOString() },
			],
		},
		reason: "demo retired",
		auditFile: join(dir, "audit.jsonl"),
	};
	const admin = { organizationId: id, arn, actor: "token:demo" };
	const awsIdentity = { Account: "000000000000", Arn: "aws-actor" };
	const calls = [];
	const deps = {
		...basic,
		api: (path) => (path.endsWith("discard-access") ? admin : diff()),
		identity: () => awsIdentity,
		retire: () => calls.push("deleted"),
	};
	let reads = 0;
	for (const patch of [
		{
			api: () => {
				throw new Error("403");
			},
		},
		{ api: () => ({ ...admin, arn: "foreign" }) },
		{ identity: () => ({ ...awsIdentity, Account: "111111111111" }) },
		{ api: () => ({ ...admin, actor: `token:changed${reads++}` }) },
		{
			load: () => {
				throw new Error("SSM failed");
			},
		},
		{ load: () => [] },
		{ load: () => [{ id, route: { ...route, windows: [[200, null, 2]] } }] },
		{
			api: (path) =>
				path.endsWith("discard-access")
					? admin
					: { ...diff(), from: { ...diff().from, extensions: ["mov"] } },
		},
		{
			load: () => [
				{ id, route },
				{ id, route: { ...route, organizationId: "other" } },
			],
		},
		{ confirm: () => false },
	])
		await assert.rejects(discard({ ...deps, ...patch }, opts));
	assert.deepEqual(calls, []);
	await assert.rejects(
		discard(
			{
				...deps,
				load: () => [],
				api: () => ({ ...admin, platformOwner: true }),
				retire: () => {
					throw new Error("delete failed");
				},
			},
			opts,
		),
		/delete failed/,
	);
	assert.equal(
		JSON.parse(readFileSync(opts.auditFile, "utf8")).action,
		"discard-approved",
	);
});
test("historical extension exclusions cannot block or inherit a sibling route's approval", async () => {
	const second = id.replace(/1$/, "2");
	for (const [overflow, enabled, noWindow] of [
		[false, true, false],
		[false, false, false],
		[true, false, false],
		[true, true, true],
	]) {
		const otherRoute = {
			...route,
			enabled,
			windows: [[0, enabled ? null : 110, 1]],
			extensions: ["mov"],
			...(overflow ? { windowOverflowBeforeMs: 150 } : {}),
			webhookUrl: route.webhookUrl.replace(/1$/, "2"),
		};
		const load = () => [
			{ id, route },
			{ id: second, route: otherRoute },
		];
		const calls = [];
		const send = createForwarder({
			origin,
			load,
			token: () => ({ current: "T".repeat(43) }),
			fetch: async (url) => {
				calls.push(String(url));
				return Response.json({ accepted: 1 }, { status: 202 });
			},
		});
		const deps = {
			...basic,
			load,
			api: (path, body) => {
				assert.equal(body, undefined);
				if (!path.includes(second)) return diff();
				if (noWindow) {
					assert.ok(path.endsWith("&checkWindow=1"));
					return {
						watchRuleId: second,
						configRevision: 2,
						enabled,
						syncVersion: 3,
						organizationId: id,
						outsideWindow: true,
					};
				}
				const previous = {
					watchRuleId: second,
					revision: overflow ? 2 : 1,
					extensions: ["mov"],
				};
				return {
					...diff(),
					enabled,
					destinations: null,
					from: previous,
					to: { ...previous, revision: 2 },
				};
			},
			confirm: (plan) => {
				assert.equal(
					plan[1].skip,
					noWindow ? "OUTSIDE_WINDOW" : "EXTENSION_NOT_SELECTED",
				);
				return true;
			},
			invoke: async (payload) => ({
				StatusCode: 200,
				payload: await send(payload),
			}),
			retire: () => calls.push("deleted"),
		};
		await replay(deps, event);
		assert.deepEqual(calls, [route.webhookUrl, "deleted"]);
		await assert.rejects(
			replay({ ...deps, load: () => load().slice(1) }, event),
			/eligible/i,
		);
		assert.deepEqual(calls, [route.webhookUrl, "deleted"]);
	}
});

test("a preset destination must be visible before approval and unchanged after it", async () => {
	const calls = [];
	let reviewed = false;
	const deps = {
		...basic,
		confirm: (plan) => {
			assert.deepEqual(plan[0].destinations, destinations);
			reviewed = true;
			return true;
		},
		api: () =>
			reviewed
				? {
						...diff(),
						destinations: [{ ...destinations[0], bucket: "elsewhere" }],
					}
				: diff(),
		invoke: () => calls.push("invoked"),
		retire: () => calls.push("retired"),
	};
	await assert.rejects(
		replay(
			{ ...deps, api: () => ({ ...diff(), destinations: undefined }) },
			event,
		),
		/destination/i,
	);
	await assert.rejects(replay(deps, event), /changed after approval/);
	assert.deepEqual(calls, []);
});
test("a receiver-excluded record cannot be discarded as an accepted:0 duplicate", async () => {
	for (const key of [
		`incoming/${"bitovp-editing".toUpperCase()}/clip.mp4`,
		"bitovp-editing%2Fclip.mp4",
		"/v.mp4",
		"v.mp4/",
		"./v.mp4",
		"a/../v.mp4",
		"v%5Cx.mp4",
		"v%00.mp4",
		`${"x".repeat(1025)}.mp4`,
	]) {
		const copy = structuredClone(event);
		copy.requestPayload.Records[0].s3.object.key = key;
		let invoked = false;
		await assert.rejects(
			replay(
				{
					...basic,
					invoke: () => {
						invoked = true;
					},
				},
				copy,
			),
			/Invalid S3/,
		);
		assert.equal(invoked, false);
	}
});

test("replay retains the message when even one mirror lacks its own stable namespace", async () => {
	let prompted = false;
	for (const mirror of [
		{ kind: "AZURE", container: "media" },
		{ kind: "GENERIC_S3", bucket: "media" },
		{ kind: "S3", bucket: null },
		{ kind: "AKAMAI_NETSTORAGE" },
	]) {
		await assert.rejects(
			replay(
				{
					...basic,
					api: () => ({
						...diff(),
						destinations: [
							...destinations,
							{ ...destinations[0], key: "mirror", ...mirror },
						],
					}),
					confirm: () => {
						prompted = true;
						return true;
					},
				},
				event,
			),
			/destination/i,
		);
	}
	assert.equal(prompted, false);
});

test("a genuinely eligible paused upload must still block the entire receipt", async () => {
	const calls = [];
	for (const window of [1, 2]) {
		const load = () => [
			{ id, route: { ...route, enabled: false, windows: [[0, 150, window]] } },
		];
		await assert.rejects(
			replay(
				{
					...basic,
					load,
					api: () => ({ ...diff(window), enabled: false }),
					confirm: () => {
						calls.push("prompted");
						return true;
					},
					invoke: () => calls.push("sent"),
				},
				event,
				true,
			),
			/paused/i,
		);
	}
	assert.deepEqual(calls, []);
});

test("discard resolves an upload older than SSM history through the database twice", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "review-discard-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const record = {
		bucket,
		key: "v.mp4",
		eventTime: new Date(100).toISOString(),
	};
	const input = {
		arn,
		receiptInfo: { message: "m", records: [record] },
		reason: "fixture",
		auditFile: join(dir, "one.jsonl"),
	};
	const calls = [];
	let missing = true;
	const deps = {
		...basic,
		load: () => [
			{
				id,
				route: {
					...route,
					windowOverflowBeforeMs: 200,
					windows: [[200, null, 2]],
				},
			},
		],
		identity: () => ({ Account: "000000000000", Arn: "aws-actor" }),
		api: (path) => {
			if (path.endsWith("discard-access"))
				return { arn, actor: "token:test", organizationId: id };
			assert.ok(path.endsWith("&checkWindow=1"));
			calls.push("db");
			return missing
				? {
						outsideWindow: true,
						watchRuleId: id,
						organizationId: id,
						configRevision: 2,
						syncVersion: 3,
					}
				: diff(1);
		},
		retire: () => calls.push("deleted"),
	};
	await assert.rejects(discard(deps, input), /owner/i);
	missing = false;
	await discard(deps, input);
	assert.deepEqual(calls, ["db", "db", "db", "deleted"]);
});
