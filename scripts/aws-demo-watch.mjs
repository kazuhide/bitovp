import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { expectedAppUrl } from "../deploy/aws-cpu-demo/cli/domain.mjs";
import { watchRetirement } from "../deploy/aws-cpu-demo/cli/watch-retirement.mjs";
import { cliAws } from "../deploy/aws-cpu-demo/cli.mjs";
import {
	matchesExtension,
	replayTargets,
	revisionMatches,
	s3ObjectKey,
} from "../deploy/aws-cpu-demo/watch-forwarder/index.mjs";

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
	const path = `/bitovp/${tenant}/watch-routes/meta`;
	const { Parameters, NextToken } = call("ssm", "get-parameters-by-path", {
		Path: path,
		Recursive: false,
		WithDecryption: false,
	});
	demand(
		Array.isArray(Parameters) && !NextToken,
		"Incomplete SSM route metadata",
	);
	return Parameters.map(({ Name, Value }) => {
		const id = Name.split("/").at(-1);
		demand(Name === `${path}/${id}`, "Unexpected SSM route path");
		return { ...JSON.parse(Value), id };
	});
}

// Refuse a stale or incomplete API response, including a mirror without a pin.
function stableDestination(d) {
	if (!d?.key || !d.credentialId || !d.prefixTemplate) return false;
	if (d.kind === "AZURE")
		return (
			!!d.container && /^[a-z0-9]{3,24}$/.test(d.expectedAccountName ?? "")
		);
	return (
		["S3", "S3_ROLE_BASED", "GCS", "GCS_SERVICE_ACCOUNT"].includes(d.kind) &&
		!!d.bucket
	);
}

// The CLI can read route metadata but never the rule's webhook bearer token.
// Review every object and every destination before any Lambda invocation or POST.
export async function replay(
	{ load, invoke, retire, api, display, confirm, renew },
	envelope,
	allow = false,
) {
	const records = envelope.requestPayload?.Records;
	demand(
		Array.isArray(records) && records.length > 0,
		"Invalid OnFailure payload",
	);
	async function review() {
		const targets = replayTargets(records, await load());
		const plan = [];
		for (const target of targets) {
			const { index, id, organizationId, syncVersion, configRevision } = target;
			const record = records[index];
			const revisions = await api(
				`/api/watch-rules/${id}/revisions?eventTime=${encodeURIComponent(record.eventTime)}${target.match === "verify" ? "&checkWindow=1" : ""}`,
			);
			demand(
				revisions.enabled === target.enabled &&
					revisions.organizationId === organizationId &&
					revisions.syncVersion === syncVersion,
				"Paused, ineligible or stale watch route. Message retained.",
			);
			if (revisions.outsideWindow === true) {
				demand(
					target.match === "verify" &&
						revisions.watchRuleId === id &&
						revisions.configRevision === configRevision,
					"Unverified upload window. Message retained.",
				);
				plan.push({ target, skip: "OUTSIDE_WINDOW" });
				continue;
			}
			const { from, to } = revisions;
			demand(
				from?.watchRuleId === id &&
					to?.watchRuleId === id &&
					revisionMatches(target, from.revision) &&
					to.revision === configRevision &&
					Array.isArray(from.extensions) &&
					from.extensions.every((x) => typeof x === "string" && x.length > 0),
				"Paused, ineligible or stale watch route. Message retained.",
			);
			const { destinations, ruleName } = revisions;
			const eligible = matchesExtension(s3ObjectKey(record), from.extensions);
			demand(
				!eligible || target.enabled,
				"Watch route paused. Message retained.",
			);
			if (eligible)
				demand(
					Array.isArray(destinations) &&
						destinations.length > 0 &&
						destinations.every(stableDestination),
					"Missing or mutable destination. Select an S3 or GCS bucket or a pinned Azure account for every output. Message retained.",
				);
			demand(
				eligible || target.match !== "forward",
				"Inconsistent watch extension. Message retained.",
			);
			plan.push({
				target,
				ruleName,
				destinations,
				from,
				to,
				...(!eligible && { skip: "EXTENSION_NOT_SELECTED" }),
			});
		}
		return plan;
	}
	const plan = await review();
	display({ destinations: plan });
	const deliveries = plan.filter((item) => !item.skip);
	demand(
		new Set(deliveries.map(({ target }) => target.index)).size ===
			records.length,
		"Missing eligible watch destination. Message retained.",
	);
	const changed = deliveries.filter(
		({ from, to }) => from.revision !== to.revision,
	);
	demand(
		!changed.length || allow,
		"Review the differences before passing --allow-current-config. Message retained.",
	);
	demand(
		await confirm?.(plan),
		"Approval missing or declined. Message retained.",
	);
	demand(
		isDeepStrictEqual(plan, await review()),
		"Watch plan changed after approval. Message retained.",
	);
	await renew();
	// Deliberately omit Records so an older deployment cannot fan out blindly.
	const { StatusCode, FunctionError, payload } = await invoke({
		replay: "bitovp-cli-v2",
		approvedRecords: records,
		targets: plan.map(({ target }) => target),
		uploadRevisions: plan.map(({ from, skip }) =>
			skip ? { ...(from && { revision: from.revision }), skip } : from.revision,
		),
	});
	demand(
		StatusCode === 200 &&
			!FunctionError &&
			payload?.complete === true &&
			!payload.conflicts &&
			payload.forwarded === deliveries.length - changed.length &&
			Number.isSafeInteger(payload.accepted) &&
			payload.accepted >= 0 &&
			payload.accepted <= payload.forwarded,
		"Synchronous invocation failed or invalid receipt. Message retained.",
	);
	for (const {
		target: { id, index },
		from,
		to,
	} of changed) {
		await renew();
		const receipt = await api(`/api/watch-rules/${id}/replay-event`, {
			record: records[index],
			expectedAcceptedRevision: from.revision,
			approvedConfigRevision: to.revision,
		});
		demand(
			receipt?.accepted === 0 || receipt?.accepted === 1,
			"Invalid approval receipt. Message retained.",
		);
	}
	await retire();
}

// Deleting an unwanted notification is a distinct administrative operation.
// Verify both identities and bind the review to the organization and stack.
export async function discard(
	{ load, api, identity, confirm, display, retire, renew },
	{ arn, receiptInfo, reason, auditFile },
) {
	async function review() {
		const admin = await api("/api/watch-rules/discard-access");
		const caller = await identity();
		demand(
			admin.arn === arn &&
				admin.organizationId &&
				admin.actor?.startsWith("token:") &&
				caller.Account === arn.split(":")[4] &&
				caller.Arn,
			"Missing administrator access or mismatched AWS account.",
		);
		const routes = await load();
		const rules = [];
		for (const { bucket, key, eventTime } of receiptInfo.records) {
			const matches = routes.filter(
				({ route }) => route.bucket === bucket && key.startsWith(route.prefix),
			);
			demand(
				(matches.length > 0 || admin.platformOwner === true) &&
					matches.every(
						({ route }) =>
							route.organizationId === admin.organizationId &&
							!route.pendingTransition,
					),
				"Unowned, mixed or changing watch routes. Message retained.",
			);
			// Current prefixes cannot establish ownership of an earlier upload.
			const ms = Date.parse(eventTime);
			const evidence = [];
			for (const { id, route } of matches) {
				const window = route.windows?.find(
					([start, end]) => start <= ms && (end === null || ms < end),
				);
				let revision = null;
				const overflow =
					route.windowOverflowBeforeMs != null &&
					ms < route.windowOverflowBeforeMs;
				if (window || overflow) {
					// History older than the SSM cut-off is still authoritative in the DB.
					const result = await api(
						`/api/watch-rules/${id}/revisions?eventTime=${encodeURIComponent(eventTime)}${overflow ? "&checkWindow=1" : ""}`,
					);
					demand(
						result.organizationId === admin.organizationId &&
							result.syncVersion === route.syncVersion,
						"Unverified upload owner. Message retained.",
					);
					if (result.outsideWindow === true) {
						demand(
							overflow &&
								!window &&
								result.watchRuleId === id &&
								result.configRevision === route.configRevision,
							"Unverified upload window. Message retained.",
						);
					} else {
						const { from } = result;
						demand(
							from?.watchRuleId === id &&
								Number.isSafeInteger(from.revision) &&
								from.revision >= 1 &&
								from.revision <= route.configRevision &&
								(!window || from.revision === window[2]) &&
								Array.isArray(from.extensions) &&
								from.extensions.every(
									(x) => typeof x === "string" && x.length > 0,
								),
							"Unverified upload owner. Message retained.",
						);
						if (matchesExtension(key, from.extensions))
							revision = from.revision;
					}
				}
				evidence.push({ id, syncVersion: route.syncVersion, revision });
			}
			demand(
				admin.platformOwner === true ||
					evidence.some((x) => x.revision !== null),
				"Historical ownership unknown. Platform owner required. Message retained.",
			);
			rules.push(evidence.sort((a, b) => a.id.localeCompare(b.id)));
		}
		return {
			awsActor: caller.Arn,
			platformOwner: admin.platformOwner === true,
			actor: admin.actor,
			organizationId: admin.organizationId,
			arn,
			rules,
		};
	}
	const access = await review();
	const entry = { ...receiptInfo, ...access, reason };
	display({ discard: entry, auditFile });
	demand(await confirm?.(entry), "Discard declined. Message retained.");
	demand(
		isDeepStrictEqual(access, await review()),
		"Discard access changed. Message retained.",
	);
	await renew();
	const fd = openSync(auditFile, "wx", 0o600);
	try {
		const note = (data) => {
			writeFileSync(
				fd,
				`${JSON.stringify({ at: new Date().toISOString(), ...data })}\n`,
			);
			fsyncSync(fd);
		};
		note({ action: "discard-approved", ...entry });
		await retire();
		note({ action: "delete-acknowledged", message: entry.message });
	} finally {
		closeSync(fd);
	}
}

async function confirmReplay(messageId, action, details) {
	const code = sha(JSON.stringify([messageId, action, details])).slice(0, 12);
	if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
	const terminal = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await terminal.question(
			`${action} ${messageId}? Type ${code} to approve: `,
			{ signal: AbortSignal.timeout(120000) },
		);
		return answer.trim() === code;
	} finally {
		terminal.close();
	}
}

function replayOptions(args) {
	const { values, tokens } = parseArgs({
		args,
		tokens: true,
		options: {
			"dry-run": { type: "boolean" },
			"allow-current-config": { type: "boolean" },
			"message-id": { type: "string" },
			discard: { type: "boolean" },
			reason: { type: "string" },
			"audit-file": { type: "string" },
		},
	});
	const {
		"dry-run": dry,
		"allow-current-config": allow,
		"message-id": id,
		discard: drop,
		reason,
		"audit-file": auditFile,
	} = values;
	demand(
		tokens.length === Object.keys(values).length &&
			(dry
				? args.length === 1
				: /^[A-Za-z0-9_-]{1,128}$/.test(id ?? "") &&
					(drop
						? !allow &&
							reason?.trim() &&
							reason.length <= 256 &&
							auditFile &&
							isAbsolute(auditFile)
						: reason === undefined && auditFile === undefined)),
		"Expected --dry-run or --message-id ID [--allow-current-config | --discard --reason TEXT --audit-file ABSOLUTE_PATH]",
	);
	return { dry, allow, id, drop, reason, auditFile };
}

function describe(message, arn) {
	const envelope = JSON.parse(message.Body);
	const records = envelope.requestPayload?.Records;
	demand(
		message.MessageId &&
			message.ReceiptHandle &&
			envelope.requestContext?.functionArn?.split(":").slice(0, 7).join(":") ===
				arn &&
			Array.isArray(records) &&
			records.length > 0,
		"Unexpected event source or empty message",
	);
	const receiptInfo = {
		message: message.MessageId,
		records: records.map((record, index) => {
			const {
				eventTime,
				s3: { bucket, object },
			} = record;
			return {
				index,
				eventTime,
				bucket: bucket.name,
				key: s3ObjectKey(record),
				size: object.size,
				eTag: object.eTag,
				versionId: object.versionId,
				sequencer: object.sequencer,
			};
		}),
	};
	return { envelope, receiptInfo };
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
	demand(command === "watch-replay", "Expected watch-replay");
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
	const { dry, allow, id, drop, reason, auditFile } = replayOptions(args);
	const QueueUrl = out.WatchFailureQueueUrl;
	const api = async (path, body) => {
		const token = process.env.BITOVP_API_TOKEN;
		demand(token, "Set BITOVP_API_TOKEN for this action. Message retained.");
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
			MaxNumberOfMessages: 10,
			VisibilityTimeout: dry ? 0 : 960,
			WaitTimeSeconds: 2,
		}).Messages ?? [];
	if (dry) {
		if (!messages.length) display({ messages: 0 });
		const shown = new Set();
		for (const message of messages) {
			if (shown.has(message.MessageId)) continue;
			display(describe(message, arn).receiptInfo);
			shown.add(message.MessageId);
		}
		return;
	}
	const receipt = (message) => ({
		QueueUrl,
		ReceiptHandle: message.ReceiptHandle,
	});
	const visibility = (message, seconds) =>
		aws("sqs", "change-message-visibility", {
			...receipt(message),
			VisibilityTimeout: seconds,
		});
	const selected = messages.filter((message) => message.MessageId === id);
	const message = selected.length === 1 ? selected[0] : undefined;
	let deleted = false;
	try {
		// Standard SQS cannot select a specific message by ID. Return all
		// others immediately, before a potentially lengthy interactive review.
		for (const item of messages) if (item !== message) visibility(item, 0);
		demand(
			message,
			"Requested message not received exactly once. Retry --dry-run. Nothing sent.",
		);
		const { envelope, receiptInfo } = describe(message, arn);
		display(receiptInfo);
		const deps = {
			api,
			display,
			load: () =>
				routes(aws, tenant).map(({ id, ...route }) => {
					demand(
						route.webhookUrl ===
							`${appUrl}/api/webhooks/watch-folders/${route.organizationId}/${id}`,
						"Unexpected receiver binding",
					);
					return { id, route };
				}),
			confirm: (details) =>
				confirmReplay(
					id,
					drop
						? "Discard this entire message without replaying"
						: "Approve all listed destinations and allow billable encoding for",
					[sha(message.Body), sha(message.ReceiptHandle), details],
				),
			renew: () => visibility(message, 960),
			retire: () => {
				aws("sqs", "delete-message", receipt(message));
				deleted = true;
			},
		};
		if (drop)
			await discard(
				{ ...deps, identity: () => aws("sts", "get-caller-identity", {}) },
				{ arn, receiptInfo, reason, auditFile },
			);
		else
			await replay(
				{
					...deps,
					invoke: (payload) =>
						aws(
							"lambda",
							"invoke",
							{ FunctionName: arn, InvocationType: "RequestResponse" },
							payload,
						),
				},
				envelope,
				allow,
			);
		display({ retired: id, action: drop ? "discard" : "replay" });
	} finally {
		if (message && !deleted) visibility(message, 0);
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
