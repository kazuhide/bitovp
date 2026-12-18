import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expectedAppUrl } from "../deploy/aws-cpu-demo/cli/domain.mjs";
import { watchRetirement } from "../deploy/aws-cpu-demo/cli/watch-retirement.mjs";
import { cliAws } from "../deploy/aws-cpu-demo/cli.mjs";

const region = "ap-northeast-1";
const sha = (value) =>
	createHash("sha256").update(value).digest("hex").slice(0, 32);
const demand = (ok, message) => {
	if (!ok) throw new Error(message);
};
function aws(service, command, input, invoke) {
	const dir = mkdtempSync(`${tmpdir()}/bitovp-watch-`);
	try {
		const put = (name, value) => {
			const path = `${dir}/${name}`;
			writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
			return path;
		};
		const args = [
			service,
			command,
			"--region",
			region,
			"--output",
			"json",
			"--no-cli-pager",
		];
		// AWS CLI v2 validates the required function name before it reads
		// --cli-input-json for the streaming Lambda invoke command.
		if (invoke)
			args.push(
				"--function-name",
				input.FunctionName,
				"--invocation-type",
				input.InvocationType,
				"--payload",
				`fileb://${put("event", invoke)}`,
				"--cli-read-timeout",
				"910",
				`${dir}/receipt`,
			);
		else args.push("--cli-input-json", `file://${put("input", input)}`);
		const result = spawnSync("aws", args, {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.status !== 0) {
			const code =
				result.stderr?.match(/\(([A-Za-z0-9]+)\) when calling/)?.[1] ??
				"AWS_CLI_FAILED";
			throw Object.assign(new Error(`${service} ${command} ${code}`), {
				code,
			});
		}
		const data = JSON.parse(result.stdout || "{}");
		if (invoke)
			data.payload = JSON.parse(readFileSync(`${dir}/receipt`, "utf8"));
		return data;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function prefixOf(config) {
	const rule = config.Filter?.Key?.FilterRules?.find(
		(r) => r.Name.toLowerCase() === "prefix",
	);
	return decodeURIComponent((rule?.Value ?? "").replace(/\+/g, " "));
}
const encodePrefix = (value) =>
	value.split("/").map(encodeURIComponent).join("/").replaceAll("%20", "+");
const types = [
	"LambdaFunctionConfigurations",
	"QueueConfigurations",
	"TopicConfigurations",
];
// S3 accepts "prefix" but returns "Prefix". Compare filter names without
// changing the stored document or the case-sensitive object key values.
function comparableRule(item) {
	const copy = structuredClone(item);
	for (const rule of copy.Filter?.Key?.FilterRules ?? []) {
		if (/^(prefix|suffix)$/i.test(rule.Name))
			rule.Name = rule.Name.toLowerCase();
	}
	return copy;
}
function comparableDocument(config) {
	return {
		...config,
		LambdaFunctionConfigurations: (
			config.LambdaFunctionConfigurations ?? []
		).map(comparableRule),
	};
}
export function mergeNotifications(current, arn, tenant, prefix, detach) {
	const ownedId = `bitovp-${tenant}-${sha(`${arn}\n${prefix ?? ""}`)}`;
	const lambda = current.LambdaFunctionConfigurations ?? [];
	const ours = (item) =>
		item.LambdaFunctionArn === arn &&
		item.Id === `bitovp-${tenant}-${sha(`${arn}\n${prefixOf(item)}`)}`;
	if (detach)
		return {
			...current,
			LambdaFunctionConfigurations: lambda.filter(
				(item) =>
					!(ours(item) && (prefix === undefined || prefixOf(item) === prefix)),
			),
		};
	const rule = {
		Id: ownedId,
		LambdaFunctionArn: arn,
		Events: ["s3:ObjectCreated:*"],
		...(prefix
			? {
					Filter: {
						Key: {
							FilterRules: [{ Name: "prefix", Value: encodePrefix(prefix) }],
						},
					},
				}
			: {}),
	};
	for (const item of types.flatMap((type) => current[type] ?? [])) {
		if (item.Id === ownedId) {
			demand(
				isDeepStrictEqual(comparableRule(item), rule),
				"Notification identifier in use",
			);
			continue;
		}
		if (!item.Events.some((event) => event.startsWith("s3:ObjectCreated:")))
			continue;
		const other = prefixOf(item);
		demand(
			!((prefix ?? "").startsWith(other) || other.startsWith(prefix ?? "")),
			"Overlapping ObjectCreated notification. Use a disjoint prefix.",
		);
	}
	if (lambda.some((item) => item.Id === ownedId)) return current;
	return { ...current, LambdaFunctionConfigurations: [...lambda, rule] };
}

function permission(call, arn, sid, account, sourceArn) {
	let policy;
	try {
		policy = JSON.parse(
			call("lambda", "get-policy", { FunctionName: arn }).Policy,
		);
	} catch (e) {
		if (e.code !== "ResourceNotFoundException") throw e;
	}
	const statement = policy?.Statement.find((s) => s.Sid === sid);
	if (!statement) return false;
	demand(
		statement.Effect === "Allow" &&
			statement.Principal.Service === "s3.amazonaws.com" &&
			statement.Action === "lambda:InvokeFunction" &&
			statement.Condition?.StringEquals?.["AWS:SourceAccount"] === account &&
			statement.Condition?.ArnLike?.["AWS:SourceArn"] === sourceArn,
		"Permission identifier in use",
	);
	return true;
}
export function configureBucket(call, { arn, bucket, tenant, prefix, detach }) {
	demand(
		/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket ?? "") &&
			!bucket.includes(".."),
		"Expected a bucket name",
	);
	const account = call("sts", "get-caller-identity", {}).Account;
	const target = { Bucket: bucket, ExpectedBucketOwner: account };
	demand(
		call("s3api", "get-bucket-location", target).LocationConstraint === region,
		"Expected an existing Tokyo bucket",
	);
	const read = () =>
		call("s3api", "get-bucket-notification-configuration", target);
	const before = read();
	const after = mergeNotifications(before, arn, tenant, prefix, detach);
	const sid = `bitovp-s3-${sha(`${arn}/${bucket}`)}`;
	const sourceArn = `arn:aws:s3:::${bucket}`;
	const has = permission(call, arn, sid, account, sourceArn);
	const remove = () =>
		call("lambda", "remove-permission", {
			FunctionName: arn,
			StatementId: sid,
		});
	if (!detach && !has)
		call("lambda", "add-permission", {
			FunctionName: arn,
			StatementId: sid,
			Action: "lambda:InvokeFunction",
			Principal: "s3.amazonaws.com",
			SourceAccount: account,
			SourceArn: sourceArn,
		});
	const used = (config) =>
		config.LambdaFunctionConfigurations?.some(
			(item) => item.LambdaFunctionArn === arn,
		);
	const same = (a, b) =>
		isDeepStrictEqual(comparableDocument(a), comparableDocument(b));
	if (!same(before, after)) {
		try {
			// S3 replaces the complete document. Refuse a concurrent change and
			// never roll back an ambiguous write over another operator's edits.
			demand(same(read(), before), "Bucket notification changed during attach");
			call("s3api", "put-bucket-notification-configuration", {
				...target,
				NotificationConfiguration: after,
			});
			demand(
				same(read(), after),
				"Notification readback differs. Check the bucket.",
			);
		} catch (error) {
			if (!detach && !has && !used(read())) remove();
			throw error;
		}
	}
	if (detach && has && !used(read())) remove();
}
export function routes(call, tenant) {
	// AWS CLI paginates the response. Only the metadata subtree is authorized.
	return call("ssm", "get-parameters-by-path", {
		Path: `/bitovp/${tenant}/watch-routes/meta`,
		Recursive: false,
		WithDecryption: false,
	}).Parameters.map(({ Name, Value }) => ({
		id: Name.split("/").at(-1),
		...JSON.parse(Value),
	}));
}

export async function replay(
	{ invoke, retire, api, display, confirm },
	envelope,
	allow = false,
) {
	const records = envelope.requestPayload?.Records;
	demand(
		Array.isArray(records) && records.length > 0,
		"Invalid OnFailure payload",
	);
	const { StatusCode, FunctionError, payload } = await invoke({
		Records: records,
		replay: "bitovp-cli-v1",
	});
	demand(
		StatusCode === 200 &&
			!FunctionError &&
			Number.isSafeInteger(payload?.accepted) &&
			payload.accepted >= 0 &&
			Number.isSafeInteger(payload.forwarded) &&
			payload.forwarded >= payload.accepted,
		"Synchronous invocation failed or invalid receipt",
	);
	if (
		payload.complete === false &&
		Array.isArray(payload.conflicts) &&
		payload.conflicts.length > 0
	) {
		const approvals = [];
		for (const { index, id } of payload.conflicts) {
			const record = records[index];
			demand(
				Number.isInteger(index) &&
					record?.eventTime &&
					/^[a-f0-9-]{36}$/i.test(id),
				"Invalid conflict receipt",
			);
			const route = `/api/watch-rules/${id}`;
			const diff = await api(
				`${route}/revisions?eventTime=${encodeURIComponent(record.eventTime)}`,
			);
			display({
				id,
				index,
				bucket: record.s3.bucket.name,
				key: record.s3.object.key,
				eventTime: record.eventTime,
				...diff,
			});
			demand(
				diff.enabled && diff.from.revision !== diff.to.revision,
				"Rule is paused or conflicted. Message retained.",
			);
			approvals.push({
				route,
				body: {
					record,
					expectedAcceptedRevision: diff.from.revision,
					approvedConfigRevision: diff.to.revision,
				},
			});
		}
		demand(
			allow,
			"Review the differences before passing --allow-current-config. Message retained.",
		);
		// A standard SQS queue can return a different head on every invocation.
		// Show and confirm this exact message before the first billable POST.
		demand(
			await confirm?.(approvals),
			"Approval missing or declined. Message retained.",
		);
		for (const { route, body } of approvals) {
			const receipt = await api(`${route}/replay-event`, body);
			demand(
				receipt.accepted === 0 || receipt.accepted === 1,
				"Invalid approval receipt",
			);
		}
	} else
		demand(
			payload.complete === true && !payload.conflicts,
			"Incomplete watch delivery",
		);
	await retire();
}

async function confirmReplay(messageId, approvals) {
	const code = sha(JSON.stringify([messageId, approvals])).slice(0, 12);
	if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
	const terminal = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await terminal.question(
			`Approve the displayed changes for ${messageId} and start encoding? Type ${code} to approve: `,
			{ signal: AbortSignal.timeout(120000) },
		);
		return answer.trim() === code;
	} finally {
		terminal.close();
	}
}

async function main([command, tenant, ...args]) {
	demand(
		/^(dev|t)\d{2,6}$/.test(tenant) &&
			process.env.BITOVP_STACK_NAME === `bitovp-${tenant}`,
		"Run through scripts/aws-demo.sh",
	);
	const expected = process.env.EXPECTED_AWS_ACCOUNT_ID;
	if (expected !== undefined)
		demand(
			/^\d{12}$/.test(expected) &&
				aws("sts", "get-caller-identity", {}).Account === expected,
			"Unexpected AWS account. Check AWS_PROFILE and EXPECTED_AWS_ACCOUNT_ID.",
		);
	const display = (data) => console.log(JSON.stringify(data, null, 2));
	if (command === "watch-routes") {
		demand(!args.length, "Unexpected arguments");
		return display(routes(aws, tenant));
	}
	const stack = aws("cloudformation", "describe-stacks", {
		StackName: process.env.BITOVP_STACK_NAME,
	}).Stacks[0];
	const out = Object.fromEntries(
		stack.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]),
	);
	const arn = out.WatchForwarderLambdaArn;
	demand(arn && out.TenantCode === tenant, "Missing tenant Forwarder");
	if (expected !== undefined)
		demand(
			stack.StackId?.startsWith(
				`arn:aws:cloudformation:${region}:${expected}:stack/bitovp-${tenant}/`,
			) && arn.startsWith(`arn:aws:lambda:${region}:${expected}:function:`),
			"Unexpected AWS account in Watch stack or Forwarder.",
		);
	if (["watch-attach-bucket", "watch-detach-bucket"].includes(command)) {
		demand(
			args.length === 1 ||
				(args.length === 3 && args[1] === "--prefix" && args[2]),
			"Specify BUCKET [--prefix path/]",
		);
		const detach = command === "watch-detach-bucket";
		const retirement = watchRetirement(
			cliAws,
			stack.StackId,
			out,
			process.env.WATCH_EDIT_RECOVERY,
		);
		const state = retirement.edit(detach, () =>
			configureBucket(aws, {
				arn,
				tenant,
				bucket: args[0],
				prefix: args[2],
				detach,
			}),
		);
		return display({
			ok: true,
			command,
			bucket: args[0],
			watchRetirement: state,
		});
	}
	demand(
		command === "watch-replay" &&
			args.every((a) => ["--allow-current-config", "--dry-run"].includes(a)),
		"Expected watch-replay [--dry-run] [--allow-current-config]",
	);
	// Even without approval, a 409 invokes the authenticated revisions API.
	// Validate the destination before receiving a message or calling the Forwarder.
	const params = Object.fromEntries(
		(stack.Parameters ?? []).map(({ ParameterKey, ParameterValue }) => [
			ParameterKey,
			ParameterValue,
		]),
	);
	const appUrl = expectedAppUrl(tenant, params, out);
	demand(
		out.AppUrl === appUrl && new URL(appUrl).protocol === "https:",
		"Unexpected Watch replay AppUrl. Message retained.",
	);
	const allow = args.includes("--allow-current-config"),
		dry = args.includes("--dry-run");
	const QueueUrl = out.WatchFailureQueueUrl;
	const api = async (path, body) => {
		const token = process.env.BITOVP_API_TOKEN;
		demand(
			token,
			"Set BITOVP_API_TOKEN for revision review. Message retained.",
		);
		const response = await fetch(appUrl + path, {
			redirect: "error",
			signal: AbortSignal.timeout(15000),
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			method: body ? "POST" : "GET",
			body: body ? JSON.stringify(body) : undefined,
		});
		demand(
			response.status === (body ? 202 : 200),
			`Replay API HTTP ${response.status}. Message retained.`,
		);
		return response.json();
	};
	const messages =
		aws("sqs", "receive-message", {
			QueueUrl,
			MaxNumberOfMessages: dry ? 10 : 1,
			VisibilityTimeout: dry ? 0 : 960,
			WaitTimeSeconds: 2,
		}).Messages ?? [];
	if (!messages.length) display({ messages: 0 });
	// With zero visibility SQS can return the same ID multiple times in one
	// response, each time with a different receipt. Keep the queue available.
	const displayed = new Set();
	for (const message of messages) {
		const receipt = { QueueUrl, ReceiptHandle: message.ReceiptHandle };
		try {
			const envelope = JSON.parse(message.Body);
			demand(
				envelope.requestContext?.functionArn
					?.split(":")
					.slice(0, 7)
					.join(":") === arn,
				"Unexpected event source",
			);
			if (dry && message.MessageId) {
				if (displayed.has(message.MessageId)) continue;
				displayed.add(message.MessageId);
			}
			display({
				message: message.MessageId,
				records: envelope.requestPayload.Records.map((r) => ({
					eventTime: r.eventTime,
					bucket: r.s3.bucket.name,
					key: r.s3.object.key,
				})),
			});
			if (dry) continue;
			await replay(
				{
					invoke: (payload) =>
						aws(
							"lambda",
							"invoke",
							{ FunctionName: arn, InvocationType: "RequestResponse" },
							payload,
						),
					confirm: (approvals) => confirmReplay(message.MessageId, approvals),
					retire: () => aws("sqs", "delete-message", receipt),
					api,
					display,
				},
				envelope,
				allow,
			);
			display({ retired: message.MessageId });
		} catch (error) {
			if (!dry)
				aws("sqs", "change-message-visibility", {
					...receipt,
					VisibilityTimeout: 0,
				});
			throw error;
		}
	}
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
