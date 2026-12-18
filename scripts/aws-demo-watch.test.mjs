import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createForwarder } from "../deploy/aws-cpu-demo/watch-forwarder/index.mjs";
import {
	configureBucket,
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
const event = {
	requestPayload: {
		Records: [
			{
				eventSource: "aws:s3",
				eventName: "ObjectCreated:Put",
				eventTime: new Date(100).toISOString(),
				s3: { bucket: { name: bucket }, object: { key: "v.mp4", size: 2 } },
			},
		],
	},
};
test("delete only after synchronous success including idempotent accepted:0", async () => {
	const success = {
		StatusCode: 200,
		payload: { forwarded: 1, accepted: 0, complete: true },
	};
	let deleted = 0;
	const deps = { retire: () => deleted++ };
	for (const invalid of [
		{ StatusCode: 202 },
		{ FunctionError: "Unhandled" },
		{ payload: {} },
		{ payload: { forwarded: 1, accepted: 0, complete: false } },
		{ payload: { forwarded: 0, accepted: 1, complete: true } },
	])
		await assert.rejects(
			replay({ ...deps, invoke: () => ({ ...success, ...invalid }) }, event),
		);
	assert.equal(deleted, 0);
	await replay({ ...deps, invoke: () => success }, event);
	assert.equal(deleted, 1);
});
test("Lambda conflict receipt requires explicit approval, exact revision pair and a receipt for every record", async () => {
	const origin = "https://dev01.eval.example";
	const forward = createForwarder({
		origin,
		load: async () => [
			{
				id,
				route: {
					bucket,
					prefix: "",
					organizationId: id,
					webhookUrl: `${origin}/api/webhooks/watch-folders/${id}/${id}`,
					windows: [[0, null, 1]],
					configRevision: 2,
					extensions: ["mov"],
				},
			},
		],
		token: () => ({ current: "b".repeat(43) }),
		fetch: async () => new Response(null, { status: 409 }),
	});
	const calls = [];
	const deps = {
		invoke: async (e) => ({ StatusCode: 200, payload: await forward(e) }),
		api: async (_path, body) => {
			if (!body)
				return { enabled: true, from: { revision: 1 }, to: { revision: 2 } };
			calls.push(body);
			return { accepted: 1 };
		},
		display: () => calls.push("diff"),
		retire: () => calls.push("deleted"),
	};
	await assert.rejects(forward(event.requestPayload));
	await assert.rejects(replay(deps, event), /allow-current/);
	assert.deepEqual(calls, ["diff"]);
	await assert.rejects(
		replay({ ...deps, confirm: async () => false }, event, true),
		/approval/i,
	);
	assert.deepEqual(calls, ["diff", "diff"]);
	await replay(
		{
			...deps,
			confirm: async (approval) => {
				assert.equal(approval[0].body.record.s3.object.key, "v.mp4");
				assert.equal(approval[0].body.approvedConfigRevision, 2);
				calls.push("confirmed");
				return true;
			},
		},
		event,
		true,
	);
	assert.deepEqual(calls.slice(2), [
		"diff",
		"confirmed",
		{
			record: event.requestPayload.Records[0],
			expectedAcceptedRevision: 1,
			approvedConfigRevision: 2,
		},
		"deleted",
	]);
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
 case "sts get-caller-identity": emit({ Account: "000000000000" }); break;
 case "cloudformation describe-stacks":
  emit({Stacks:[JSON.parse(process.env.STACK)]});break;
 case "sqs receive-message": {
  const input=JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json"))));
  const item={MessageId:"one",ReceiptHandle:"r", Body: JSON.stringify({requestContext:{functionArn:arn},requestPayload:{ Records:[{eventTime:"2026-01-01T00:00:00.000Z",s3:{bucket:{name:"src"},object:{key:"file"}}}] }})};
  if (input.VisibilityTimeout===0) {
    assert.equal(input.MaxNumberOfMessages,10);
    emit({Messages:[item,{...item, ReceiptHandle:"r2"},{...item, MessageId:"two", ReceiptHandle:"r3"}]});
  } else emit({Messages:[item]});
  break;
 }
 case "lambda invoke":
  assert.equal(arg("--function-name"),arn);
  assert.equal(arg("--invocation-type"),"RequestResponse");
  assert.match(arg("--payload"),/^fileb:/);
  assert.equal(JSON.parse(fs.readFileSync(arg("--payload").slice(8))).replay,"bitovp-cli-v1");
  fs.writeFileSync(args.at(-1),JSON.stringify(process.env.CONFLICT ? {accepted:0,forwarded:0,complete:false,conflicts:[{index:0,id:${JSON.stringify(id)}}]} : {accepted:1,forwarded:1,complete:true}));
  emit({StatusCode:200});break;
 case "sqs delete-message":
  assert.deepEqual(JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json")))),{QueueUrl:"q",ReceiptHandle:"r"});
  emit({});break;
 case "sqs change-message-visibility":
  assert.deepEqual(JSON.parse(fs.readFileSync(new URL(arg("--cli-input-json")))),{QueueUrl:"q",ReceiptHandle:"r",VisibilityTimeout:0});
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
globalThis.fetch = async (url, options) => {
	require("node:fs").appendFileSync(process.env.CALLS, options.method+" "+url+"\\n");
	require("node:assert/strict").equal(options.headers.Authorization, "Bearer mock");
	return Response.json({enabled:true,from:{revision:1},to:{revision:2}});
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
		const result = runReplay(t, stack);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.calls, [
			"cloudformation describe-stacks",
			"sqs receive-message",
			"lambda invoke",
			"sqs delete-message",
		]);
	}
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
	const result = runReplay(t, cloudfront, [], true);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /--allow-current-config/);
	assert.deepEqual(result.calls, [
		"cloudformation describe-stacks",
		"sqs receive-message",
		"lambda invoke",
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
	const pinned = runReplay(t, cloudfront, [], false, "000000000000");
	assert.equal(pinned.status, 0, pinned.stderr);
	assert.equal(pinned.calls.at(-1), "sqs delete-message");
});
