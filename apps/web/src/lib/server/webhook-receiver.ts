import "server-only";
import { isDeepStrictEqual } from "node:util";
import {
	BITMOVIN_SIGNATURE_HEADER,
	deliveryIdentity,
	deriveScopedToken,
	deriveWebhookKey,
	hashWebhookToken,
	isWebhookScope,
	isWebhookToken,
	loadEnv,
	notificationResource,
	redactSecrets,
	verifyWebhookSignature,
	type WebhookOutcome,
	type WebhookScope,
	webhookTokenEquals,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import {
	DEFAULT_ORGANIZATION_ID,
	resolveWebhookMasterSecret,
	resolveWebhookOrganization,
	tenantOrganizationId,
} from "@bitovp/db";
import { notifyWebhookActivity } from "@bitovp/db/notifications";
import { NextResponse } from "next/server";
import { contextForOrganization, type ServerContext } from "./context";
import { jsonError, routeError } from "./http";
import { bindHeartbeatRun } from "./live-heartbeat-reception";
import {
	clientKey,
	createFixedWindowLimiter,
	createHeartbeatLookup,
	GENERAL_WEBHOOK_LIMIT,
	HEARTBEAT_LIMIT,
} from "./rate-limit";
import { readBoundedBody } from "./request-body";
import {
	declaredBodyTooLarge,
	MAX_WEBHOOK_BODY_BYTES,
} from "./request-body-limits";

import { recordReceiverOutcome } from "./webhook-counters";

export { MAX_WEBHOOK_BODY_BYTES } from "./request-body-limits";

/**
 * The signed webhook receiver (WP-G G-1) behind
 * `/api/webhooks/bitmovin/[scope]/[token]`.
 *
 * Order of defenses, cheapest first and NOTHING persisted before the last:
 *   1. scope + token SHAPE — a malformed URL is a 404 before any work, metered
 *      by the general bucket like any probe;
 *   2. rate limit (one install-wide bucket without a trusted proxy — a cap,
 *      not a per-client budget; the legacy route's precedent). The larger `hb`
 *      bucket is reserved for a derived or registered heartbeat token
 *      (rev414 R3) — a well-formed unknown token never buys the 10× budget;
 *   3. body-size cap (413) on the DECLARED length before anything is read;
 *   4. token RESOLUTION before the body is read — an unknown token is a 404
 *      (no persistence) that never costs a body read; then the cap again on
 *      the bytes actually read;
 *   5. signature over the RAW body with the key DERIVED from the token —
 *      a mismatch is a 401 (no persistence);
 *   6. JSON shape (400);
 *   7. persist, verified. There is no unverified branch on this route: every
 *      registration made through this app carries a signature, so an unsigned
 *      delivery here is by definition not one of ours.
 *
 * `hb` lands redacted in `WebhookEvent`, stamped processed — the inbound
 * dispatcher must not turn a 1 s heartbeat into a 1 s poll wake. Recognized
 * envelopes bind through the registered hook's account and exact encoding
 * to a run, feeding the separate Push reception view, never the poll mirror.
 * `j` (per-encoding, G-2) resolves through
 * `resolveJobToken` — a `WebhookRegistration` row by token hash — and a
 * verified delivery stamps the row's `lastDeliveryAt` and the event's
 * job/run ids, so the settings list and the payload viewer both know which
 * encoding it belonged to without trusting the body.
 */

/**
 * Same budget as the legacy receiver (120/min, install-wide without a
 * trusted proxy). Module state: the limiter test lives in its own file so
 * its 121 requests never perturb the matrix test's bucket.
 */
const limiter = createFixedWindowLimiter({
	scope: "webhooks-bitmovin",
	limit: GENERAL_WEBHOOK_LIMIT,
	windowMs: 60_000,
});

/**
 * WP-G G-3: the heartbeat scope gets its OWN, larger bucket. Bitmovin pushes
 * one heartbeat per live encoding per `interval` seconds (C37: min 1), so at
 * the 1 s experiment two encodings alone would exhaust the 120/min bucket
 * and starve every FINISHED/ERROR delivery. 1,200/min = twenty encodings at
 * 1 s. The cap's job is to bound `req.text` + HMAC work, and this keeps it
 * doing that without metering the provider's own cadence.
 */
// A burst of signed progress reports can exceed the ordinary terminal budget.
// Promote only a verified registration. The hint never substitutes for the
// tenant, token, or signature check and expires after a minute of inactivity.
const progressTokens = new Map<string, number>();
const progressLimiter = createFixedWindowLimiter({
	scope: "webhooks-bitmovin-progress",
	limit: 1_200,
	windowMs: 60_000,
});
const heartbeatLimiter = createFixedWindowLimiter({
	scope: "webhooks-bitmovin-heartbeatLimiter",
	limit: HEARTBEAT_LIMIT,
	windowMs: 60_000,
});
const heartbeatLookup = createHeartbeatLookup();

async function registeredHeartbeatToken(ctx: ServerContext, token: string) {
	return ctx.prisma.webhookRegistration.findFirst({
		where: {
			tokenHash: hashWebhookToken(token),
			scope: "hb",
			kind: "liveEncodingHeartbeat",
		},
		select: { id: true },
	});
}

/**
 * rev414 R3: the legacy hb bucket is granted to the master's DERIVED hb token,
 * or to a registered per-encoding heartbeat. A well-formed but unknown token
 * is metered like any probe and never buys the 10× budget. The derived token
 * is cached per process for 30 s so the compare costs no master-secret read
 * under a flood; a rotation is honoured within that window (the resolution
 * step below always uses the current master).
 */
const HB_TOKEN_CACHE_MS = 30_000;
const hbTokenCache = new Map<string, { token: string; expiresAt: number }>();
async function derivedHbToken(
	ctx: ServerContext,
	nowMs: number,
): Promise<string> {
	const org = tenantOrganizationId(ctx.prisma) ?? DEFAULT_ORGANIZATION_ID;
	const cached = hbTokenCache.get(org);
	if (cached && cached.expiresAt > nowMs) {
		return cached.token;
	}
	const master = await resolveWebhookMasterSecret({
		prisma: ctx.prisma,
		cipher: ctx.cipher,
		envSecret: loadEnv().BITMOVIN_WEBHOOK_SECRET,
	});
	const token = deriveScopedToken(master.secret, "hb");
	if (hbTokenCache.size >= 128) hbTokenCache.clear();
	hbTokenCache.set(org, { token, expiresAt: nowMs + HB_TOKEN_CACHE_MS });
	return token;
}

export type TokenBinding =
	| { scope: "acct" }
	| { scope: "hb"; legacy: boolean }
	| {
			scope: "j";
			encodingJobId: string | null;
			liveChannelRunId: string | null;
			/** The registration's lookup key, for the delivery stamp. */
			tokenHash: string;
	  };

/**
 * WP-G G-2: a `j` token is known when the registrar wrote a row for it —
 * looked up by hash, never by the token. Any status counts EXCEPT a row
 * that never carried a token (SKIPPED): a late delivery for a FINISHED job
 * whose hooks were already retired is still a genuine delivery for that
 * job, and the key it must be signed with is derived from the master
 * either way, so a retired token widens nothing.
 */
export async function resolveJobToken(
	ctx: ServerContext,
	token: string,
): Promise<Extract<TokenBinding, { scope: "j" }> | null> {
	const tokenHash = hashWebhookToken(token);
	const row = await ctx.prisma.webhookRegistration.findFirst({
		where: { tokenHash, scope: "j" },
		select: { encodingJobId: true, liveChannelRunId: true },
	});
	if (!row) {
		return null;
	}
	return {
		scope: "j",
		encodingJobId: row.encodingJobId,
		liveChannelRunId: row.liveChannelRunId,
		tokenHash,
	};
}

/**
 * Who does this token belong to? Returns the binding plus the key to verify
 * with, or null for a token nobody registered. Reads the master secret
 * (env, else the encrypted AppSetting row — generated on first use).
 */
export async function resolveWebhookToken(
	ctx: ServerContext,
	scope: WebhookScope,
	token: string,
): Promise<{ binding: TokenBinding; signatureKey: string } | null> {
	const master = await resolveWebhookMasterSecret({
		prisma: ctx.prisma,
		cipher: ctx.cipher,
		envSecret: loadEnv().BITMOVIN_WEBHOOK_SECRET,
	});
	const signatureKey = deriveWebhookKey(master.secret, token);
	if (scope === "hb") {
		const legacy = webhookTokenEquals(
			token,
			deriveScopedToken(master.secret, scope),
		);
		if (!legacy && !(await registeredHeartbeatToken(ctx, token))) return null;
		return { binding: { scope, legacy }, signatureKey };
	}
	if (scope === "acct") {
		// One derived token per scope: anything else is unknown, in constant
		// time so a probe learns nothing about how close its guess was.
		if (!webhookTokenEquals(token, deriveScopedToken(master.secret, scope))) {
			return null;
		}
		return { binding: { scope }, signatureKey };
	}
	const job = await resolveJobToken(ctx, token);
	return job ? { binding: job, signatureKey } : null;
}

// Previous releases indexed the subscription first. Look up the legacy
// row by its unique plain key but compare the delivery, not the subscription.
async function isHistoricalReplay(
	ctx: ServerContext,
	binding: TokenBinding,
	body: Record<string, unknown>,
) {
	if (binding.scope === "hb") return false;
	const oldKey = [body.notificationId, body.eventId, body.id].find(
		(x) => typeof x === "string",
	);
	if (typeof oldKey !== "string") return false;
	const prior = await ctx.prisma.webhookEvent.findFirst({
		where: {
			source: "bitmovin",
			signatureValid: true,
			externalEventId: oldKey,
			receiverTokenHash: binding.scope === "j" ? binding.tokenHash : null,
			// The token hash is stable across ON DELETE SET NULL. Historical
			// job and run IDs in the inbox intentionally survive deletion.
			...(binding.scope === "acct"
				? { encodingJobId: null, liveChannelRunId: null }
				: {}),
		},
		select: { raw: true },
	});
	const raw = prior?.raw;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	for (const key of ["eventId", "id"]) {
		const id = body[key];
		if (typeof id === "string" && id.trim()) return id === raw[key];
	}
	// JSONB preserved the value, but no longer has the original byte order.
	return isDeepStrictEqual(raw, body);
}

type ReceiveDeps = {
	record?: typeof recordReceiverOutcome;
	ctx?: () => ServerContext | Promise<ServerContext>;
	now?: () => Date;
};

export async function receiveSignedWebhook(
	req: Request,
	params: { scope: string; token: string },
	deps: ReceiveDeps = {},
): Promise<NextResponse> {
	const observation: { organizationId?: string; duplicate?: boolean } = {};
	let outcome: WebhookOutcome = "failed";
	try {
		const result = await receive(req, params, deps, observation);
		outcome =
			result.status === 200
				? observation.duplicate
					? "duplicates"
					: "accepted"
				: result.status === 429
					? "limited"
					: result.status === 401
						? "signatureRejected"
						: result.status >= 500
							? "failed"
							: "invalid";
		return result;
	} finally {
		(deps.record ?? recordReceiverOutcome)(observation.organizationId, outcome);
	}
}

async function receive(
	req: Request,
	params: { scope: string; token: string },
	deps: ReceiveDeps,
	observation: { organizationId?: string; duplicate?: boolean },
): Promise<NextResponse> {
	// 404 for BOTH a bad scope and a bad token shape: the URL names nothing —
	// metered by the general bucket like any probe.
	if (!isWebhookScope(params.scope) || !isWebhookToken(params.token)) {
		const refusal = await limiter.refusal(clientKey(req));
		if (refusal) return refusal;
		return jsonError(404, "Not found");
	}
	const scope: WebhookScope = params.scope;

	const client = clientKey(req);
	const tokenHash = hashWebhookToken(params.token);
	// No token-shaped request can trigger an unbounded tenant lookup. A
	// depleted heartbeat preflight must never spend terminal capacity.
	const refusal =
		scope === "hb"
			? await heartbeatLookup.preflight(client)
			: scope === "j" && (progressTokens.get(tokenHash) ?? 0) > Date.now()
				? await progressLimiter.refusal(client)
				: await limiter.refusal(client);
	if (refusal) return refusal;
	let ctx: ServerContext;
	let hasOwner: boolean;
	try {
		if (deps.ctx) {
			ctx = await deps.ctx();
			hasOwner = true;
		} else {
			const organizationId = await resolveWebhookOrganization(tokenHash);
			hasOwner = organizationId !== null;
			// Only historical account/heartbeat derived tokens may resolve against
			// Main without a registration. New per-encoding tokens always own a row.
			if (!hasOwner && scope === "j") return jsonError(404, "Not found");
			ctx = contextForOrganization(organizationId ?? DEFAULT_ORGANIZATION_ID);
			observation.organizationId = organizationId ?? undefined;
		}
		if (scope === "hb") {
			const expected = await derivedHbToken(ctx, Date.now());
			// No registration owns an unmapped token. Only the legacy comparison
			// is needed before charging such probes to the ordinary budget.
			const known =
				webhookTokenEquals(params.token, expected) ||
				(hasOwner &&
					(await heartbeatLookup.known(
						tenantOrganizationId(ctx.prisma) ?? DEFAULT_ORGANIZATION_ID,
						tokenHash,
						async () => !!(await registeredHeartbeatToken(ctx, params.token)),
					)));
			if (known === null)
				return jsonError(503, "Rate limit service unavailable");
			const denied = await (known ? heartbeatLimiter : limiter).refusal(client);
			if (denied) return denied;
		}
	} catch (err) {
		return routeError(err);
	}

	// The DECLARED size, before anything is read.
	if (
		declaredBodyTooLarge(
			req.headers.get("content-length"),
			MAX_WEBHOOK_BODY_BYTES,
		)
	) {
		return jsonError(413, "Payload too large");
	}

	// Resolve BEFORE reading the body: an unknown token never costs a read.
	let resolved: Awaited<ReturnType<typeof resolveWebhookToken>>;
	try {
		resolved = await resolveWebhookToken(ctx, scope, params.token);
	} catch (err) {
		// MASTER_KEY missing / DB down: fail CLOSED (503 via routeError), and
		// persist nothing — an unverifiable delivery is not a delivery.
		return routeError(err);
	}
	if (resolved === null) {
		return jsonError(404, "Not found");
	}
	observation.organizationId ??= tenantOrganizationId(ctx.prisma);
	const rawBody = await readBoundedBody(req, MAX_WEBHOOK_BODY_BYTES);
	if (rawBody === null) {
		return jsonError(413, "Payload too large");
	}
	if (
		!verifyWebhookSignature(
			rawBody,
			req.headers.get(BITMOVIN_SIGNATURE_HEADER),
			resolved.signatureKey,
		)
	) {
		// Deliberately no persistence: the signature is the only thing
		// distinguishing Bitmovin from anyone else who found the URL.
		return jsonError(401, "Invalid webhook signature");
	}

	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(rawBody));
	} catch {
		return jsonError(400, "Body must be JSON");
	}
	if (
		payload === null ||
		typeof payload !== "object" ||
		Array.isArray(payload)
	) {
		return jsonError(400, "Body must be a JSON object");
	}
	const body = payload as Record<string, unknown>;
	const eventType =
		scope === "hb"
			? "LIVE_ENCODING_HEARTBEAT"
			: typeof body.eventType === "string"
				? body.eventType
				: typeof body.type === "string"
					? body.type
					: undefined;
	const receivedAt = (deps.now ?? (() => new Date()))();
	const binding = resolved.binding;
	let heartbeatBinding: Awaited<ReturnType<typeof bindHeartbeatRun>> = null;
	try {
		if (scope === "hb") {
			heartbeatBinding = await bindHeartbeatRun(
				ctx.prisma,
				body,
				tokenHash,
				binding.scope === "hb" && binding.legacy,
			);
		}
		if (await isHistoricalReplay(ctx, binding, body)) {
			observation.duplicate = true;
			return NextResponse.json({ accepted: true, duplicate: true, scope });
		}
		await ctx.prisma.webhookEvent.create({
			data: {
				source: "bitmovin",
				eventType,
				// Heartbeat IDs can repeat for the life of an encoding. The
				// worker applies only new provider samples after validating the run.
				externalEventId:
					scope === "hb"
						? undefined
						: deliveryIdentity(tokenHash, body, rawBody),
				raw: redactSecrets(body) as Prisma.InputJsonValue,
				signatureValid: true,
				...(scope === "hb" ? { receiverTokenHash: tokenHash } : {}),
				receivedAt,
				// Only actively bound heartbeats enter the inbox. Early verified
				// receipts can be promoted once registration identity is known.
				processedAt:
					scope === "hb" && !heartbeatBinding?.registrationId
						? receivedAt
						: undefined,
				...(heartbeatBinding
					? { liveChannelRunId: heartbeatBinding.runId }
					: {}),
				// WP-G G-2: the job/run the token was REGISTERED for — from the
				// registration row, never from the body.
				...(binding.scope === "j"
					? {
							encodingJobId: binding.encodingJobId,
							receiverTokenHash: binding.tokenHash,
							liveChannelRunId: binding.liveChannelRunId,
						}
					: {}),
			},
		});
	} catch (err) {
		if ((err as { code?: string }).code === "P2002") {
			observation.duplicate = true;
			return NextResponse.json({ accepted: true, duplicate: true, scope });
		}
		return routeError(err);
	}
	const target = notificationResource(body, eventType);
	if (binding.scope === "j" && target) {
		// Several legacy kinds share a token. A receipt for one kind must
		// never mark every sibling as delivered, even if callbacks race.
		try {
			const result = await ctx.prisma.webhookRegistration.updateMany({
				where: {
					scope: "j",
					tokenHash: binding.tokenHash,
					encodingJobId: binding.encodingJobId,
					liveChannelRunId: binding.liveChannelRunId,
					kind: target.kind,
					encodingId: target.id,
					...(target.webhookId ? { providerWebhookId: target.webhookId } : {}),
					OR: [
						{ lastDeliveryAt: null },
						{ lastDeliveryAt: { lt: receivedAt } },
					],
				},
				data: { lastDeliveryAt: receivedAt },
			});
			if (target.kind === "encodingStatusChanged" && result?.count === 1) {
				progressTokens.delete(tokenHash);
				if (progressTokens.size >= 1200)
					progressTokens.delete(progressTokens.keys().next().value ?? "");
				progressTokens.set(tokenHash, Date.now() + 60_000);
			}
		} catch {
			console.error(
				"[webhook-receiver] delivery stamp failed (verified event kept)",
			);
		}
	}
	if (heartbeatBinding?.registrationId) {
		try {
			await ctx.prisma.webhookRegistration.updateMany({
				// Do not stamp a newly replaced hook with an old hook's delivery.
				where: {
					id: heartbeatBinding.registrationId,
					providerWebhookId: String(body.webhookId),
				},
				data: { lastDeliveryAt: receivedAt },
			});
		} catch {
			console.error(
				"[webhook-receiver] heartbeat delivery stamp failed (verified event kept)",
			);
		}
	}
	await notifyWebhookActivity(ctx.prisma, true, eventType ?? null, 1);
	return NextResponse.json({ accepted: true, verified: true, scope });
}
