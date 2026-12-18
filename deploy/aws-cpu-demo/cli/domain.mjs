import { isIPv4 } from "node:net";

function requireValue(ok, message) {
	if (!ok) throw new Error(message);
}

function validDomain(base, tenant) {
	return (
		typeof base === "string" &&
		/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(base) &&
		tenant.length + 1 + base.length <= 253
	);
}

// Only legacy stacks omit DomainMode. A blank or conflicting value is never a fallback.
export function stackMode(params, output) {
	const mode = params.DomainMode ?? "custom";
	requireValue(
		(mode === "custom" || mode === "cloudfront") &&
			(output.DomainMode ?? "custom") === mode,
		"Inconsistent stack DomainMode",
	);
	return mode;
}

export function expectedAppUrl(tenant, params, output) {
	const mode = stackMode(params, output);
	requireValue(
		/^(dev|t)[0-9]{2,6}$/.test(tenant) && output.TenantCode === tenant,
		"Stack tenant mismatch",
	);
	if (mode === "custom") {
		requireValue(
			validDomain(params.EvalBaseDomain, tenant),
			"Invalid EvalBaseDomain",
		);
		return `https://${tenant}.${params.EvalBaseDomain}`;
	}
	const host = output.DistributionDomainName;
	requireValue(
		typeof host === "string" &&
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudfront\.net$/.test(host) &&
			params.HostedZoneId === "" &&
			params.EvalBaseDomain === "" &&
			!params.WildcardCertificateArn,
		"Invalid CloudFront domain or unexpected DNS parameters",
	);
	return `https://${host}`;
}

export function publicUrl(tenant, { params, output }) {
	const url = expectedAppUrl(tenant, params, output);
	requireValue(url === output.AppUrl, "Unexpected public application URL");
	return url;
}

export function resolveDomainConfig(env, tenant, option) {
	const { DOMAIN_MODE, HOSTED_ZONE_ID, EVAL_BASE_DOMAIN } = env;
	requireValue(
		option === undefined || DOMAIN_MODE === undefined || option === DOMAIN_MODE,
		"--domain-mode と DOMAIN_MODE が一致しません。",
	);
	const mode = option ?? DOMAIN_MODE ?? "custom";
	requireValue(
		mode === "custom" || mode === "cloudfront",
		"DOMAIN_MODE は custom または cloudfront を指定してください。",
	);
	if (mode === "cloudfront") {
		requireValue(
			!HOSTED_ZONE_ID && !EVAL_BASE_DOMAIN,
			"cloudfront を選ぶ場合は HOSTED_ZONE_ID と EVAL_BASE_DOMAIN を解除してください。",
		);
		return { mode, hostedZoneId: "", evalBaseDomain: "" };
	}
	const hostedZoneId = HOSTED_ZONE_ID?.replace(/^\/hostedzone\//, "");
	requireValue(
		hostedZoneId && /^Z[A-Z0-9]+$/.test(hostedZoneId),
		"独自ドメインには HOSTED_ZONE_ID と EVAL_BASE_DOMAIN が必要です。標準ドメインを使う場合は DOMAIN_MODE=cloudfront を指定してください。",
	);
	requireValue(
		validDomain(EVAL_BASE_DOMAIN, tenant),
		"EVAL_BASE_DOMAIN には小文字のドメイン名を指定してください。",
	);
	return { mode, hostedZoneId, evalBaseDomain: EVAL_BASE_DOMAIN };
}

export function validateCidrs(cidrs) {
	if (!cidrs) return;
	requireValue(
		cidrs.split(",").every((value) => {
			const parts = value.split("/");
			return (
				parts.length === 2 &&
				isIPv4(parts[0]) &&
				/^([1-9]|[12][0-9]|3[0-2])$/.test(parts[1])
			);
		}),
		"ALLOWED_UI_CIDRS には IPv4 の範囲を空白なしで指定してください（例 192.0.2.1/32）。",
	);
}

export function stableShared(stack) {
	return (
		!!stack?.id &&
		["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
			stack.status,
		)
	);
}

export function validateWebAcl(arn, account) {
	const match =
		/^arn:aws:wafv2:us-east-1:(\d{12}):global\/webacl\/[\w-]+\/[a-f0-9-]+$/.exec(
			arn,
		);
	requireValue(
		match && match[1] === account,
		"Invalid WEB_ACL_ARN or AWS account",
	);
}

export function tenantDomain({
	env,
	tenant,
	current,
	loadShared,
	account,
	createOnly,
}) {
	const {
		DOMAIN_MODE,
		HOSTED_ZONE_ID,
		EVAL_BASE_DOMAIN,
		WEB_ACL_ARN,
		USE_SHARED_WAF,
		ALLOWED_UI_CIDRS,
	} = env;
	const specified =
		DOMAIN_MODE !== undefined || !!HOSTED_ZONE_ID || !!EVAL_BASE_DOMAIN;
	const pinned = current && stackMode(current.params, current.output);
	if (pinned && DOMAIN_MODE !== undefined)
		requireValue(
			pinned === DOMAIN_MODE,
			"DomainMode changes require a separate tenant or a planned migration",
		);
	const request =
		current && !HOSTED_ZONE_ID && !EVAL_BASE_DOMAIN
			? undefined
			: specified
				? resolveDomainConfig(env, tenant)
				: undefined;
	const mode = pinned ?? request?.mode ?? "custom";
	requireValue(
		!request || request.mode === mode,
		"DomainMode changes require a separate tenant or a planned migration",
	);
	validateCidrs(ALLOWED_UI_CIDRS);
	const custom = mode === "custom";
	const direct = WEB_ACL_ARN !== undefined;
	requireValue(
		USE_SHARED_WAF === undefined || ["true", "false"].includes(USE_SHARED_WAF),
		"Invalid USE_SHARED_WAF",
	);
	requireValue(
		!(
			direct &&
			(ALLOWED_UI_CIDRS !== undefined || USE_SHARED_WAF !== undefined)
		) &&
			!(USE_SHARED_WAF === "false" && ALLOWED_UI_CIDRS) &&
			!((custom || createOnly) && (direct || USE_SHARED_WAF !== undefined)),
		"Conflicting WEB_ACL_ARN / USE_SHARED_WAF / ALLOWED_UI_CIDRS settings",
	);
	const sharedWaf = !!ALLOWED_UI_CIDRS || USE_SHARED_WAF === "true";
	const existing = current?.params.WebAclArn ?? "";
	let webAcl = existing;
	const values = {
		DomainMode: mode,
		HostedZoneId: "",
		EvalBaseDomain: "",
		WildcardCertificateArn: "",
	};
	if (custom || sharedWaf) {
		const shared = loadShared();
		requireValue(
			stableShared(shared) &&
				(!createOnly || shared.id === env.BITOVP_SETUP_SHARED_ID),
			"Shared stack identity changed during setup.",
		);
		const { output, params } = shared;
		const sharedMode = stackMode(params, output);
		const cidrs = params.AllowedUiCidrs ?? "";
		webAcl = output.WebAclArn ?? "";
		requireValue(
			(ALLOWED_UI_CIDRS === undefined || ALLOWED_UI_CIDRS === cidrs) &&
				Boolean(webAcl) === Boolean(cidrs) &&
				(!sharedWaf || !!webAcl),
			"Shared stack WAF or allowed IP ranges changed. Check ALLOWED_UI_CIDRS.",
		);
		if (webAcl) validateWebAcl(webAcl, account());
		if (custom) {
			requireValue(
				sharedMode === "custom" &&
					output.WildcardCertificateArn &&
					output.HostedZoneId &&
					output.EvalBaseDomain,
				"Shared stack requires custom DNS and a certificate. Run stack-shared first.",
			);
			const dns = resolveDomainConfig(
				{
					HOSTED_ZONE_ID: output.HostedZoneId,
					EVAL_BASE_DOMAIN: output.EvalBaseDomain,
				},
				tenant,
			);
			requireValue(
				!request ||
					(dns.hostedZoneId === request.hostedZoneId &&
						dns.evalBaseDomain === request.evalBaseDomain),
				"Shared stack DNS does not match the requested domain.",
			);
			Object.assign(values, {
				HostedZoneId: dns.hostedZoneId,
				EvalBaseDomain: dns.evalBaseDomain,
				WildcardCertificateArn: output.WildcardCertificateArn,
			});
		}
	} else if (direct) {
		validateWebAcl(WEB_ACL_ARN, account());
		webAcl = WEB_ACL_ARN;
	}
	if (existing) {
		requireValue(
			webAcl && ALLOWED_UI_CIDRS !== "" && USE_SHARED_WAF !== "false",
			"Refusing to remove the existing WAF",
		);
		requireValue(
			existing === webAcl || (direct && WEB_ACL_ARN === webAcl),
			"WAF replacement requires explicit WEB_ACL_ARN",
		);
	}
	return { ...values, WebAclArn: webAcl };
}
