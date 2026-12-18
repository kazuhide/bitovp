import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import {
	publicUrl,
	stableShared,
	stackMode,
	validateWebAcl,
} from "./domain.mjs";

const region = "ap-northeast-1";
const edge = "us-east-1";
const dnsName = (name) => name.toLowerCase().replace(/\.$/, "");
const within = (name, zone) => name === zone || name.endsWith(`.${zone}`);
const zoneId = (id) => id.replace(/^\/hostedzone\//, "");
const blockAdvice =
	"配布用バケットで S3 Block Public Access の4項目をすべて有効にしてください。";
const blockSettings = [
	"BlockPublicAcls",
	"IgnorePublicAcls",
	"BlockPublicPolicy",
	"RestrictPublicBuckets",
];

function installed(name) {
	return (process.env.PATH ?? "").split(delimiter).some((dir) => {
		try {
			const path = join(dir || ".", name);
			accessSync(path, constants.X_OK);
			return statSync(path).isFile();
		} catch {
			return false;
		}
	});
}

export function publicZone(aws, hostedZoneId, evalBaseDomain) {
	const id = zoneId(hostedZoneId);
	const { HostedZone: zone } = aws(
		"route53",
		"get-hosted-zone",
		["--id", id],
		edge,
	);
	if (zoneId(zone.Id) !== id || zone.Config?.PrivateZone !== false) {
		return [
			zone.Config?.PrivateZone === true ? "error" : "unknown",
			"指定した Route 53 公開ホストゾーンを確認してください。",
		];
	}
	const base = dnsName(zone.Name);
	if (!within(evalBaseDomain, base))
		return [
			"error",
			`${evalBaseDomain} を管理する公開ホストゾーンを指定してください。`,
		];
	return ["ok", base];
}
// The CLI has already verified STS and looked up the applicable stacks. Only an explicitly absent tenant needs additional network capacity.
export function preflight({
	aws,
	account,
	tenant,
	hostedZoneId,
	evalBaseDomain,
	artifactBucket,
	current,
	shared,
	selectZone,
	preferredZone,
	mode = "custom",
	allowedUiCidrs,
	hasCommand = installed,
}) {
	const standard = mode === "cloudfront";
	const host = `${tenant}.${evalBaseDomain}`;
	const target = {
		account,
		tenant,
		region,
		edge,
		hostedZoneId,
		evalBaseDomain,
		artifactBucket,
		url: standard
			? (current?.output.AppUrl ?? "https://<自動発行>.cloudfront.net")
			: `https://${host}`,
	};
	const checks = [];
	const add = (name, status, message) => checks.push({ name, status, message });
	function inspect(name, hint, inspectTarget) {
		try {
			const [status, message] = inspectTarget();
			add(name, status, message);
		} catch (error) {
			// Do not echo AWS stderr (profile information or unrelated resources).
			if (
				name === "s3" &&
				error?.awsCode === "NoSuchPublicAccessBlockConfiguration"
			)
				return add(name, "error", blockAdvice);
			const code = /^[a-zA-Z0-9_.-]+$/.test(error?.awsCode ?? "")
				? ` (${error.awsCode})`
				: "";
			add(name, "unknown", `確認できません${code}。${hint}`);
		}
	}

	const missing = ["git", "zip", "tar"].filter((cmd) => !hasCommand(cmd));
	if (Number(process.versions.node.split(".")[0]) < 24)
		missing.unshift("Node.js 24+");
	add(
		"local",
		missing.length ? "error" : "ok",
		missing.length
			? `次を導入してください。 ${missing.join(", ")}`
			: "Node.js、Git、zip、tar を確認しました。",
	);

	for (const [name, stack] of [
		["shared-stack", shared],
		["tenant-stack", current],
	]) {
		if (standard && name === "shared-stack" && !allowedUiCidrs) {
			add(name, "skip", "WAF を使わないため、共有スタックは不要です。");
			continue;
		}
		if (!stack) {
			add(
				name,
				"ok",
				standard && name === "shared-stack"
					? "新規作成（WAF 専用共有スタック）"
					: "新規作成",
			);
			continue;
		}
		inspect(
			name,
			"CloudFormation のパラメータと出力を確認してください。",
			() => {
				const { params, output } = stack;
				const actual = stackMode(params, output);
				if (standard && name === "shared-stack") {
					if (
						!stableShared(stack) ||
						params.AllowedUiCidrs !== allowedUiCidrs ||
						!output.WebAclArn
					)
						return [
							"error",
							"共有スタックの状態と WAF の許可 IP を確認してください。",
						];
					validateWebAcl(output.WebAclArn, account);
					return ["ok", "既存の共有 WAF を使用します。"];
				}
				if (!standard && actual === "cloudfront" && name === "shared-stack")
					return [
						"error",
						"共有スタックには WAF のみがあります。stack-shared で独自ドメインの証明書を追加してください。",
					];
				if (standard && actual === mode) publicUrl(tenant, stack);
				if (
					actual !== mode ||
					(!standard &&
						(zoneId(params.HostedZoneId) !== zoneId(hostedZoneId) ||
							dnsName(params.EvalBaseDomain) !== evalBaseDomain)) ||
					(name === "tenant-stack" &&
						(output.TenantCode !== tenant ||
							(output.WatchForwarderLambdaArn &&
								output.ArtifactBucket !== artifactBucket)))
				)
					return [
						"error",
						"既存スタックの設定と異なります。配備先と既存の出力値を照合してください。",
					];
				if (
					name === "tenant-stack"
						? !output.AppInstanceId
						: !output.WildcardCertificateArn
				)
					return [
						"unknown",
						"既存スタックの完了状態と出力を確認してください。",
					];
				return ["ok", "既存スタックを使用します。"];
			},
		);
	}

	if (standard)
		add(
			"dns",
			"skip",
			"CloudFront 標準ドメインのため Route 53 の確認を省略します。",
		);
	else
		inspect(
			"dns",
			"Route 53 のゾーン ID とレコード参照権限を確認してください。",
			() => {
				const [status, base] = publicZone(aws, hostedZoneId, evalBaseDomain);
				if (status !== "ok") return [status, base];
				const id = zoneId(hostedZoneId);
				// Let the CLI paginate. Avoid returning unrelated DNS values.
				const records = aws(
					"route53",
					"list-resource-record-sets",
					[
						"--hosted-zone-id",
						id,
						"--query",
						"{ResourceRecordSets:ResourceRecordSets[].{Name:Name,Type:Type},NextToken:NextToken}",
					],
					edge,
				);
				if (
					records.NextToken ||
					records.IsTruncated ||
					!Array.isArray(records.ResourceRecordSets)
				)
					return [
						"unknown",
						"Route 53 のレコードを最後まで取得できませんでした。",
					];
				const conflicts = [];
				for (const record of records.ResourceRecordSets) {
					const name = dnsName(record.Name);
					const type = record.Type.toUpperCase();
					if (!name || !type)
						return [
							"unknown",
							"Route 53 のレコードの名前と種類を確認できません。",
						];
					if (
						(type === "NS" && name !== base && within(host, name)) ||
						(name === evalBaseDomain &&
							(type === "CNAME" || (!shared && type === "CAA"))) ||
						(name === host &&
							(type === "CNAME" ||
								type === "AAAA" ||
								(!current && type === "A")))
					)
						conflicts.push(`${name} (${type})`);
				}
				return conflicts.length
					? [
							"error",
							`既存の DNS 設定があります。委任先のゾーンまたは別の名前を選んでください。 ${conflicts.join(", ")}`,
						]
					: ["ok", `公開ゾーン ${base} 内に明らかな競合はありません。`];
			},
		);

	inspect(
		"s3",
		"配布用バケットの名前、所有アカウント、参照権限を確認してください。",
		() => {
			const args = [
				"--bucket",
				artifactBucket,
				"--expected-bucket-owner",
				account,
			];
			const { LocationConstraint: location } = aws(
				"s3api",
				"get-bucket-location",
				args,
				region,
			);
			if (location === undefined)
				return ["unknown", "配布用バケットのリージョンを確認できません。"];
			if (location !== region)
				return ["error", "東京リージョンの配布用バケットを指定してください。"];
			const { PublicAccessBlockConfiguration: block } = aws(
				"s3api",
				"get-public-access-block",
				args,
				region,
			);
			if (!blockSettings.every((key) => typeof block?.[key] === "boolean"))
				return ["unknown", "S3 Block Public Access の4項目を確認できません。"];
			if (!blockSettings.every((key) => block[key]))
				return ["error", blockAdvice];
			return ["ok", "同一アカウント、東京、Block Public Access 全項目有効"];
		},
	);

	let zone;
	inspect(
		"availability-zone",
		"東京のアベイラビリティーゾーンの参照権限を確認してください。",
		() => {
			const { AvailabilityZones: zones } = aws(
				"ec2",
				"describe-availability-zones",
				[],
				region,
			);
			if (
				!Array.isArray(zones) ||
				!zones.length ||
				!zones.some((z) => z.ZoneId && z.ZoneName)
			)
				return ["unknown", "東京のゾーン情報を確認できません。"];
			if (
				preferredZone &&
				current &&
				preferredZone !== current.params.AvailabilityZone
			)
				return [
					"error",
					"既存テナントと同じ AVAILABILITY_ZONE を指定してください。",
				];
			try {
				zone = selectZone(
					zones,
					preferredZone ?? current?.params.AvailabilityZone,
				);
				if (!zone) return ["unknown", "配備可能なゾーンを確認できません。"];
				return ["ok", zone];
			} catch {
				return [
					"error",
					"apne1-az3 以外で利用可能な東京のゾーンを指定してください。",
				];
			}
		},
	);

	for (const [name, label, code, action, key] of [
		["vpc", "VPC", "L-F678F1CE", "describe-vpcs", "Vpcs"],
		[
			"igw",
			"インターネットゲートウェイ",
			"L-A4707A72",
			"describe-internet-gateways",
			"InternetGateways",
		],
	]) {
		if (current) {
			add(name, "skip", "既存テナントの更新では追加枠は不要です。");
			continue;
		}
		inspect(
			name,
			`東京の Service Quotas (${code}) と EC2 の参照権限を確認してください。`,
			() => {
				const { Quota: quota } = aws(
					"service-quotas",
					"get-service-quota",
					["--service-code", "vpc", "--quota-code", code],
					region,
				);
				const inventory = aws("ec2", action, [], region);
				if (
					!Number.isSafeInteger(quota?.Value) ||
					quota.Value < 0 ||
					quota.QuotaCode !== code ||
					inventory.NextToken ||
					!Array.isArray(inventory[key]) ||
					inventory[key].some(
						(item) =>
							typeof item?.OwnerId !== "string" ||
							!/^\d{12}$/.test(item.OwnerId),
					)
				)
					return [
						"unknown",
						`${label} の上限または使用数を確認できません。東京の Service Quotas (${code}) と EC2 を確認してください。`,
					];
				const used = inventory[key].filter(
					(item) => item.OwnerId === account,
				).length;
				const usage = `${label} 使用数 ${used} / 上限 ${quota.Value}`;
				return used < quota.Value
					? ["ok", usage]
					: [
							"error",
							`${usage}。東京の Service Quotas (${code}) で ${used + 1} 以上への引き上げを申請するか、空き枠のあるアカウントを選んでください。既存リソースの削除は不要です。`,
						];
			},
		);
	}
	return {
		ok: checks.every((c) => ["ok", "skip"].includes(c.status)),
		target,
		checks,
		zone,
	};
}
