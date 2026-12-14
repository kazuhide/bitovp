import type { IncomingHttpHeaders } from "node:http";

/** Only the two randomized comparison documents served by the loopback
 * test proxy can be embedded in its same-origin wrapper. */
export function allowSafariComparisonFrame(headers: IncomingHttpHeaders) {
	headers["x-frame-options"] = "SAMEORIGIN";
	headers["referrer-policy"] = "same-origin";
	const policy = headers["content-security-policy"];
	const directive = (value: string) =>
		value.replace(
			/(^|;\s*)frame-ancestors 'none'(?=;|$)/u,
			"$1frame-ancestors 'self'",
		);
	if (policy)
		headers["content-security-policy"] = Array.isArray(policy)
			? policy.map(directive)
			: directive(policy);
}
