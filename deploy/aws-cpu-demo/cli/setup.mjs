import { isIPv4 } from "node:net";
import { commitFor } from "../artifacts.mjs";
import { preflight } from "./preflight.mjs";

const region = "ap-northeast-1",
	edge = "us-east-1";

function check(ok, message) {
	if (!ok) throw new Error(message);
}

// Never turn a concurrent creation into an update, even if both administrators
// observed an absent stack during their read-only checks.
export function createStack(
	aws,
	{ name, target, template, role, params, tenant },
) {
	const result = aws(
		"cloudformation",
		"create-stack",
		[
			"--stack-name",
			name,
			"--template-body",
			template,
			"--capabilities",
			"CAPABILITY_IAM",
			...(role ? ["--role-arn", role] : []),
			"--tags",
			"Key=Project,Value=bitovp",
			`Key=Tenant,Value=${target === edge ? "shared" : tenant}`,
			"--parameters",
			JSON.stringify(
				Object.entries(params).map(([ParameterKey, ParameterValue]) => ({
					ParameterKey,
					ParameterValue,
				})),
			),
		],
		target,
	);
	check(result.StackId, "CloudFormation did not return a stack ID");
	aws(
		"cloudformation",
		"wait",
		["stack-create-complete", "--stack-name", result.StackId],
		target,
	);
	return result.StackId;
}

export async function setup({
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
	run,
	head = () => commitFor("HEAD"),
}) {
	const resume = options[0] === "--resume" && options.length === 4;
	check(
		!options.length ||
			(options.length === 1 && options[0] === "--apply") ||
			resume,
		`scripts/aws-demo.sh setup ${tenant} [--apply | --resume STACK_ARN APP_INSTANCE COMMIT]`,
	);
	const apply = options.length === 1;
	// Keep this guided path consistent with the displayed topology and price
	// model. Advanced overrides remain available through stack-deploy.
	for (const [key, value] of Object.entries({
		INSTANCE_TYPE: "t4g.xlarge",
		EGRESS_MODE: "nat-instance",
		ROTATE_SECRETS_VERSION: "1",
		IDLE_SHUTDOWN_MINUTES: "60",
		NIGHTLY_STOP_CRON_JST: "cron(0 22 * * ? *)",
		WATCH_FOLDER_LAMBDA_ENABLED: "true",
	})) {
		check(
			env[key] === undefined || env[key] === value,
			`${key} を解除してください。標準構成を変更する場合は stack-deploy を使用してください。`,
		);
	}
	const account = aws("sts", "get-caller-identity").Account;
	check(/^\d{12}$/.test(account), "AWS アカウントを確認できません。");
	if (apply || resume || env.EXPECTED_AWS_ACCOUNT_ID !== undefined)
		check(
			required("EXPECTED_AWS_ACCOUNT_ID") === account,
			"AWS アカウントが異なります。AWS_PROFILE を確認してください。",
		);
	const hostedZoneId = required("HOSTED_ZONE_ID").replace(
		/^\/hostedzone\//,
		"",
	);
	check(
		/^Z[A-Z0-9]+$/.test(hostedZoneId),
		"HOSTED_ZONE_ID を確認してください。",
	);
	const evalBaseDomain = required("EVAL_BASE_DOMAIN");
	check(
		/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
			evalBaseDomain,
		) && `${tenant}.${evalBaseDomain}`.length <= 253,
		"EVAL_BASE_DOMAIN には小文字のドメイン名を指定してください。",
	);
	const artifactBucket = bucketName(required("ARTIFACT_BUCKET"));
	// Both paths bind SSM and the release to the same reviewed identity.
	// Recovery must never create or update CloudFormation resources.
	async function install(context, stackId, app, revision) {
		await run(["deploy", tenant, "--branch", revision], {
			...context,
			BITOVP_SETUP_STACK_ID: stackId,
			BITOVP_SETUP_INSTANCE: app,
		});
		const url = `https://${tenant}.${evalBaseDomain}`;
		print(`初期管理者の登録  ${url}/setup`);
		print(
			`登録画面を開いてから scripts/aws-demo.sh setup-code ${tenant} を実行してください。`,
		);
		print(`利用者の起動画面  ${url}/_launcher`);
	}
	if (resume) {
		const [, stackId, app, revision] = options;
		check(
			stackId.startsWith(
				`arn:aws:cloudformation:${region}:${account}:stack/${name}/`,
			) &&
				/^[a-f0-9-]{36}$/.test(stackId.split("/").at(-1)) &&
				/^i-[a-f0-9]+$/.test(app),
			"Deployment target mismatch.",
		);
		check(
			/^[a-f0-9]{40}$/.test(revision) && commitFor(revision) === revision,
			"Specify the original 40-character commit ID.",
		);
		return install(env, stackId, app, revision);
	}
	if (env.ALLOWED_UI_CIDRS)
		check(
			env.ALLOWED_UI_CIDRS.split(",").every((value) => {
				const parts = value.split("/");
				return (
					parts.length === 2 &&
					isIPv4(parts[0]) &&
					/^([1-9]|[12][0-9]|3[0-2])$/.test(parts[1])
				);
			}),
			"ALLOWED_UI_CIDRS には IPv4 の範囲を空白なしで指定してください（例 192.0.2.1/32）。",
		);
	check(
		/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(required("ALERT_EMAIL")),
		"通知メールの宛先を確認してください。",
	);
	const shared = stack(sharedName, edge, true);
	const current = stack(name, region, true);
	const report = preflight({
		aws,
		account,
		tenant,
		hostedZoneId,
		evalBaseDomain,
		artifactBucket,
		current,
		shared,
		selectZone,
		preferredZone: env.AVAILABILITY_ZONE,
	});
	print(
		`AWS ${account} / ${region} / ${report.target.url} / s3://${artifactBucket}`,
	);
	for (const item of report.checks)
		print(`[${item.status}] ${item.name}  ${item.message}`);
	check(
		report.ok,
		"事前確認で問題が見つかりました。AWS のリソースは変更していません。",
	);
	check(
		!current,
		"この環境は既にあります。scripts/aws-demo.sh status " +
			tenant +
			" で確認してください。",
	);
	if (shared) {
		check(
			shared.id &&
				[
					"CREATE_COMPLETE",
					"UPDATE_COMPLETE",
					"UPDATE_ROLLBACK_COMPLETE",
				].includes(shared.status),
			"共有スタックの作成または更新が完了してから再実行してください。",
		);
		check(
			shared.output.HostedZoneId === hostedZoneId &&
				shared.output.EvalBaseDomain === evalBaseDomain,
			"共有スタックの DNS 設定を確認してください。",
		);
		if (env.ALLOWED_UI_CIDRS !== undefined)
			check(
				env.ALLOWED_UI_CIDRS === (shared.params.AllowedUiCidrs ?? ""),
				"共有スタックの許可 IP と一致しません。既存の設定は変更しません。",
			);
	}
	const waf = shared ? !!shared.output.WebAclArn : !!env.ALLOWED_UI_CIDRS;
	const revision = head();
	check(/^[a-f0-9]{40}$/.test(revision), "Git の HEAD を確認できません。");
	print(`アプリの配備元  ${revision}`);
	print(
		"EC2  t4g.xlarge / nat-instance  自動停止  60 分 / 毎日 22 時（日本時間）  Watch Folder  有効",
	);
	print(
		waf
			? "WAF で利用元の IP を制限します。"
			: "WAF の IP 制限はありません。ログイン画面はインターネットに公開されます。",
	);
	if (!apply) {
		print(
			`作成する場合は配備先を確認し、EXPECTED_AWS_ACCOUNT_ID=${account} scripts/aws-demo.sh setup ${tenant} --apply を実行してください。料金が発生します。`,
		);
		return;
	}
	const context = {
		...env,
		HOSTED_ZONE_ID: hostedZoneId,
		AVAILABILITY_ZONE: report.zone,
		ALLOWED_UI_CIDRS:
			(shared ? shared.params.AllowedUiCidrs : env.ALLOWED_UI_CIDRS) ?? "",
		BITOVP_SETUP_SHARED_ID: shared?.id,
		BITOVP_SETUP_REVISION: revision,
	};
	if (!shared) {
		print(
			`1/3 共有証明書と DNS を作成します。CloudFormation  ${sharedName} (${edge})`,
		);
		context.BITOVP_SETUP_SHARED_ID = await run(["stack-shared"], context);
	} else print("1/3 既存の共有証明書を使用します。");
	print(
		`2/3 評価用のネットワーク、EC2、CloudFront を作成します。CloudFormation  ${name} (${region})`,
	);
	const created = await run(["stack-deploy", tenant], context);
	print(
		`初回配備の復旧用  ${created.id}  ${created.output.AppInstanceId}  ${revision}`,
	);
	print(
		"3/3 Git の HEAD からアプリをビルドして起動します。初回は時間がかかります。",
	);
	return install(context, created.id, created.output.AppInstanceId, revision);
}
