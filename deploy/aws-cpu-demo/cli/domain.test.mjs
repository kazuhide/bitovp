import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { run } from "../cli.mjs";
import {
	expectedAppUrl,
	resolveDomainConfig,
	tenantDomain,
} from "./domain.mjs";

const tenant = "dev01";
const domain = "eval.example.org";
const dns = { HOSTED_ZONE_ID: "/hostedzone/Z123", EVAL_BASE_DOMAIN: domain };
const account = "000000000000";
const standard = { DOMAIN_MODE: "cloudfront" };
const cidr = "192.0.2.0/24";
const webAcl =
	"arn:aws:wafv2:us-east-1:000000000000:global/webacl/edge/00000000-0000-0000-0000-000000000001";
const existing = {
	params: { DomainMode: "cloudfront", WebAclArn: webAcl },
	output: { DomainMode: "cloudfront" },
};
const old = {
	id: "shared",
	status: "CREATE_COMPLETE",
	params: { AllowedUiCidrs: cidr },
	output: {
		HostedZoneId: "Z123",
		EvalBaseDomain: domain,
		WildcardCertificateArn: "arn:acm",
		WebAclArn: webAcl,
	},
};
const wafOnly = {
	...old,
	params: { ...old.params, DomainMode: "cloudfront" },
	output: { DomainMode: "cloudfront", WebAclArn: webAcl },
};

test("new deployments require an explicit standard domain or both DNS inputs", () => {
	for (const mode of [undefined, "custom", "cloudfront", "typo", ""]) {
		for (const zone of [undefined, dns.HOSTED_ZONE_ID])
			for (const base of [undefined, domain]) {
				const resolve = () =>
					resolveDomainConfig(
						{ DOMAIN_MODE: mode, HOSTED_ZONE_ID: zone, EVAL_BASE_DOMAIN: base },
						tenant,
					);
				if ((mode === "custom" || mode === undefined) && zone && base)
					assert.deepEqual(resolve(), {
						mode: "custom",
						hostedZoneId: "Z123",
						evalBaseDomain: domain,
					});
				else if (mode === "cloudfront" && !zone && !base)
					assert.equal(resolve().mode, "cloudfront");
				else assert.throws(resolve);
			}
	}
	assert.throws(() => resolveDomainConfig(standard, tenant, "custom"));
	assert.throws(() =>
		resolveDomainConfig(
			{ ...dns, EVAL_BASE_DOMAIN: "a..b.example.org" },
			tenant,
		),
	);
});
test("PBT only the exact, single-label CloudFront hostname can be an endpoint", () => {
	const params = {
		DomainMode: "cloudfront",
		HostedZoneId: "",
		EvalBaseDomain: "",
	};
	fc.assert(
		fc.property(
			fc.stringMatching(/^[a-z0-9]{1,25}$/),
			fc.constantFrom(
				"/path",
				":443",
				"@example.org",
				"?a=b",
				"#hash",
				".example.org",
				"/",
				"\n",
			),
			(label, extra) => {
				const host = `${label}.cloudfront.net`;
				const resolve = (name) =>
					expectedAppUrl(tenant, params, {
						DomainMode: "cloudfront",
						DistributionDomainName: name,
						TenantCode: tenant,
					});
				assert.equal(resolve(host), `https://${host}`);
				assert.throws(() => resolve(host + extra));
				assert.throws(() => resolve(`sub.${host}`));
			},
		),
	);
});

function select(env, current, shared = old) {
	return tenantDomain({
		tenant,
		env,
		current,
		account: () => account,
		loadShared: () => shared,
	});
}
test("no implicit standard domain even if a shared WAF exists; an old certificate still works", () => {
	assert.throws(() => select({}, undefined, wafOnly), /certificate/);
	assert.equal(select({}).DomainMode, "custom");
	assert.equal(select({}).WebAclArn, webAcl);
	assert.throws(() =>
		select({ ...dns, EVAL_BASE_DOMAIN: "other.example.org" }),
	);
	assert.throws(() => select({ DOMAIN_MODE: "custom" }, existing), /migration/);
	assert.throws(
		() => select(standard, { params: {}, output: {} }),
		/migration/,
	);
});
test("resolve explicit and shared WAF on create and update, preserve it on rotation", () => {
	assert.equal(select(standard).WebAclArn, "");
	for (const config of [
		{ ALLOWED_UI_CIDRS: cidr },
		{ USE_SHARED_WAF: "true" },
		{ WEB_ACL_ARN: webAcl },
	]) {
		for (const shared of [old, wafOnly]) {
			assert.equal(
				select({ ...standard, ...config }, undefined, shared).WebAclArn,
				webAcl,
			);
			assert.equal(
				select(
					config,
					{ ...existing, params: { ...existing.params, WebAclArn: "" } },
					shared,
				).WebAclArn,
				webAcl,
			);
		}
	}
	assert.equal(select({}, existing).WebAclArn, webAcl);
	const replacement = webAcl.replace("edge", "next");
	const changed = { ...old, output: { ...old.output, WebAclArn: replacement } };
	assert.throws(
		() => select({ USE_SHARED_WAF: "true" }, existing, changed),
		/replacement/,
	);
	assert.equal(
		select({ WEB_ACL_ARN: replacement }, existing).WebAclArn,
		replacement,
	);
	for (const cfg of [
		{ ALLOWED_UI_CIDRS: "" },
		{ ALLOWED_UI_CIDRS: "192.0.2.2/32" },
		{ WEB_ACL_ARN: "" },
		{ WEB_ACL_ARN: webAcl.replace(account, "111111111111") },
		{ WEB_ACL_ARN: webAcl, ALLOWED_UI_CIDRS: cidr },
		{ USE_SHARED_WAF: "true", WEB_ACL_ARN: webAcl },
		{ USE_SHARED_WAF: "false", ALLOWED_UI_CIDRS: cidr },
		{ USE_SHARED_WAF: "false" },
		{ USE_SHARED_WAF: "typo" },
	])
		assert.throws(() => select(cfg, existing));
});
test("standalone stack-shared validates zone ownership, preserves WAF on promotion and prevents downgrade", async () => {
	async function action(env, previous, zone) {
		const commands = [];
		const aws = (_service, op, args) => {
			if (op === "get-hosted-zone") return { HostedZone: zone };
			if (op === "describe-stacks")
				return {
					Stacks: [
						{
							StackName: "bitovp-eval-shared",
							StackId: "shared",
							StackStatus: previous.status,
							Parameters: Object.entries(previous.params).map(
								([ParameterKey, ParameterValue]) => ({
									ParameterKey,
									ParameterValue,
								}),
							),
							Outputs: Object.entries(previous.output).map(
								([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }),
							),
						},
					],
				};
			assert.equal(op, "deploy");
			commands.push(args);
		};
		await run(["stack-shared"], { aws, env });
		return commands[0];
	}
	const zone = {
		Id: "Z123",
		Name: "example.org.",
		Config: { PrivateZone: false },
	};
	for (const bad of [
		{ ...zone, Config: { PrivateZone: true } },
		{ ...zone, Name: "notexample.org." },
		{ ...zone, Id: "Z999" },
	])
		await assert.rejects(action(dns, wafOnly, bad), /ゾーン/);
	await assert.rejects(
		action({ ...standard, ALLOWED_UI_CIDRS: cidr }, old),
		/downgrade/,
	);
	await assert.rejects(
		action({ ...dns, ALLOWED_UI_CIDRS: "" }, wafOnly, zone),
		/Preserve/,
	);
	const params = await action(dns, wafOnly, zone);
	assert.ok(params.includes("DomainMode=custom"));
	assert.ok(!params.includes("AllowedUiCidrs="));
	assert.ok(params.includes("HostedZoneId=Z123"));
});
