import { ACTOR_HEADER } from "@/lib/auth/api-token-gate";
import { jsonError } from "./http";
import * as local from "./local-rate-limit";
import { type RateStore, redisRateStore } from "./redis-rate-limit";

function sharedStore() {
	if (
		process.env.NODE_ENV === "test" ||
		(process.env.NODE_ENV !== "production" && !process.env.REDIS_URL)
	)
		return undefined;
	return redisRateStore;
}

export async function loginRateLimitReady() {
	const store = sharedStore();
	if (!store) return true;
	try {
		return await store.loginReady();
	} catch {
		return false;
	}
}

// Each route has a stable budget name shared by all Web replicas. null means
// the shared store could not decide. Never grant fresh local credit on failure.
export function createFixedWindowLimiter(
	options: {
		scope: string;
		limit: number;
		windowMs: number;
	},
	store: RateStore | undefined = sharedStore(),
) {
	const check = store
		? (key: string) =>
				store.window(options.scope, key, options.limit, options.windowMs)
		: local.createFixedWindowLimiter(options).check;
	return {
		check,
		async refusal(key: string, message = "Too many requests") {
			const allowed = await check(key);
			if (allowed === null)
				return jsonError(503, "Rate limit service unavailable");
			return allowed ? null : jsonError(429, message);
		},
	};
}

export const GENERAL_WEBHOOK_LIMIT = 120;
export const HEARTBEAT_LIMIT = 1_200;

/** Bound tenant discovery before any database access. A cold cache must
 * accommodate all valid heartbeats as well as the ordinary probe allowance.
 * A positive hint selects a budget only. Authentication always reads the
 * current registration and verifies the signature independently. */
export function createHeartbeatLookup(
	store: RateStore | undefined = sharedStore(),
) {
	const windowMs = 60_000;
	const preflight = createFixedWindowLimiter(
		{
			scope: "webhooks-bitmovin-heartbeatPreflight",
			limit: HEARTBEAT_LIMIT + GENERAL_WEBHOOK_LIMIT,
			windowMs,
		},
		store,
	);
	const localKnown = new Map<string, number>();
	return {
		preflight: preflight.refusal,
		async known(
			organizationId: string,
			tokenHash: string,
			registered: () => Promise<boolean>,
		) {
			const key = `${organizationId}:${tokenHash}`;
			const known = store
				? await store.heartbeat(key)
				: (localKnown.get(key) ?? 0) > Date.now();
			if (known !== false) return known;
			if (!(await registered())) return false;
			if (store) return store.heartbeat(key, windowMs);
			if (localKnown.size >= HEARTBEAT_LIMIT)
				localKnown.delete(localKnown.keys().next().value ?? "");
			localKnown.set(key, Date.now() + windowMs);
			return true;
		},
	};
}

export function createTokenBucketLimiter(
	options: {
		scope: string;
		capacity: number;
		refillPerMinute: number;
	},
	store: RateStore | undefined = sharedStore(),
) {
	if (!store) return local.createTokenBucketLimiter(options);
	const evaluate = (key: string, consume: boolean) =>
		store.bucket(
			options.scope,
			key,
			options.capacity,
			options.refillPerMinute,
			consume,
		);
	return {
		peek: (key: string) => evaluate(key, false),
		take: (key: string) => evaluate(key, true),
	};
}

/**
 * `TRUSTED_PROXY_HOPS`: how many proxies append to `x-forwarded-for` in front of
 * this app. 0 or unset means the header is not trusted at all.
 *
 * The header is NOT self-describing, and the comment this replaces had the rule
 * backwards: Next does `req.headers['x-forwarded-for'] ??= socket.remoteAddress`,
 * so a CLIENT-SUPPLIED header wins and "with no proxy every caller shares the
 * direct bucket" was false — any caller could mint a fresh bucket per request by
 * varying the header. That is not "throttles more, never less"; it is no throttle
 * at all. Found on the login path, where it meant unlimited password guesses;
 * these routes sit behind the auth gate, so the same bypass only costs an
 * ALREADY-AUTHENTICATED caller their rate limit — lower severity, identical bug.
 *
 * With `n >= 1` the n-th entry from the RIGHT was written by the outermost
 * trusted proxy and a client cannot forge past it.
 */
let warnedHops: string | undefined;

function trustedHops(): number {
	const configured = process.env.TRUSTED_PROXY_HOPS;
	const raw = Number(configured);
	if (Number.isSafeInteger(raw) && raw > 0) {
		return raw;
	}
	// Fail closed, but say so ONCE. `TRUSTED_PROXY_HOPS=true` or a stray quote
	// silently bought install-wide throttling with no diagnostic, and since the
	// key now collapses to one bucket that has a user-visible cost — an operator
	// seeing shared 429s had nothing pointing at the typo (review catch).
	// "0" and "" are the documented ways to switch this off, so they stay quiet.
	if (configured && configured !== "0" && warnedHops !== configured) {
		warnedHops = configured;
		console.warn(
			`[rate-limit] TRUSTED_PROXY_HOPS=${JSON.stringify(configured)} is not a positive integer — the x-forwarded-for header will NOT be trusted and every caller shares one bucket`,
		);
	}
	return 0;
}

/** Test seam: the once-per-value warning above is module state. */
export function resetTrustedHopsWarning(): void {
	warnedHops = undefined;
}

/**
 * `Number` is permissive here and that is fine, but only because of WHICH way
 * it fails. Measured: `"1e2"` → 100, `"0x2"` → 2, `"+3"` → 3, `"1.0"` → 1,
 * leading/trailing whitespace tolerated; `"1_0"`, `"1,2"`, `"Infinity"`,
 * `"1e21"`, `2**53+1` and anything non-numeric → 0.
 *
 * Every one of those outcomes is CONSERVATIVE **relative to the declared depth**.
 * Zero yields one shared bucket explicitly. A value smaller than intended reads an
 * entry an inner proxy wrote — a constant, so again one shared bucket. And a value
 * larger than the chain is long yields `"untrusted"`. So it is deliberately not
 * tightened to a strict integer regex: strictness would buy nothing, and a
 * rejected-but-valid-looking value (`" 1"` copied out of a .env line) silently
 * dropping to 0 is worse.
 *
 * **What is NOT safe, and no parsing rule can make safe: declaring more hops than
 * actually exist.** The number is an assertion about the deployment, and if it is
 * too high the extra depth is filled by whatever the CLIENT sent. Measured with
 * one real proxy and `TRUSTED_PROXY_HOPS=2`: a client sending
 * `x-forwarded-for: evil` gets the key `evil`, a fresh one per request — exactly
 * the forgery this derivation replaced. At `5` the client pads four entries and
 * does the same.
 *
 * This is inherent to `x-forwarded-for` rather than a defect here: any scheme that
 * counts from the right trusts however many hops it is told to. It is called out
 * because "set TRUSTED_PROXY_HOPS to get per-client accounting" reads like a knob
 * where more is safer, and the opposite is true — too LOW over-throttles, too HIGH
 * disables the limiter. Pinned by tests in both directions.
 */

/**
 * Limiter bucket for a request. Shared by every rate-limited route — the four bulk
 * ops, storage inspections, the login route, the Bitmovin webhook receiver AND
 * both playback-cors routes  — so there is exactly one answer to
 * "who is this caller".
 *
 * That list is exhaustive as of the review that made it so — and it went stale
 * ONCE already: review-181 C1 caught the playback-cors pair landing their
 * limiter without this sentence, exactly the failure the next paragraph
 * predicts. The first version of
 * this comment claimed "every rate-limited route" while the WEBHOOK route still
 * read the leftmost `x-forwarded-for` hop, which is the one place it mattered most:
 * `/api/webhooks` is among the three paths the auth gate deliberately exempts, so
 * that bypass was reachable with no credentials. If you add a limiter, add it here
 * or this sentence becomes false again — `grep -rn "x-forwarded-for" apps/web/src`
 * outside this file should return only comments.
 *
 * Returns `"untrusted"` — one shared bucket — when there is no trustworthy
 * client identity. That genuinely does throttle more rather than less: a flood
 * spends a budget the honest caller also draws on, which for these routes is a
 * degraded-service trade rather than a bypass. Set `TRUSTED_PROXY_HOPS` to get
 * per-client accounting.
 */
export function clientKey(req: Request): string {
	// API tokens FIRST : the proxy-verified actor header is
	// unforgeable — and the mechanism is `forward`'s POSITIVE override on
	// every continuing path in authGate, not a stripping step before the gate,
	// which is the pre-review-189 story this comment used to tell and which
	// the repo measured as a no-op. The effect is the same and stronger: the
	// value is always ours. So
	// a token-authenticated caller gets ITS OWN bucket regardless of
	// TRUSTED_PROXY_HOPS — closing #33's "everything shares one install-wide
	// bucket" subcase for machine clients. Unauthenticated/bad-token traffic
	// never reaches a route (the proxy 401s it), so this cannot be minted as
	// a fresh-bucket-per-request bypass: the header only exists after a
	// successful verification.
	// ACTOR_HEADER, not the literal: renaming the constant would silently
	// collapse every token client into `trustedHops`'s install-wide
	// "untrusted" bucket at the default TRUSTED_PROXY_HOPS=0 — re-opening the
	// exact #33 subcase this block closes, with nothing going red
	// (security-review-212).
	const actor = req.headers.get(ACTOR_HEADER);
	if (actor?.startsWith("token:")) {
		return actor;
	}
	const hops = trustedHops();
	if (hops === 0) {
		return "untrusted";
	}
	const chain = req.headers
		.get("x-forwarded-for")
		?.split(",")
		.map((hop) => hop.trim())
		.filter((hop) => hop !== "");
	return chain?.[chain.length - hops] ?? "untrusted";
}
