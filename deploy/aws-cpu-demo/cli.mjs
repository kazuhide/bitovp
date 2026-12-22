import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { stackTemplate, withArtifact } from "./artifacts.mjs";
import {
	publicUrl,
	resolveDomainConfig,
	stableShared,
	stackMode,
	tenantDomain,
	validateCidrs,
} from "./cli/domain.mjs";
import { publicZone } from "./cli/preflight.mjs";
import { createStack, setup } from "./cli/setup.mjs";
import { watchRetirement } from "./cli/watch-retirement.mjs";

const region = "ap-northeast-1";
const edge = "us-east-1";
const templates = "deploy/aws-cpu-demo";
const scripts = `/opt/bitovp/${templates}/host-scripts/`;
const stop = `${scripts}bitovp-aws-safe-stop.sh`;
const help = `Usage: scripts/aws-demo.sh <command> [tenant] [options]
  setup dev01 [--domain-mode cloudfront|custom] [--apply]                           Check prerequisites, optionally create a fresh deployment
  setup dev01 [--domain-mode cloudfront|custom] --resume STACK_ARN APP_INSTANCE COMMIT  Retry an interrupted initial application deployment
  setup-code dev01                                Read the registration code after opening /setup
  stack-shared                                     custom: DNS + certificate; cloudfront: WAF only
  stack-deploy dev01 [--no-execute-changeset]     ARTIFACT_BUCKET, ALERT_EMAIL
  deploy dev01 [--local | --branch ref | --prebuilt webDigest workerDigest]
  launcher-code dev01 [--burn]
  up dev01 | down dev01 [--force] | status dev01
  logs dev01 [web|worker|gateway] | shell dev01
  watch-attach-bucket dev01 bucket [--prefix path/]
  watch-detach-bucket dev01 bucket [--prefix path/]
  watch-routes dev01 | watch-replay dev01 --dry-run
  watch-replay dev01 --message-id ID [--allow-current-config]
  watch-replay dev01 --message-id ID --discard --reason TEXT --audit-file PATH
  stack-delete dev01                               CONFIRM_STACK_DELETE=dev01
See docs/AWS-CPU-EVAL-DEPLOYMENT.ja.md for prerequisites.`;

function bootstrapVersion(mode) {
	return mode === "cloudfront" ? "ssm-only-v2-cloudfront" : "ssm-only-v1";
}

function check(ok, message) {
	if (!ok) throw new Error(message);
}
export function cliAws(
	service,
	command,
	args = [],
	target = region,
	mode = "json",
) {
	const interactive = mode === "session" || mode === "deploy";
	const call = spawnSync(
		"aws",
		[
			"--no-cli-pager",
			"--region",
			target,
			...(interactive ? [] : ["--output", "json"]),
			service,
			command,
			...args,
		],
		{
			encoding: "utf8",
			stdio: interactive ? "inherit" : "pipe",
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	if (call.error) throw call.error;
	if (call.status !== 0) {
		const error = new Error(
			service +
				" " +
				command +
				" failed: " +
				(call.stderr ?? "check AWS CLI output").trim(),
		);
		error.awsCode = call.stderr?.match(/An error occurred \((\w+)\)/)?.[1];
		throw error;
	}
	return call.stdout?.trim() ? JSON.parse(call.stdout) : {};
}

function formatStack(stack) {
	const output = Object.fromEntries(
		(stack.Outputs ?? []).map((item) => [item.OutputKey, item.OutputValue]),
	);
	const params = Object.fromEntries(
		(stack.Parameters ?? []).map((item) => [
			item.ParameterKey,
			item.ParameterValue,
		]),
	);
	return { id: stack.StackId, status: stack.StackStatus, output, params };
}

export function selectZone(zones, preferred) {
	const zone = zones
		.filter(
			(z) =>
				z.ZoneType === "availability-zone" &&
				z.State === "available" &&
				z.RegionName === region &&
				/^apne1-az\d+$/.test(z.ZoneId) &&
				z.ZoneId !== "apne1-az3" &&
				(!preferred || z.ZoneName === preferred),
		)
		.sort((a, b) => a.ZoneId.localeCompare(b.ZoneId))[0];
	check(zone, "No supported Tokyo zone. apne1-az3 is excluded.");
	return zone.ZoneName;
}

export function validateTenant(code) {
	check(
		/^(dev|t)[0-9]{2,6}$/.test(code),
		"Use a tenant code such as dev01 or t01.",
	);
}

function bucketName(value) {
	check(
		/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value ?? ""),
		"Invalid ARTIFACT_BUCKET",
	);
	return value;
}

export function releaseCommand(bucket, { key, sha, installArgs }, expectedUrl) {
	check(
		expectedUrl === undefined || /^https:\/\/[a-z0-9.-]+$/.test(expectedUrl),
		"Invalid expected public URL",
	);
	bucketName(bucket);
	check(
		/^[a-f0-9]{64}$/.test(sha) &&
			/^bitovp\/(dev|t)[0-9]{2,6}\/releases\/[0-9a-f]{64}\.tgz$/.test(key) &&
			key.endsWith(`/${sha}.tgz`) &&
			installArgs.every((arg) => /^[a-zA-Z0-9@_:./-]+$/.test(arg)),
		"Invalid release input",
	);
	return `#!/bin/bash
set -euo pipefail
${expectedUrl ? `export EXPECTED_DOMAIN_MODE=cloudfront\nexport EXPECTED_PUBLIC_BASE_URL=${expectedUrl}\n` : ""}export PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
for _ in {1..180}; do
  if [[ -f /var/lib/bitovp-bootstrap-ready ]]; then break; fi
  sleep 5
done
test -f /var/lib/bitovp-bootstrap-ready
stage=$(mktemp -d /opt/bitovp-incoming.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
cd "$stage"
aws s3api get-object --region ap-northeast-1 --bucket ${bucket} --key ${key} source.tgz >/dev/null
echo '${sha}  source.tgz' | sha256sum --check -
tar -xzf source.tgz --no-same-owner
rm source.tgz
# Normalize source modes before Docker COPY. Local files may have been
# created under umask 077. Keep the private stage itself and host env intact.
find . -mindepth 1 -type d -exec chmod 0755 {} +
find . -type f -exec chmod a+rX,go-w {} +
${
	expectedUrl
		? `if [[ ! -x ./deploy/aws-cpu-demo/host-scripts/sync-public-url.sh ]]; then
  echo 'This release predates CloudFront default domain support. Select a compatible revision.' >&2
  exit 1
fi
# Older installers do not enforce EXPECTED_DOMAIN_MODE.
if ! grep -Fxq 'DOMAIN_MODE=cloudfront' /opt/bitovp/.env; then
  echo 'The host domain mode differs from the CloudFront stack.' >&2
  exit 1
fi
`
		: ""
}./deploy/aws-cpu-demo/host-scripts/install.sh ${installArgs.join(" ")}`;
}

export async function run(
	argv,
	{
		env = process.env,
		aws = cliAws,
		wait = sleep,
		health = fetch,
		print = console.log,
		pack = withArtifact,
		createOnly = false,
	} = {},
) {
	const [command, tenant, ...options] = argv;
	if (!command || ["--help", "-h", "help"].includes(command))
		return print(help);
	const preview =
		command === "stack-deploy" &&
		options.length === 1 &&
		options[0] === "--no-execute-changeset";
	const sharedName = env.BITOVP_SHARED_STACK ?? "bitovp-eval-shared";
	const name = `bitovp-${tenant}`;
	function required(key) {
		check(env[key], `Set ${key}`);
		return env[key];
	}
	function stack(stackName = name, target = region, optional = false) {
		let result;
		try {
			result = aws(
				"cloudformation",
				"describe-stacks",
				["--stack-name", stackName],
				target,
			);
		} catch (error) {
			if (
				optional &&
				error.awsCode === "ValidationError" &&
				/does not exist/.test(error.message)
			)
				return;
			throw error;
		}
		check(
			result.Stacks?.length === 1 && result.Stacks[0].StackName === stackName,
			`Could not identify stack ${stackName}`,
		);
		return formatStack(result.Stacks[0]);
	}
	function deploy(stackName, target, file, params) {
		const role = target === edge ? env.SHARED_CFN_ROLE_ARN : env.CFN_ROLE_ARN;
		if (createOnly)
			return createStack(aws, {
				name: stackName,
				target,
				template: stackTemplate(env.BITOVP_SETUP_REVISION, file),
				role,
				params,
				tenant,
			});
		aws(
			"cloudformation",
			"deploy",
			[
				"--stack-name",
				stackName,
				"--template-file",
				`${templates}/${file}`,
				"--capabilities",
				"CAPABILITY_IAM",
				"--no-fail-on-empty-changeset",
				...(preview ? ["--no-execute-changeset"] : []),
				...(role ? ["--role-arn", role] : []),
				"--tags",
				"Project=bitovp",
				`Tenant=${target === edge ? "shared" : tenant}`,
				"--parameter-overrides",
				...Object.entries(params).map(([k, v]) => `${k}=${v}`),
			],
			target,
			"deploy",
		);
	}
	if (command === "stack-shared") {
		check(argv.length === 1, "stack-shared does not take a tenant");
		const { mode, hostedZoneId, evalBaseDomain } = resolveDomainConfig(
			env,
			"dev01",
		);
		const cidrs = env.ALLOWED_UI_CIDRS;
		validateCidrs(cidrs);
		check(
			env.WEB_ACL_ARN === undefined && env.USE_SHARED_WAF === undefined,
			"stack-shared only accepts ALLOWED_UI_CIDRS for WAF configuration",
		);
		if (env.EXPECTED_AWS_ACCOUNT_ID !== undefined)
			check(
				aws("sts", "get-caller-identity").Account ===
					env.EXPECTED_AWS_ACCOUNT_ID,
				"Unexpected AWS account",
			);
		const previous = createOnly ? undefined : stack(sharedName, edge, true);
		if (previous)
			check(stableShared(previous), "Shared stack update in progress");
		const before = previous && stackMode(previous.params, previous.output);
		if (mode === "cloudfront") {
			check(cidrs, "ALLOWED_UI_CIDRS is required for a WAF-only stack");
			check(
				before !== "custom" && !previous?.output.WildcardCertificateArn,
				"Cannot downgrade a custom shared stack",
			);
		} else {
			const [state, details] = publicZone(aws, hostedZoneId, evalBaseDomain);
			check(state === "ok", details);
			if (before === "cloudfront")
				check(
					previous.output.WebAclArn &&
						previous.params.AllowedUiCidrs &&
						(cidrs === undefined || cidrs === previous.params.AllowedUiCidrs),
					"Preserve the shared WAF IP ranges when adding a certificate",
				);
			if (before === "custom")
				check(
					previous.output.HostedZoneId === hostedZoneId &&
						previous.output.EvalBaseDomain === evalBaseDomain,
					"Use a separate shared stack for a different domain",
				);
		}
		const params = {
			DomainMode: mode,
			HostedZoneId: hostedZoneId,
			EvalBaseDomain: evalBaseDomain,
		};
		if (cidrs !== undefined) params.AllowedUiCidrs = cidrs;
		return deploy(sharedName, edge, "shared-cert-us-east-1.yaml", params);
	}
	validateTenant(tenant);
	if (command === "setup") {
		return setup({
			options,
			env,
			aws,
			stack,
			name,
			sharedName,
			tenant,
			required,
			selectZone,
			bucketName,
			print,
			run: (cmd, context) =>
				run(cmd, {
					env: context,
					aws,
					wait,
					health,
					print,
					pack,
					createOnly: true,
				}),
		});
	}
	if (
		![
			"stack-deploy",
			"deploy",
			"up",
			"down",
			"status",
			"logs",
			"shell",
			"stack-delete",
			"launcher-code",
			"setup-code",
		].includes(command)
	)
		throw new Error(help);
	const current = stack(name, region, command === "stack-deploy");
	if (env.EXPECTED_AWS_ACCOUNT_ID !== undefined) {
		const expected = env.EXPECTED_AWS_ACCOUNT_ID;
		check(
			/^\d{12}$/.test(expected) &&
				aws("sts", "get-caller-identity").Account === expected &&
				(!current ||
					current.id?.startsWith(
						`arn:aws:cloudformation:${region}:${expected}:stack/${name}/`,
					)),
			"Unexpected AWS account. Check AWS_PROFILE and EXPECTED_AWS_ACCOUNT_ID.",
		);
	}
	if (current)
		check(current.output.TenantCode === tenant, "Stack tenant mismatch");
	const { output = {}, params = {} } = current ?? {};
	const app = output.AppInstanceId,
		nat = output.NatInstanceId;
	const ec2 = (action, id) => {
		check(/^i-[a-f0-9]+$/.test(id ?? ""), "Missing stack instance");
		return aws("ec2", action, ["--instance-ids", id]);
	};
	function instance(id) {
		const item = ec2("describe-instances", id).Reservations?.[0]
			?.Instances?.[0];
		check(
			item?.InstanceId === id && item.State?.Name,
			"Unknown instance state",
		);
		return item;
	}
	const state = (id) => instance(id).State.Name;
	async function until(test, attempts, ms, message) {
		for (let i = 0; i < attempts; i++) {
			if (await test()) return;
			if (i + 1 < attempts) await wait(ms);
		}
		throw new Error(message);
	}
	async function publicHealth(snapshot) {
		const url = publicUrl(tenant, snapshot);
		await until(
			async () => {
				try {
					const response = await health(`${url}/api/health`, {
						headers: { "x-bitovp-launcher-probe": "1" },
						signal: AbortSignal.timeout(5000),
						redirect: "error",
						cache: "no-store",
					});
					await response.body?.cancel();
					return (
						response.status === 200 &&
						response.headers.get("x-bitovp-launcher-ready") === "1"
					);
				} catch {
					return false;
				}
			},
			24,
			5000,
			"Public CloudFront health check failed. Check the gateway. After a rotation, retry stack-deploy with the same ROTATE_SECRETS_VERSION.",
		);
	}
	async function online() {
		await until(
			() => {
				const info = aws("ssm", "describe-instance-information", [
					"--filters",
					`Key=InstanceIds,Values=${app}`,
				]);
				return info.InstanceInformationList?.some(
					(i) => i.InstanceId === app && i.PingStatus === "Online",
				);
			},
			180,
			5000,
			"Instance is offline in Systems Manager. Check NAT and the agent.",
		);
	}
	async function send(script, timeout = 600) {
		const reply = aws("ssm", "send-command", [
			"--document-name",
			"AWS-RunShellScript",
			"--instance-ids",
			app,
			"--timeout-seconds",
			"120",
			"--parameters",
			JSON.stringify({
				commands: [script],
				executionTimeout: [String(timeout)],
			}),
		]);
		const id = reply.Command?.CommandId;
		check(id, "Missing SSM command acknowledgement");
		print(`SSM command ${id}`);
		let nextUpdate = Date.now() + 60_000;
		let status;
		await until(
			() => {
				try {
					status = aws("ssm", "get-command-invocation", [
						"--command-id",
						id,
						"--instance-id",
						app,
					]);
				} catch (error) {
					if (error.awsCode === "InvocationDoesNotExist") return false;
					throw error;
				}
				const pending = [
					"Pending",
					"InProgress",
					"Delayed",
					"Cancelling",
				].includes(status.Status);
				if (pending && createOnly && Date.now() >= nextUpdate) {
					print(`アプリの配備を待っています。Run Command  ${status.Status}`);
					nextUpdate = Date.now() + 60_000;
				}
				return !pending;
			},
			Math.ceil((timeout + 150) / 5),
			5000,
			"SSM command still pending. Check Run Command before retrying.",
		);
		if (status.StandardOutputContent?.trim())
			print(status.StandardOutputContent.trim());
		if (status.Status !== "Success" || status.ResponseCode !== 0) {
			if (status.StandardErrorContent?.trim())
				print(status.StandardErrorContent.trim());
			throw new Error(`Command ${id} ended with ${status.Status}`);
		}
		return status.StandardOutputContent;
	}
	async function upload(bucket, payload) {
		aws("s3api", "put-object", [
			"--bucket",
			bucket,
			"--key",
			payload.key,
			"--body",
			payload.file,
			"--server-side-encryption",
			"AES256",
			"--checksum-algorithm",
			"SHA256",
		]);
	}
	function verifyBucket(bucket) {
		check(
			aws("s3api", "get-bucket-location", ["--bucket", bucket])
				.LocationConstraint === region,
			"ARTIFACT_BUCKET must be in Tokyo",
		);
		const block = aws("s3api", "get-public-access-block", [
			"--bucket",
			bucket,
		]).PublicAccessBlockConfiguration;
		check(
			[
				"BlockPublicAcls",
				"BlockPublicPolicy",
				"IgnorePublicAcls",
				"RestrictPublicBuckets",
			].every((k) => block?.[k] === true),
			"Enable all four S3 Block Public Access settings on ARTIFACT_BUCKET.",
		);
	}
	if (command === "stack-deploy") {
		if (createOnly)
			check(!current, "A tenant stack was created during setup. Check status.");
		check(options.length === 0 || (preview && current && !createOnly), help);
		const domain = tenantDomain({
			env,
			tenant,
			current,
			createOnly,
			loadShared: () => stack(sharedName, edge),
			account: () => aws("sts", "get-caller-identity").Account,
		});
		const bucket = bucketName(env.ARTIFACT_BUCKET ?? output.ArtifactBucket);
		verifyBucket(bucket);
		const zones = aws("ec2", "describe-availability-zones").AvailabilityZones;
		const zone = selectZone(
			zones,
			env.AVAILABILITY_ZONE ?? params.AvailabilityZone,
		);
		const ami = (key, param) =>
			params[key] ??
			aws("ssm", "get-parameter", ["--name", param]).Parameter.Value;
		const values = {
			TenantCode: tenant,
			...domain,
			ArtifactBucket: bucket,
			AvailabilityZone: zone,
			AppAmi: ami(
				"AppAmi",
				"/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id",
			),
			NatAmi: ami(
				"NatAmi",
				"/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
			),
			AlertEmail:
				env.ALERT_EMAIL ?? params.AlertEmail ?? required("ALERT_EMAIL"),
		};
		for (const [key, variable] of Object.entries({
			RotateSecretsVersion: "ROTATE_SECRETS_VERSION",
			NightlyStopCronJst: "NIGHTLY_STOP_CRON_JST",
			InstanceType: "INSTANCE_TYPE",
			EgressMode: "EGRESS_MODE",
			IdleShutdownMinutes: "IDLE_SHUTDOWN_MINUTES",
			WatchFolderLambdaEnabled: "WATCH_FOLDER_LAMBDA_ENABLED",
		}))
			if (env[variable] !== undefined) values[key] = env[variable];
		if (values.RotateSecretsVersion !== undefined)
			check(
				values.RotateSecretsVersion.trim(),
				"ROTATE_SECRETS_VERSION cannot be blank",
			);
		// Never silently replace the app disk, mutate a running host, or detach an existing watch.
		if (current) {
			check(
				output.HostBootstrapVersion === bootstrapVersion(domain.DomainMode),
				"Host bootstrap changed. Use the CLI from the original deployment for stack updates until you migrate to a new tenant.",
			);
			check(
				!output.WatchForwarderLambdaArn || bucket === output.ArtifactBucket,
				"Keep the original ARTIFACT_BUCKET for Watch retirement records",
			);
			for (const key of [
				"AvailabilityZone",
				"EvalBaseDomain",
				"HostedZoneId",
				"InstanceType",
				"EgressMode",
				"WatchFolderLambdaEnabled",
				"IdleShutdownMinutes",
			]) {
				check(
					values[key] === undefined || (params[key] ?? "") === values[key],
					`${key} changes require a separate tenant or a planned migration`,
				);
			}
		}
		let created;
		await pack(
			tenant,
			null,
			async (payload) => {
				await upload(bucket, payload);
				created = deploy(name, region, "tenant-stack-ap-northeast-1.yaml", {
					...values,
					LambdaKey: payload.key,
				});
			},
			createOnly ? env.BITOVP_SETUP_REVISION : undefined,
		);
		if (preview) return;
		const final = stack();
		if (createOnly) {
			check(
				final.status === "CREATE_COMPLETE" &&
					final.id === created &&
					final.output.DomainMode === domain.DomainMode &&
					final.params.DomainMode === domain.DomainMode &&
					final.params.WebAclArn === domain.WebAclArn &&
					publicUrl(tenant, final) === final.output.AppUrl &&
					final.output.TenantCode === tenant &&
					/^i-[a-f0-9]+$/.test(final.output.AppInstanceId ?? ""),
				"Tenant changed during setup.",
			);
			return final;
		}
		if (domain.DomainMode === "cloudfront" || domain.WebAclArn) {
			check(
				final.params.WebAclArn === domain.WebAclArn &&
					stackMode(final.params, final.output) === domain.DomainMode &&
					final.output.TenantCode === tenant &&
					(!current || current.id === final.id),
				"Unexpected stack identity or WAF after deployment",
			);
			publicUrl(tenant, final);
		}
		// A previous deployment may have committed the CloudFormation update but
		// lost its Run Command. Explicit retries must also refresh the live gateway.
		if (current && values.RotateSecretsVersion) {
			check(
				final.id === current.id &&
					final.output.TenantCode === tenant &&
					final.output.AppInstanceId === app &&
					final.params.RotateSecretsVersion === values.RotateSecretsVersion,
				"Unexpected stack identity or rotation version after deployment",
			);
			const power = state(app);
			if (power === "stopped") {
				print(
					"Gateway refresh deferred until boot. Run up to verify public health.",
				);
			} else {
				check(
					power === "running",
					"Retry rotation when the instance state is stable.",
				);
				await online();
				await send(`#!/bin/bash
set -euo pipefail
cd /opt/bitovp
exec 8>/run/bitovp-deploy.lock
flock -n 8
exec 9>/run/bitovp-safe-stop.lock
flock -n 9
test ! -e /run/bitovp-gateway/draining
test ! -e .deploy-pending/journal.json
${scripts}refresh-origin.sh
docker compose -f docker-compose.yml -f ${templates}/docker-compose.aws.yml up --no-deps --force-recreate -d gateway
${scripts}wait-healthy.sh`);
				await publicHealth(final);
			}
		}
		print(final.output.LauncherUrl);
		if (!current)
			print(
				"App instance started. Install via scripts/aws-demo.sh deploy " +
					tenant +
					" --local",
			);
		return;
	}
	function dlq() {
		if (!output.WatchFailureQueueUrl) return;
		const names = [
			"ApproximateNumberOfMessages",
			"ApproximateNumberOfMessagesNotVisible",
			"ApproximateNumberOfMessagesDelayed",
		];
		const result = aws("sqs", "get-queue-attributes", [
			"--queue-url",
			output.WatchFailureQueueUrl,
			"--attribute-names",
			...names,
		]);
		return names.reduce((sum, key) => {
			const value = result.Attributes?.[key];
			check(
				typeof value === "string" && /^\d+$/.test(value),
				"Unknown queue state",
			);
			const count = Number(value);
			check(Number.isSafeInteger(count) && count >= 0, "Unknown queue state");
			return sum + count;
		}, 0);
	}
	function watch() {
		if (
			params.WatchFolderLambdaEnabled === "false" &&
			!output.WatchForwarderLambdaArn &&
			!output.WatchFailureQueueUrl
		)
			return;
		return watchRetirement(aws, current.id, output);
	}
	function drained() {
		check(dlq() === 0, "Drain the watch queue before deleting the stack.");
	}
	async function start(id) {
		if (!id) return;
		let before = state(id);
		if (before === "stopping") {
			await until(
				() => state(id) === "stopped",
				90,
				5000,
				"Instance is still stopping",
			);
			before = "stopped";
		}
		if (before === "stopped") ec2("start-instances", id);
		else
			check(
				["running", "pending"].includes(before),
				`Invalid start state: ${before}`,
			);
		await until(
			() => state(id) === "running",
			120,
			5000,
			"Instance did not reach running",
		);
	}
	async function shutdown(force = false) {
		const currentState = state(app);
		if (force) {
			if (currentState !== "stopped" && currentState !== "stopping")
				ec2("stop-instances", app);
		} else if (currentState === "running") {
			await online();
			// A successful receipt from a pre-release host may predate cleanup,
			// provider-evidence and Watch reconciliation checks. Check both
			// observations in case a deployment completed between SSM commands.
			if (command === "stack-delete") {
				const status = JSON.parse(await send(`${stop} --status`));
				check(
					status.ok === true &&
						status.stopProtocol === 1 &&
						status.retirementProtocol === 1,
					"Update the host shutdown protocol before stack deletion.",
				);
			}
			const result = JSON.parse(
				await send(
					`${stop} ${command === "stack-delete" ? "--retire" : "--poweroff"}`,
				),
			);
			if (command === "stack-delete")
				check(
					result.stopProtocol === 1 &&
						result.retirementProtocol === 1 &&
						result.ok === true &&
						result.poweroff === true &&
						Array.isArray(result.blockers) &&
						!result.blockers.length,
					"Missing current shutdown protocol receipt. Stack retained.",
				);
			check(
				result.ok && result.poweroff,
				"Safe shutdown did not confirm poweroff",
			);
		} else
			check(
				command !== "stack-delete" &&
					["stopping", "stopped"].includes(currentState),
				"Start the app first so safe shutdown can be verified.",
			);
		await until(
			() => state(app) === "stopped",
			120,
			5000,
			"App is not stopped",
		);
		if (nat)
			await until(
				() => {
					check(
						state(app) === "stopped",
						"App restarted while waiting for NAT",
					);
					return state(nat) === "stopped";
				},
				220,
				5000,
				"NAT is not stopped. Check EventBridge reconciliation.",
			);
		print(`Stopped ${tenant}`);
	}
	if (command === "launcher-code") {
		check(
			options.length === 0 || (options.length === 1 && options[0] === "--burn"),
			help,
		);
		const path = `/bitovp/${tenant}/launcher/initial-access-code`;
		const code = aws("ssm", "get-parameter", [
			"--name",
			path,
			"--with-decryption",
		]).Parameter.Value;
		check(/^[a-zA-Z0-9_-]{24}$/.test(code), "Unexpected launcher credential");
		print(code);
		if (options[0] === "--burn")
			aws("ssm", "delete-parameter", ["--name", path]);
		return;
	}
	if (command === "deploy") {
		function verifyTarget(snapshot) {
			const mode = env.BITOVP_SETUP_DOMAIN_MODE;
			check(
				snapshot?.id === env.BITOVP_SETUP_STACK_ID &&
					snapshot?.id?.startsWith(
						`arn:aws:cloudformation:${region}:${env.EXPECTED_AWS_ACCOUNT_ID}:stack/${name}/`,
					) &&
					snapshot.status === "CREATE_COMPLETE" &&
					snapshot.output.TenantCode === tenant &&
					snapshot.output.AppInstanceId === env.BITOVP_SETUP_INSTANCE &&
					snapshot.output.ArtifactBucket === env.ARTIFACT_BUCKET &&
					stackMode(snapshot.params, snapshot.output) === mode &&
					snapshot.output.HostBootstrapVersion === bootstrapVersion(mode) &&
					(mode === "cloudfront" ||
						(snapshot.params.HostedZoneId === env.HOSTED_ZONE_ID &&
							snapshot.params.EvalBaseDomain === env.EVAL_BASE_DOMAIN)) &&
					snapshot.output.AppUrl === env.BITOVP_SETUP_APP_URL &&
					publicUrl(tenant, snapshot) === env.BITOVP_SETUP_APP_URL,
				"Deployment target changed during setup.",
			);
			// A resume must not publish the registration page with a different
			// access policy. Recheck the shared CIDRs immediately before SSM.
			const actual = snapshot.params.WebAclArn ?? "";
			check(
				actual === (current.params.WebAclArn ?? ""),
				"WAF changed during setup.",
			);
			if (env.ALLOWED_UI_CIDRS !== undefined) {
				const expected = env.ALLOWED_UI_CIDRS
					? tenantDomain({
							env,
							tenant,
							current: snapshot,
							createOnly: !!env.BITOVP_SETUP_SHARED_ID,
							loadShared: () => stack(sharedName, edge),
							account: () => env.EXPECTED_AWS_ACCOUNT_ID,
						}).WebAclArn
					: "";
				check(actual === expected, "WAF does not match ALLOWED_UI_CIDRS.");
			}
		}
		if (createOnly) verifyTarget(current);
		const endpoint = publicUrl(tenant, current);
		check(
			state(app) === "running",
			"Start the application instance before deployment.",
		);
		const bucket = bucketName(output.ArtifactBucket);
		verifyBucket(bucket);
		return pack(tenant, options, async (payload) => {
			await online();
			await upload(bucket, payload);
			try {
				if (createOnly) verifyTarget(stack());
				await send(
					releaseCommand(
						bucket,
						payload,
						params.DomainMode === "cloudfront" ? endpoint : undefined,
					),
					10800,
				);
			} finally {
				aws("s3api", "delete-object", [
					"--bucket",
					bucket,
					"--key",
					payload.key,
				]);
			}
			if (createOnly) {
				await publicHealth(current);
				verifyTarget(stack());
			}
			print(output.AppUrl);
		});
	}
	if (command === "down") {
		check(
			options.length === 0 ||
				(options.length === 1 && options[0] === "--force"),
			help,
		);
		return shutdown(options[0] === "--force");
	}
	if (command === "logs") {
		check(
			options.length === 0 ||
				(options.length === 1 &&
					["web", "worker", "gateway"].includes(options[0])),
			help,
		);
		await online();
		return send(
			"#!/bin/bash\nset -eo pipefail\ncd /opt/bitovp && docker compose -f docker-compose.yml -f " +
				templates +
				"/docker-compose.aws.yml logs --no-color --tail 100 " +
				(options[0] ?? "web worker gateway") +
				" 2>&1 | sed '/setup-code:/d'",
		);
	}
	check(options.length === 0, help);
	if (command === "up") {
		publicUrl(tenant, current);
		await start(nat);
		await start(app);
		await online();
		await send(`${scripts}wait-healthy.sh`);
		await publicHealth(current);
		print(output.AppUrl);
		print(output.LauncherUrl);
		return;
	}
	if (command === "setup-code") {
		check(/^i-[a-f0-9]+$/.test(app ?? ""), "Missing stack instance");
		// Run in an administrator session. Do not return setup codes in Run Command history.
		const showCode = `cd /opt/bitovp || exit 1
line=$(docker compose -f docker-compose.yml -f ${templates}/docker-compose.aws.yml logs --no-color --no-log-prefix --since 59m web | grep -F "[auth] setup-code:" | tail -1)
if [ -z "$line" ]; then
  echo "利用できるコードが見つかりません。/setup を開いてください。発行済みなら発行から60分後に /setup を再読み込みしてください。" >&2
  exit 1
fi
printf "%s\\n" "$line"`;
		aws(
			"ssm",
			"start-session",
			[
				"--target",
				app,
				"--document-name",
				"AWS-StartInteractiveCommand",
				"--parameters",
				JSON.stringify({ command: [`sudo sh -c '${showCode}'`] }),
			],
			region,
			"session",
		);
		return;
	}
	if (command === "shell") {
		aws("ssm", "start-session", ["--target", app], region, "session");
		return;
	}
	if (command === "status") {
		for (const id of [app, nat].filter(Boolean)) {
			const item = instance(id);
			print({ instance: id, state: item.State.Name, since: item.LaunchTime });
		}
		print({
			url: output.AppUrl,
			launcher: output.LauncherUrl,
			watchQueueApproximate: dlq() ?? "disabled",
			watchRetirement: watch()?.describe() ?? "disabled",
		});
		if (state(app) === "running") {
			await online();
			await send(
				"set -eu\ncd /opt/bitovp\nuptime -p\ndocker compose -f docker-compose.yml -f " +
					templates +
					"/docker-compose.aws.yml ps --format '{{.Service}} {{.State}} {{.Health}}'\n" +
					stop +
					" --status",
			);
		}
		return;
	}
	if (command === "stack-delete") {
		check(
			env.CONFIRM_STACK_DELETE === tenant,
			`Set CONFIRM_STACK_DELETE=${tenant} to delete all tenant data.`,
		);
		const retirement = watch();
		const proof = retirement?.ready();
		if (retirement) drained();
		await shutdown();
		if (retirement) {
			retirement.seal(proof);
			drained();
		}
		check(state(app) === "stopped", "App has restarted");
		aws("cloudformation", "delete-stack", ["--stack-name", current.id]);
		aws("cloudformation", "wait", [
			"stack-delete-complete",
			"--stack-name",
			current.id,
		]);
		print(
			"Deleted " +
				name +
				". The shared certificate and external buckets are preserved.",
		);
	}
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	run(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
