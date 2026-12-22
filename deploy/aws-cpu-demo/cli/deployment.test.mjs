import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isMap, isSeq, parse, parseDocument } from "yaml";
import { withArtifact } from "../artifacts.mjs";

const base = "deploy/aws-cpu-demo";
const read = (file) => readFileSync(`${base}/${file}`, "utf8");
const load = (file) => parse(read(file), { logLevel: "error" });
const { Resources: resources } = load("tenant-stack-ap-northeast-1.yaml");
const { Resources: edge } = load("shared-cert-us-east-1.yaml");
const app = resources.AppEc2.Properties;
const script = app.UserData["Fn::Base64"][0];
const envOf = (text) =>
	Object.fromEntries(
		text
			.trim()
			.split("\n")
			.map((line) => {
				const pos = line.indexOf("=");
				return [line.slice(0, pos), line.slice(pos + 1)];
			}),
	);

// Keep YAML tags for the graph walk. Ref/GetAtt/Sub and DependsOn introduce
// dependencies, but only through the selected branch of each If.
const template = (file) => parseDocument(read(file), { logLevel: "error" });
const tenant = template("tenant-stack-ap-northeast-1.yaml");
const shared = template("shared-cert-us-east-1.yaml");
const tenantValues = {
	DomainMode: "custom",
	TenantCode: "dev01",
	HostedZoneId: "Z123",
	EvalBaseDomain: "eval.example.org",
	WildcardCertificateArn: "arn:aws:acm:us-east-1:000000000000:certificate/abcd",
	WatchFolderLambdaEnabled: "true",
	EgressMode: "nat-instance",
	WebAclArn: "",
	IdleShutdownMinutes: "60",
};
const endpoint = "/bitovp/dev01/endpoint/public-base-url";
const endpointArn = `arn:aws:ssm:ap-northeast-1:000000000000:parameter${endpoint}`;
function render(doc, parameters) {
	const values = {
		"AWS::Region": "ap-northeast-1",
		"AWS::AccountId": "000000000000",
		"AWS::NoValue": undefined,
		"WatchForwarder.Arn": "arn:watch",
		"Distribution.DomainName": "d123.cloudfront.net",
		Alerts: "arn:sns",
		...parameters,
	};
	const resources = {};
	const visiting = new Set();
	function reference(name) {
		const id = name.split(".")[0];
		if (doc.get("Resources").has(id)) visit(id);
		else
			assert.ok(
				name.startsWith("AWS::") || doc.get("Parameters").has(name),
				`unknown reference ${name}`,
			);
		return Object.hasOwn(values, name) ? values[name] : name;
	}
	function condition(name) {
		const expression = doc.getIn(["Conditions", name]);
		assert.ok(expression, `unknown condition ${name}`);
		return evaluate(expression);
	}
	function evaluate(node) {
		switch (node.tag) {
			case "!Ref":
			case "!GetAtt":
				return reference(node.value);
			case "!Equals":
				return evaluate(node.items[0]) === evaluate(node.items[1]);
			case "!Not":
				return !evaluate(node.items[0]);
			case "!If":
				return evaluate(node.items[condition(node.items[0].value) ? 1 : 2]);
			case "!Sub": {
				const [text, overrides] = isSeq(node)
					? node.items.map(evaluate)
					: [node.value, {}];
				return text.replace(
					/\$\{([^}]+)\}/g,
					(_, key) => overrides[key] ?? reference(key),
				);
			}
			case "!Join":
			case "!Split":
			case "!Select":
			case undefined:
				break;
			default:
				assert.fail(`unhandled tag ${node.tag}`);
		}
		if (isMap(node))
			return Object.fromEntries(
				node.items
					.map(({ key, value }) => [key.value, evaluate(value)])
					.filter(([, value]) => value !== undefined),
			);
		if (isSeq(node))
			return node.items.map(evaluate).filter((item) => item !== undefined);
		return node.value;
	}
	function enabled(node) {
		return !node.has("Condition") || condition(node.get("Condition"));
	}
	function visit(id) {
		if (Object.hasOwn(resources, id)) return;
		const node = doc.getIn(["Resources", id]);
		assert.ok(node && enabled(node), `inactive resource ${id}`);
		assert.ok(!visiting.has(id), [...visiting, id].join(" -> "));
		visiting.add(id);
		if (node.has("DependsOn"))
			for (const dep of [evaluate(node.get("DependsOn", true))].flat())
				visit(dep);
		resources[id] = evaluate(node);
		visiting.delete(id);
	}
	for (const { value: rule } of doc.get("Rules").items) {
		if (
			evaluate(rule.get("RuleCondition")) &&
			!rule
				.get("Assertions")
				.items.every((entry) => evaluate(entry.get("Assert")))
		)
			return null;
	}
	for (const { key, value } of doc.get("Resources").items)
		if (enabled(value)) visit(key.value);
	const outputs = Object.fromEntries(
		doc
			.get("Outputs")
			.items.filter(({ value }) => enabled(value))
			.map(({ key, value }) => [key.value, evaluate(value.get("Value", true))]),
	);
	return { resources, outputs };
}

test("domain rules reject partial DNS parameters and an empty WAF-only stack", () => {
	for (const doc of [tenant, shared]) {
		assert.equal(doc.getIn(["Parameters", "DomainMode", "Default"]), "custom");
		assert.deepEqual(
			doc.getIn(["Parameters", "DomainMode", "AllowedValues"]).toJSON(),
			["custom", "cloudfront"],
		);
		for (const key of [
			"HostedZoneId",
			"EvalBaseDomain",
			...(doc === tenant ? ["WildcardCertificateArn"] : []),
		]) {
			const spec = doc.getIn(["Parameters", key]).toJSON();
			assert.equal(spec.Type, "String");
			assert.equal(spec.Default, "");
			const pattern = new RegExp(spec.AllowedPattern);
			assert.match("", pattern);
			assert.match(tenantValues[key], pattern);
			assert.doesNotMatch("invalid", pattern);
		}
		for (let bits = 0; bits < 16; bits++) {
			const custom = !!(bits & 1),
				zone = !!(bits & 2),
				domain = !!(bits & 4),
				third = !!(bits & 8);
			const params = {
				...tenantValues,
				DomainMode: custom ? "custom" : "cloudfront",
				HostedZoneId: zone ? tenantValues.HostedZoneId : "",
				EvalBaseDomain: domain ? tenantValues.EvalBaseDomain : "",
				WildcardCertificateArn: third
					? tenantValues.WildcardCertificateArn
					: "",
				AllowedUiCidrs: third ? "192.0.2.0/24" : "",
			};
			const result = render(doc, params);
			const valid =
				zone === custom &&
				domain === custom &&
				(doc === tenant ? third === custom : custom || third);
			assert.equal(!!result, valid, JSON.stringify(params));
			if (doc === shared && valid) {
				for (const id of ["Issuers", "Wildcard"])
					assert.equal(id in result.resources, custom);
				for (const id of [
					"HostedZoneId",
					"EvalBaseDomain",
					"WildcardCertificateArn",
				])
					assert.equal(id in result.outputs, custom);
				for (const id of ["AllowedAddresses", "EdgeFilter"])
					assert.equal(id in result.resources, third);
				assert.equal("WebAclArn" in result.outputs, third);
				assert.equal(result.outputs.DomainMode, params.DomainMode);
			}
		}
	}
});

test("all 16 domain, egress, watch and WAF graphs resolve without cycles or inactive edges", () => {
	for (let bits = 0; bits < 16; bits++) {
		const custom = !!(bits & 1),
			nat = !!(bits & 2),
			watch = !!(bits & 4),
			waf = !!(bits & 8);
		const params = {
			...tenantValues,
			...(!custom && {
				DomainMode: "cloudfront",
				HostedZoneId: "",
				EvalBaseDomain: "",
				WildcardCertificateArn: "",
			}),
			EgressMode: nat ? "nat-instance" : "nat-gateway",
			WatchFolderLambdaEnabled: String(watch),
			WebAclArn: waf ? "arn:waf" : "",
		};
		const { resources: r, outputs: o } = render(tenant, params);
		const config = r.Distribution.Properties.DistributionConfig;
		assert.equal("Nat" in r, nat);
		assert.equal("ManagedNat" in r, !nat);
		assert.equal("WatchForwarder" in r, watch);
		assert.equal(config.WebACLId, waf ? "arn:waf" : undefined);
		assert.equal("Alias" in r, custom);
		assert.deepEqual(
			config.Aliases,
			custom ? ["dev01.eval.example.org"] : undefined,
		);
		assert.deepEqual(
			config.ViewerCertificate,
			custom
				? {
						AcmCertificateArn: params.WildcardCertificateArn,
						MinimumProtocolVersion: "TLSv1.2_2021",
						SslSupportMethod: "sni-only",
					}
				: { CloudFrontDefaultCertificate: true },
		);
		assert.equal(o.DomainMode, params.DomainMode);
		assert.equal(o.DistributionDomainName, "d123.cloudfront.net");
		assert.equal(
			o.AppUrl,
			custom ? "https://dev01.eval.example.org" : "https://d123.cloudfront.net",
		);
		assert.equal(o.LauncherUrl, `${o.AppUrl}/_launcher`);
		assert.equal(
			o.HostBootstrapVersion,
			custom ? "ssm-only-v1" : "ssm-only-v2-cloudfront",
		);
		assert.equal("PublicBaseUrlParam" in r, !custom);
		if (!custom) assert.equal(r.PublicBaseUrlParam.Type, "AWS::SSM::Parameter");
		if (!custom)
			assert.deepEqual(r.PublicBaseUrlParam.Properties, {
				Name: endpoint,
				Type: "String",
				Value: o.AppUrl,
				Tags: { Project: "bitovp", Tenant: "dev01" },
			});
		for (const key of watch ? ["Launcher", "WatchForwarder"] : ["Launcher"]) {
			const env = r[key].Properties.Environment.Variables;
			assert.equal(env.PUBLIC_BASE_URL, custom ? o.AppUrl : "");
			assert.equal(env.PUBLIC_BASE_URL_PARAMETER, custom ? "" : endpoint);
		}
		for (const key of [
			"AppRole",
			"LauncherRole",
			...(watch ? ["WatchRole"] : []),
		]) {
			const statements = r[key].Properties.Policies[0].PolicyDocument.Statement;
			assert.deepEqual(
				statements.filter((item) =>
					String(item.Resource).includes("/endpoint/"),
				),
				custom
					? []
					: [
							{
								Effect: "Allow",
								Action: "ssm:GetParameter",
								Resource: endpointArn,
							},
						],
			);
		}
		const data = r.AppEc2.Properties.UserData["Fn::Base64"];
		if (custom) {
			// SHA-256 of fully substituted UserData at a1e3790d1 with the same inputs.
			assert.equal(
				createHash("sha256").update(data).digest("hex"),
				watch
					? "af044431c338952d0c945b1f7dfbc600bc449e318f77e01c40909007f6935b94"
					: "98fd41779484b94c17818bc5d88cf6c84c63acbc551b4e618461a1e7a713f829",
			);
		} else {
			assert.match(data, /^DOMAIN_MODE=cloudfront$/m);
			assert.doesNotMatch(data, /PUBLIC_BASE_URL=|PUBLIC_HOST=/);
		}
	}
});

test("a back-edge in a conditional Sub fails only in the selected branch", () => {
	const broken = tenant.clone();
	const url = broken.getIn([
		"Resources",
		"Launcher",
		"Properties",
		"Environment",
		"Variables",
		"PUBLIC_BASE_URL_PARAMETER",
	]);
	url.items[1] = broken.getIn(
		["Resources", "PublicBaseUrlParam", "Properties", "Value"],
		true,
	);
	assert.ok(render(broken, tenantValues));
	assert.throws(
		() =>
			render(broken, {
				...tenantValues,
				DomainMode: "cloudfront",
				HostedZoneId: "",
				EvalBaseDomain: "",
				WildcardCertificateArn: "",
			}),
		/Launcher -> Distribution -> LauncherUrl -> Launcher/,
	);
});

test("standard-domain CLI omits shared permissions and leaves endpoint management to CloudFormation", () => {
	const cli = read("cli/iam-policy.cloudfront.example.json");
	assert.doesNotMatch(
		cli,
		/route53:|us-east-1|bitovp-eval-shared|\/endpoint\//,
	);
	const role = JSON.parse(cli).Statement.find(
		(s) => s.Action === "iam:PassRole",
	);
	assert.deepEqual(role.Resource, [
		"arn:aws:iam::000000000000:role/bitovp-dev01-cfn",
	]);
	const cfn = JSON.parse(
		read("cli/iam-policy.cloudfront-endpoint-cfn.example.json"),
	);
	assert.deepEqual(cfn.Statement, [
		{
			Sid: "ManageCloudFrontPublicEndpoint",
			Effect: "Allow",
			Resource: endpointArn,
			Action: [
				"ssm:PutParameter",
				"ssm:GetParameters",
				"ssm:DeleteParameter",
				"ssm:AddTagsToResource",
				"ssm:RemoveTagsFromResource",
				"ssm:ListTagsForResource",
			],
		},
	]);
});

test("first boot produces separate private administrator, runtime and gateway files and preserves secrets", () => {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-first-boot-"));
	try {
		// Run only the local credential-generation segment with an in-memory origin response.
		const local = render(tenant, tenantValues)
			.resources.AppEc2.Properties.UserData["Fn::Base64"].split(
				"cd /opt/bitovp\n",
			)[1]
			.split("touch /var/lib/")[0];
		const boot = () =>
			execFileSync(
				"bash",
				[
					"-ec",
					`umask 077
retry() { printf '%s' '${"x".repeat(43)}'; }
${local}`,
				],
				{ cwd: dir },
			);
		boot();
		const get = (file) => {
			const path = join(dir, file);
			assert.equal(statSync(path).mode & 0o777, 0o600);
			return envOf(readFileSync(path, "utf8"));
		};
		const app = get(".env"),
			admin = get(".env.migrate"),
			gateway = get(".env.gateway");
		assert.equal(Buffer.from(app.MASTER_KEY, "base64").length, 32);
		assert.equal(Buffer.from(app.AUTH_SESSION_SECRET, "base64").length, 48);
		assert.equal(app.COMPOSE_PROFILES, "");
		assert.equal(app.AUTH_MODE, "users");
		assert.equal(app.INGRESS_MODE, "static");
		assert.equal(app.BITOVP_LOCAL_GPU_ENABLED, "false");
		assert.equal(
			app.BITOVP_AWS_WATCH_SYNC_SOCKET,
			"/run/bitovp-watch-route-sync/sync.sock",
		);
		assert.equal(app.PUBLIC_BASE_URL, "https://dev01.eval.example.org");
		assert.equal(new URL(app.DATABASE_URL).hostname, "127.0.0.1");
		assert.equal(new URL(app.COMPOSE_DATABASE_URL).hostname, "postgres");
		assert.equal(
			new URL(app.DATABASE_URL).username,
			admin.RUNTIME_DATABASE_ROLE,
		);
		assert.equal(
			new URL(app.DATABASE_URL).password,
			admin.RUNTIME_DATABASE_PASSWORD,
		);
		assert.equal(
			new URL(admin.MIGRATION_DATABASE_URL).password,
			admin.POSTGRES_PASSWORD,
		);
		assert.notEqual(admin.POSTGRES_PASSWORD, admin.RUNTIME_DATABASE_PASSWORD);
		assert.ok(!JSON.stringify(app).includes(admin.POSTGRES_PASSWORD));
		assert.deepEqual(gateway, { ORIGIN_VERIFY: "x".repeat(43) });
		boot();
		assert.deepEqual(get(".env"), app);
		assert.deepEqual(get(".env.migrate"), admin);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
test("regional stack isolates networking, token paths and the only public entry point", () => {
	for (const instance of [app, resources.Nat.Properties]) {
		assert.deepEqual(instance.MetadataOptions, {
			HttpTokens: "required",
			HttpPutResponseHopLimit: 1,
		});
		assert.equal(instance.BlockDeviceMappings[0].Ebs.Encrypted, true);
	}
	assert.equal(app.SubnetId, "Private");
	assert.equal(app.PrivateIpAddress, "10.72.1.10");
	assert.equal(app.InstanceInitiatedShutdownBehavior, "stop");
	assert.equal(resources.Nat.Properties.SourceDestCheck, false);
	assert.ok(
		!Object.values(resources).some((r) => r.Type === "AWS::S3::Bucket"),
	);
	assert.equal(
		resources.CloudFrontIngress.Properties.SourceSecurityGroupId,
		"CloudFrontGroup.SecurityGroupId",
	);
	assert.equal(
		resources.ReconcileNat.Properties.ScheduleExpression,
		"rate(15 minutes)",
	);
	assert.equal(
		resources.Nightly.Properties.ScheduleExpressionTimezone,
		"Asia/Tokyo",
	);
	const distribution = resources.Distribution.Properties.DistributionConfig;
	assert.deepEqual(
		distribution.CacheBehaviors.map((item) => item.PathPattern),
		["/_launcher", "/_launcher/*"],
	);
	assert.ok(
		distribution.CacheBehaviors.every(
			(item) =>
				item.OriginRequestPolicyId === "b689b0a8-53d0-40ab-baf2-68738e2966ac",
		),
	);
	assert.equal(
		distribution.DefaultCacheBehavior.OriginRequestPolicyId,
		"216adef6-5c7f-47e4-b989-5492eafa07d3",
	);
	assert.equal(
		distribution.Origins[0].OriginCustomHeaders[0].HeaderName,
		"x-bitovp-origin-verify",
	);
	assert.equal(resources.LauncherUrl.Properties.AuthType, "AWS_IAM");
	assert.equal(
		resources.CloudFrontInvokePermission.Properties.InvokedViaFunctionUrl,
		true,
	);
	assert.equal(
		resources.WatchFailureRouting.Properties.DestinationConfig.OnFailure
			.Destination,
		"WatchFailureQueue.Arn",
	);
	const rules = edge.EdgeFilter.Properties.Rules;
	assert.deepEqual(
		rules.map((r) => r.Priority),
		[10, 20, 30, 40, 50],
	);
	assert.deepEqual(
		rules[0].Statement.AndStatement.Statements.map(
			(s) => s.ByteMatchStatement.SearchString,
		),
		["POST", "/api/webhooks/"],
	);
	assert.deepEqual(
		rules[3].Statement.ManagedRuleGroupStatement.RuleActionOverrides,
		[{ Name: "SizeRestrictions_BODY", ActionToUse: { Count: {} } }],
	);
	const statements = (role) =>
		resources[role].Properties.Policies[0].PolicyDocument.Statement;
	assert.ok(
		statements("AppRole").some(
			(s) =>
				s.Effect === "Deny" &&
				/\/bitovp\/\$\{TenantCode\}\/\*$/.test(s.NotResource),
		),
	);
	for (const role of ["AppRole", "WatchRole", "LauncherRole", "BootstrapRole"])
		assert.ok(
			statements(role).some(
				(s) =>
					s.Condition?.StringEquals?.["kms:ViaService"] ===
					"ssm.ap-northeast-1.amazonaws.com",
			),
		);
	assert.doesNotMatch(
		JSON.stringify(statements("WatchRole")),
		/StartInstances|StopInstances|ssm:PutParameter/,
	);
	const watchReads = statements("WatchRole").filter((s) =>
		String(s.Action).includes("ssm:Get"),
	);
	assert.deepEqual(
		watchReads.map((s) => s.Action),
		["ssm:GetParametersByPath", "ssm:GetParameter"],
	);
	assert.ok(
		watchReads[0].Resource.every((r) => r.includes("/watch-routes/meta")),
	);
	assert.ok(
		watchReads[1].Resource.every((r) => r.endsWith("/watch-routes/token/*")),
	);
	assert.doesNotMatch(
		JSON.stringify(statements("AppRole")),
		/ec2messages|ec2:StopInstances/,
	);
});
test("Compose overlay keeps credentials separate, static ingress and one trusted proxy hop", () => {
	const overlay = load("docker-compose.aws.yml");
	const { web, worker, gateway, migrate } = overlay.services;
	for (const service of [web, worker]) {
		assert.equal(service.environment.INGRESS_MODE, "static");
		assert.equal(service.environment.BITOVP_LOCAL_GPU_ENABLED, "false");
		assert.match(service.environment.PUBLIC_BASE_URL, /PUBLIC_BASE_URL/);
	}
	assert.equal(web.environment.TRUSTED_PROXY_HOPS, "1");
	assert.equal(web.init, true);
	assert.equal(web.working_dir, "/app/apps/web");
	assert.deepEqual(web.command, [
		"node",
		"--import",
		"tsx",
		"runtime/ingress.ts",
	]);
	assert.equal(
		web.environment.TRUSTED_PROXY_CIDRS.split(",")[0],
		overlay.networks.default.ipam.config[0].subnet,
	);
	assert.ok(
		gateway.volumes.includes("/run/bitovp-gateway:/run/bitovp-gateway:ro"),
	);
	assert.ok(
		gateway.tmpfs.every((m) => m.includes("rw,noexec,nosuid,size=32m")),
	);
	// /var/run links to /run in Alpine. Mounting a tmpfs over the parent
	// hides both the host's drain marker and its activity directory.
	assert(!gateway.tmpfs.some((m) => /^\/(var\/)?run:/.test(m)));
	assert(gateway.tmpfs.some((m) => m.startsWith("/run/nginx:")));
	assert.ok(gateway.read_only);
	assert.match(
		migrate.command[2],
		/db:runtime:prepare[\s\S]+db:migrate:deploy/,
	);
	const conf = read("nginx/default.conf.template");
	assert.match(conf, /pid \/run\/nginx\/nginx\.pid;/);
	assert.match(conf, /server\s*\{[^}]*underscores_in_headers on;/);
	assert.match(conf, /proxy_set_header X-Forwarded-Proto https/);
	assert.match(
		conf,
		/location \^~ \/api\/webhooks\/ \{[^}]*client_max_body_size 2m;[^}]*proxy_request_buffering on;/,
	);
	assert.match(conf, /location = \/api\/activity \{[^}]*proxy_buffering off;/);
	assert.match(conf, /if \(-f \$drain_guard\) \{ return 503; \}/);
	assert.doesNotMatch(conf, /\$request_uri|\$http_authorization/);
	// Only an authenticated, explicit user-gesture receipt should keep the
	// instance awake. No API polling, SSE close, RSC, Webhook or failed login.
	assert.match(
		conf,
		/map "\$request_method:\$uri:\$http_x_bitovp_interaction:\$status" \$interactive \{\s*default 0;\s*"HEAD:\/api\/activity:1:204" 1;\s*\}/,
	);
	assert.equal(web.environment.BITOVP_AWS_IDLE_ACTIVITY, "true");
});
test("host units and commands resolve to installed files", () => {
	for (const unit of [
		"bitovp-compose.service",
		"idle-watchdog.service",
		"bitovp-watch-route-reconcile.service",
		"bitovp-watch-route-sync.service",
	]) {
		const contents = read(`host-scripts/${unit}`);
		for (const [, path] of contents.matchAll(
			/(?:^|\s|=)(?:\/opt\/bitovp\/)?(deploy\/aws-cpu-demo\/host-scripts\/[a-z-]+\.(?:mjs|sh))/gm,
		)) {
			assert.ok(statSync(path).isFile());
			if (path.endsWith(".sh")) assert.ok(statSync(path).mode & 0o111);
		}
	}
	assert.match(script, /ln -sf \/usr\/local\/bin\/node \/usr\/bin\/node/);
	for (const key of ["AppEc2", "Nat"]) {
		const data = resources[key].Properties.UserData["Fn::Base64"];
		const script = Array.isArray(data) ? data[0] : data;
		const result = spawnSync("bash", ["-n"], {
			input: script,
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
	}
});
test("Lambda ZIP preserves import paths and excludes worktree secrets", async () => {
	await withArtifact("dev01", null, ({ file, key }) => {
		assert.match(key, /^bitovp\/dev01\/[0-9a-f]{64}\.zip$/);
		const files = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" })
			.trim()
			.split("\n");
		assert.ok(files.includes("tools/s3-watch-folder/index.mjs"));
		assert.ok(files.includes(`${base}/launcher/launcher.html`));
		assert.ok(files.includes(`${base}/lambda-client.mjs`));
		for (const role of ["WatchForwarder", "Bootstrap", "Launcher"])
			assert.ok(
				files.includes(
					resources[role].Properties.Handler.replace(/\.handler$/, ".mjs"),
				),
			);
		assert.ok(
			!files.some(
				(name) => name.includes(".env") || name.includes("node_modules"),
			),
		);
	});
});

test("NAT signals readiness only after low-memory installation and verified forwarding", () => {
	const { Properties, CreationPolicy } = resources.Nat;
	assert.deepEqual(CreationPolicy?.ResourceSignal, {
		Count: 1,
		Timeout: "PT15M",
	});
	assert.equal(resources.PrivateRoute.Properties.InstanceId[1], "Nat");
	const boot = Properties.UserData["Fn::Base64"]
		.replace(/\$\{AWS::StackName\}/g, "test-stack")
		.replace(/\$\{AWS::Region\}/g, "ap-northeast-1")
		.replaceAll("/opt/aws/bin/cfn-signal", "notify")
		.replaceAll("/etc/sysconfig/nftables.conf", "nft.conf")
		.replaceAll("/etc/sysctl.d/99-nat.conf", "forward.conf")
		.replaceAll("/var/tmp/", "./");
	for (const scenario of [
		"success",
		"oom",
		"inactive",
		"forwarding-off",
		"ssh-active",
		"missing-rule",
	]) {
		const dir = mkdtempSync(join(tmpdir(), "bitovp-nat-"));
		try {
			const result = spawnSync(
				"bash",
				[
					"-c",
					`
notify() {
  echo "notify $*"
  if [[ -e active || -e "$swap" ]]; then echo early-signal; fi
}
dd() { :; }
mkswap() { :; }
swapon() { touch active; }
swapoff() { rm active; }
dnf() {
  test -f active || return 1
  [[ "$*" == *nftables* ]] || return 1
  [[ "$scenario" != oom ]] || return 137
}
sysctl() {
  if [[ "$1" == "-n" && "$scenario" == forwarding-off ]]; then echo 0; else echo 1; fi
}
systemctl() {
  [[ "$1" != mask || ( "$*" == "mask --now sshd.service" && "$scenario" != ssh-active ) ]] || return 1
  [[ "$1" != is-active || "$scenario" != inactive ]]
}
nft() { if [[ "$scenario" != missing-rule ]]; then cat nft.conf; fi; }
${boot}`,
				],
				{
					cwd: dir,
					encoding: "utf8",
					env: { PATH: "/bin:/usr/bin", scenario },
				},
			);
			const ok = scenario === "success";
			assert.equal(
				result.status === 0,
				ok,
				[scenario, result.stdout, result.stderr].join(" "),
			);
			assert.doesNotMatch(result.stdout, /early-signal/);
			assert.equal(result.stdout.match(/^notify /gm)?.length, 1, result.stdout);
			assert.match(result.stdout, ok ? /notify -e 0 / : /notify -e [1-9]\d* /);
			assert.match(
				result.stdout,
				/--stack test-stack --resource Nat --region ap-northeast-1/,
			);
			assert.throws(() => statSync(join(dir, "active")), { code: "ENOENT" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("both source releases include the Web option catalog and its license", async () => {
	const catalog = "native/nvenc-experiments/catalog";
	for (const args of [["--local"], ["--branch", "HEAD"]]) {
		await withArtifact("dev01", args, ({ file }) => {
			const files = execFileSync("tar", ["-tzf", file], {
				encoding: "utf8",
			}).split("\n");
			for (const name of ["sdk-13.0.json", "LICENSE.nvEncodeAPI.txt"]) {
				const path = `${catalog}/${name}`;
				assert.ok(files.includes(path), `${args[0]} missing ${path}`);
				const expected =
					args[0] === "--local"
						? readFileSync(path)
						: execFileSync("git", ["show", `HEAD:${path}`]);
				assert.deepEqual(execFileSync("tar", ["-xOzf", file, path]), expected);
			}
			assert.ok(!files.includes(`${catalog}/sdk-probe.cpp`));
		});
	}
});

test("SSM administration leaves no SSH service or Ubuntu socket enabled", () => {
	assert.match(
		script,
		/snap start --enable amazon-ssm-agent\s+(?:#.*\s+)?systemctl mask --now ssh\.socket ssh\.service/,
	);
	assert.match(
		resources.Nat.Properties.UserData["Fn::Base64"],
		/systemctl mask --now sshd\.service/,
	);
});

test("pinned setup Lambda ZIP ignores a different checkout, including uncommitted code", async () => {
	const temp = mkdtempSync(join(tmpdir(), "bitovp-source-"));
	try {
		const original = process.cwd();
		const git = (...args) =>
			execFileSync("git", args, { cwd: temp, encoding: "utf8" }).trim();
		git("init", "-q");
		const files = [
			...[
				"launcher/index.mjs",
				"launcher/launcher.html",
				"watch-forwarder/index.mjs",
				"bootstrap/index.mjs",
				"lambda-client.mjs",
			].map((file) => `${base}/${file}`),
			"tools/s3-watch-folder/index.mjs",
		];
		for (const file of files) {
			mkdirSync(dirname(join(temp, file)), { recursive: true });
			writeFileSync(join(temp, file), "first");
		}
		git("add", ".");
		git(
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@example.org",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"fixture",
		);
		const ref = git("rev-parse", "HEAD");
		writeFileSync(join(temp, files[0]), "uncommitted");
		try {
			process.chdir(temp);
			await withArtifact(
				"dev01",
				null,
				({ file }) => {
					assert.equal(
						execFileSync("unzip", ["-p", file, files[0]], { encoding: "utf8" }),
						"first",
					);
				},
				ref,
			);
		} finally {
			process.chdir(original);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
