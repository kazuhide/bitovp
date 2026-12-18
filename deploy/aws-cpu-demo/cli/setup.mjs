import { commitFor } from "../artifacts.mjs";
import {
	publicUrl,
	resolveDomainConfig,
	stableShared,
	validateCidrs,
} from "./domain.mjs";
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
	const index = options.indexOf("--domain-mode");
	const selected = index < 0 ? undefined : options[index + 1];
	if (index >= 0) {
		check(
			selected && options.lastIndexOf("--domain-mode") === index,
			"Specify --domain-mode once",
		);
		options = options.toSpliced(index, 2);
	}
	check(
		env.USE_SHARED_WAF === undefined && env.WEB_ACL_ARN === undefined,
		"setup では USE_SHARED_WAF と WEB_ACL_ARN を解除してください。WAF を使う場合は ALLOWED_UI_CIDRS を指定してください。",
	);
	const resume = options[0] === "--resume" && options.length === 4;
	check(
		!options.length ||
			(options.length === 1 && options[0] === "--apply") ||
			resume,
		`scripts/aws-demo.sh setup ${tenant} [--domain-mode cloudfront|custom] [--apply | --resume STACK_ARN APP_INSTANCE COMMIT]`,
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
	const { mode, hostedZoneId, evalBaseDomain } = resolveDomainConfig(
		env,
		tenant,
		selected,
	);
	const standard = mode === "cloudfront";
	const needsShared = !standard || Boolean(env.ALLOWED_UI_CIDRS);
	const resolved = {
		...env,
		DOMAIN_MODE: mode,
		HOSTED_ZONE_ID: hostedZoneId,
		EVAL_BASE_DOMAIN: evalBaseDomain,
	};
	const invocation = `scripts/aws-demo.sh setup ${tenant} --domain-mode ${mode}`;
	const artifactBucket = bucketName(required("ARTIFACT_BUCKET"));
	// Both paths bind SSM and the release to the same reviewed identity.
	// Recovery must never create or update CloudFormation resources.
	async function install(context, stackId, app, revision, snapshot) {
		const url = standard
			? publicUrl(tenant, snapshot)
			: `https://${tenant}.${evalBaseDomain}`;
		await run(["deploy", tenant, "--branch", revision], {
			...context,
			BITOVP_SETUP_STACK_ID: stackId,
			BITOVP_SETUP_DOMAIN_MODE: mode,
			BITOVP_SETUP_APP_URL: url,
			BITOVP_SETUP_INSTANCE: app,
		});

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
		return install(
			resolved,
			stackId,
			app,
			revision,
			standard ? stack(name, region) : undefined,
		);
	}
	validateCidrs(env.ALLOWED_UI_CIDRS);
	check(
		/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(required("ALERT_EMAIL")),
		"通知メールの宛先を確認してください。",
	);
	const shared = needsShared ? stack(sharedName, edge, true) : undefined;
	const current = stack(name, region, true);
	const report = preflight({
		mode,
		allowedUiCidrs: env.ALLOWED_UI_CIDRS,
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
	print(
		standard
			? "CloudFront 標準ドメインを使用します。独自ドメインと Route 53 は不要です。TLS 1.2 以上に限定できません。削除して作り直すと URL が変わります。"
			: "独自ドメインを使用します。最低 TLS バージョンは 1.2 です（TLSv1.2_2021）。",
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
			stableShared(shared),
			"共有スタックの作成または更新が完了してから再実行してください。",
		);
		if (!standard)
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
			`作成する場合は配備先を確認し、EXPECTED_AWS_ACCOUNT_ID=${account} ${invocation} --apply を実行してください。料金が発生します。`,
		);
		return;
	}
	const context = {
		...resolved,
		AVAILABILITY_ZONE: report.zone,
		ALLOWED_UI_CIDRS:
			(shared ? shared.params.AllowedUiCidrs : env.ALLOWED_UI_CIDRS) ?? "",
		BITOVP_SETUP_SHARED_ID: shared?.id,
		BITOVP_SETUP_REVISION: revision,
	};
	if (needsShared && !shared) {
		print(
			`1/3 ${standard ? "共有 WAF" : "共有証明書と DNS"}を作成します。CloudFormation  ${sharedName} (${edge})`,
		);
		context.BITOVP_SETUP_SHARED_ID = await run(["stack-shared"], context);
	} else if (shared)
		print(
			standard
				? "1/3 既存の共有 WAF を使用します。"
				: "1/3 既存の共有証明書を使用します。",
		);
	print(
		`${needsShared ? "2/3" : "1/2"} 評価用のネットワーク、EC2、CloudFront を作成します。CloudFormation  ${name} (${region})`,
	);
	const created = await run(["stack-deploy", tenant], context);
	print(
		`初回配備の復旧用  ${invocation} --resume ${created.id}  ${created.output.AppInstanceId}  ${revision}`,
	);
	print(
		`${needsShared ? "3/3" : "2/2"} Git の HEAD からアプリをビルドして起動します。初回は時間がかかります。`,
	);
	return install(
		context,
		created.id,
		created.output.AppInstanceId,
		revision,
		created,
	);
}
