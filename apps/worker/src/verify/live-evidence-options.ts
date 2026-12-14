import { DEFAULT_MSL_EDGE_HOST_SUFFIXES, parseEdgeBaseUrl } from "@bitovp/core";

/**
 * `--live-msl-edge-base-url`, else `VERIFY_LIVE_MSL_EDGE_BASE_URL`.
 * Absent ⇒ undefined, and every MSL mirror
 * leg stays UNOBSERVED (the honest default). Present ⇒ validated by core's
 * `parseEdgeBaseUrl`: HTTPS only, no userinfo, no query or fragment, and a
 * host on the delivery allowlist (Akamai's media hostnames by default;
 * `VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS` names others on purpose). Throws on a
 * bad value so `main` refuses before anything is spent.
 */
export function resolveLiveMslEdgeBaseUrl(
	flagValue: string | undefined,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const raw = flagValue ?? env.VERIFY_LIVE_MSL_EDGE_BASE_URL?.trim();
	if (raw === undefined || raw === "") {
		return undefined;
	}
	const parsed = parseEdgeBaseUrl(raw, {
		allowedHosts: [
			...DEFAULT_MSL_EDGE_HOST_SUFFIXES,
			...liveMslEdgeAllowedHosts(env),
		],
	});
	if (!parsed.ok) {
		throw new Error(`--live-msl-edge-base-url: ${parsed.reason}`);
	}
	return parsed.url;
}

/** The operator's extra delivery hosts, `VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS`. */
export function liveMslEdgeAllowedHosts(env: NodeJS.ProcessEnv): string[] {
	return (env.VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

/**
 * Where an MSL scenario's edge base comes from (2026-09-02): the CLI flag /
 * env override when one was given, else the credential's own `edgeBaseUrl`.
 * The credential value receives the SAME pre-spend validation the flag does
 * — HTTPS, no userinfo, no query or fragment, and the delivery-host
 * allowlist — because the credential schema validated it for VIEWERS (public
 * host, shape), not for the harness's egress rail: a customer CNAME in front
 * of the stream is a fine playback link and still not somewhere this harness
 * reads unless `VERIFY_LIVE_MSL_EDGE_ALLOWED_HOSTS` names it. Neither ⇒ no
 * edge base, and the mirror leg stays UNOBSERVED as it always did.
 */
export function liveMslEdgeBaseUrlForRun(args: {
	override: string | undefined;
	credentialEdgeBaseUrl: unknown;
	allowedHosts: readonly string[] | undefined;
}):
	| { ok: true; url: string; source: "flag" | "credential" }
	| { ok: true; url: undefined; source: "none" }
	| { ok: false; reason: string } {
	if (args.override !== undefined && args.override !== "") {
		return { ok: true, url: args.override, source: "flag" };
	}
	const declared =
		typeof args.credentialEdgeBaseUrl === "string"
			? args.credentialEdgeBaseUrl.trim()
			: "";
	if (declared === "") {
		return { ok: true, url: undefined, source: "none" };
	}
	const parsed = parseEdgeBaseUrl(declared, {
		allowedHosts: [
			...DEFAULT_MSL_EDGE_HOST_SUFFIXES,
			...(args.allowedHosts ?? []),
		],
	});
	if (!parsed.ok) {
		return {
			ok: false,
			reason: `the credential's edgeBaseUrl cannot be read by this harness — ${parsed.reason}; pass --live-msl-edge-base-url to override it`,
		};
	}
	return { ok: true, url: parsed.url, source: "credential" };
}

/**
 * `--live-msl-edge-allowed-roots`, else
 * `VERIFY_LIVE_MSL_EDGE_ALLOWED_ROOTS`. These are the only cross-origin URL
 * prefixes a manifest walk may follow. Each comma-separated entry receives
 * the same pre-spend validation as the primary edge base; the resolver then
 * enforces the root boundary after normal URL resolution.
 */
export function resolveLiveMslEdgeAllowedRoots(
	flagValue: string | undefined,
	env: NodeJS.ProcessEnv,
): string[] {
	const raw = flagValue ?? env.VERIFY_LIVE_MSL_EDGE_ALLOWED_ROOTS?.trim();
	if (raw === undefined || raw === "") {
		return [];
	}
	const extra = liveMslEdgeAllowedHosts(env);
	const roots = raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.map((entry) => {
			const parsed = parseEdgeBaseUrl(entry, {
				allowedHosts: [...DEFAULT_MSL_EDGE_HOST_SUFFIXES, ...extra],
			});
			if (!parsed.ok) {
				throw new Error(`--live-msl-edge-allowed-roots: ${parsed.reason}`);
			}
			return parsed.url;
		});
	return [...new Set(roots)];
}

/** Exact worker image identity for the versioned live evidence tuple. */
export function resolveLiveEvidenceImage(
	flagValue: string | undefined,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const raw =
		flagValue ??
		env.VERIFY_LIVE_EVIDENCE_IMAGE?.trim() ??
		env.BITOVP_IMAGE?.trim();
	if (raw === undefined || raw === "") {
		return undefined;
	}
	if (!/(?:^|@)sha256:[0-9a-f]{64}$/i.test(raw)) {
		throw new Error(
			"--live-evidence-image must be an immutable sha256 digest (sha256:<64 hex> or image@sha256:<64 hex>)",
		);
	}
	return raw;
}
