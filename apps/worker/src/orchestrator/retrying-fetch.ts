import { isDefinitiveCreateRefusalStatus } from "./provider-create-refusal";
import type { CreateStamp } from "./stamping-fetch";

/**
 * The `fetch` the Bitmovin SDK gets, wrapped to survive a dropped connection.
 *
 * A real 26-step VOD job died at the HLS-manifest step with:
 *
 *   Request failed: Invalid response body while trying to fetch
 *   https://api.bitmovin.com/v1/encoding/manifests/hls: Premature close
 *
 * That message comes from `buildBitmovinErrorFromError` (RestClient.js:315) — the
 * branch where `fetch` itself REJECTED rather than returning a response. `Premature
 * close` is undici saying the connection died before the response body arrived.
 *
 * Measured, not assumed: five consecutive POSTs of the same shape to the same
 * endpoint from a short-lived process all returned a readable body (401, ~280ms). The
 * request is well-formed too — `hlsMediaPlaylistVersion: "4"` is correct, since the
 * SDK's `HlsVersion` is a string enum (`HLS_V4 = "4"`). What the worker has that the
 * probe does not is a LONG-LIVED connection pool: it pauses between steps, the API's
 * load balancer sends FIN on an idle pooled socket, and undici writes the next
 * request into it just as it closes. Retrying opens a fresh socket.
 *
 * Only a REJECTION is retried. The SDK turns a received 4xx/5xx into a
 * `BitmovinError`. Repeating an HTTP refusal wastes time and doubles the audit trail.
 *
 * The cost, stated plainly: for a POST a dropped response means the outcome is
 * UNKNOWN, so a request that did reach the API leaves a duplicate resource behind.
 * That is the same trade the orchestrator already takes on a resumed create step
 * ("create ops re-execute — accepted P1 risk: benign orphan resources", processor.ts)
 * — an inert duplicate manifest beats a dead 26-step job.
 *
 * THAT TRADE DOES NOT EXTEND TO A START, and the owner overruled it. The premise above
 * is the word INERT: a spare manifest costs nothing, so repeating its create is cheap
 * insurance. Anything that STARTS WORK breaks the premise — repeating it risks a second
 * billable run — and it broke in production. Four live encodings ran for up to 7h19m
 * with `live/start` issued twice, 249ms apart, against two encodings whose create
 * payloads were byte-identical. "The outcome is unknown" is a reason to go and LOOK,
 * not a reason to send it again; `startedDuringCrashWindow` is what looking looks like.
 *
 * Lifecycle actions propagate uncertain responses so the orchestrator can read status.
 * Owned VOD encoding creation reconciles its saved stamp. Inert creates such as ordinary
 * HLS manifests retain their transport retry.
 *
 * The dedup that removes it
 * is the ledgered `customData` follow-up, not this file's job.
 */

/** Matches the SDK's `FetchAPI`: `(url: string, init?: any) => Promise<Response>`. */
export type SdkFetch = (url: string, init?: unknown) => Promise<Response>;

export type RetryingFetchOptions = {
	/** Total attempts, including the first. 1 disables retrying. */
	attempts?: number;
	/** A job-owned mutation must be reconciled after an uncertain transport response. */
	retryMutations?: boolean | (() => boolean);
	childCreateJournal?: CreateStamp["childCreateJournal"];
	roleStorageCreateJournal?: CreateStamp["roleStorageCreateJournal"];
	onVodEncodingCreateUnsent?: () => void;
	/** Base backoff; attempt n waits `delayMs * 2^(n-1)`. */
	delayMs?: number;
	/** Injected for tests — the default is a real timer. */
	sleep?: (ms: number) => Promise<void>;
	/** Injected for tests; defaults to `console.warn`. */
	warn?: (message: string) => void;
	/** Injected for tests; defaults to global `fetch`. */
	fetchImpl?: SdkFetch;
	/** Protected jobs keep request URLs and transport errors out of retry logs. */
	withholdProviderDetails?: boolean;
};

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_DELAY_MS = 250;
const ROLE_STORAGE_CREATE_PATH =
	/^\/v1\/encoding\/(?:inputs|outputs)\/s3-role-based\/?$/;
const PROGRESSIVE_TS_ID3_CREATE_PATH =
	/\/muxings\/progressive-ts\/[^/]+\/id3\/(?:frame-id|plain-text|raw)\/?$/;
const ENCODING_SUPPLEMENT_CREATE_PATH =
	/^\/v1\/encoding\/encodings\/[^/]+\/(?:captions\/scc|scte-35-triggers|sidecars(?:\/webvtt)?|streams\/[^/]+\/(?:bifs|burn-in-subtitles\/(?:assa|dvbsub)|captions\/608-708\/(?:scc|srt)|qc\/psnr))\/?$/;
const MANIFEST_PROBE_PATH =
	/^\/v1\/encoding\/manifests\/(?:hls|dash|smooth)\/[^/]+\/(?:status|customData)\/?$/;
const VOD_ENCODING_CREATE_PATH = /^\/v1\/encoding\/encodings\/?$/;
const ENCODING_ACTION_PATH =
	/^\/(?:v1\/)?encoding\/encodings\/[^/]+\/(?:start|stop|live\/(?:stop|restart))\/?$/;

export function createRetryingFetch(
	options: RetryingFetchOptions = {},
): SdkFetch {
	const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
	const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
	const sleep =
		options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const warn = options.warn ?? ((message: string) => console.warn(message));
	const doFetch =
		options.fetchImpl ?? ((url, init) => fetch(url, init as never));

	return async (url, init) => {
		const request = init as RequestInit | undefined;
		const isPost = request?.method?.toUpperCase() === "POST";
		const path = pathOf(url);
		const child = isPost ? options.childCreateJournal?.() : undefined;
		const roleStorageCreate = isPost && ROLE_STORAGE_CREATE_PATH.test(path);
		const role = roleStorageCreate
			? options.roleStorageCreateJournal?.()
			: undefined;
		const markNotAdmitted = child
			? () => child.record("PREPARING")
			: role?.release;
		const onVodCreateUnsent =
			isPost && VOD_ENCODING_CREATE_PATH.test(path)
				? options.onVodEncodingCreateUnsent
				: undefined;
		const tracksRefusal =
			isPost && (isRefusalTrackedCreatePath(path) || onVodCreateUnsent);
		if (child || roleStorageCreate || tracksRefusal) {
			// Send exactly once. Following a redirect could produce a refusal or DNS
			// error for a later request after the original server received its POST.
			let response: Response;
			try {
				response = await doFetch(url, { ...request, redirect: "manual" });
			} catch (error) {
				if (failedOriginalDnsLookup(error, url)) {
					onVodCreateUnsent?.();
					await markNotAdmitted?.();
				}
				throw error;
			}
			// Fetch resolves after headers. A broken body must not erase the original
			// POST's refusal. A failed GET never reaches this journal.
			// The role-storage endpoint also rejects malformed creates with 400.
			const notAdmitted =
				[401, 403, 429].includes(response.status) ||
				(roleStorageCreate && response.status === 400);
			if (!response.redirected && notAdmitted) {
				try {
					await markNotAdmitted?.();
				} catch (error) {
					// The SDK cannot consume the response after a lost journal write.
					// Cancel its stream and preserve the original ownership failure.
					await response.body?.cancel().catch(() => {});
					throw error;
				}
			}
			if (
				tracksRefusal &&
				(response.redirected ||
					isDefinitiveCreateRefusalStatus(response.status))
			) {
				// SDK 1.289.0 reads the body before classifying the HTTP status.
				// Keep the original refusal even if the stream is interrupted.
				void response.body?.cancel().catch(() => {});
				if (response.redirected) {
					throw new Error("Provider create response followed a redirect");
				}
				return new Response(null, { status: response.status });
			}
			return response;
		}
		// Lifecycle outcomes are reconciled by exact encoding ID. A dropped
		// response or redirect must not send another POST under that identity.
		if (isPost && ENCODING_ACTION_PATH.test(path))
			return doFetch(url, { ...request, redirect: "manual" });
		const retryMutations =
			typeof options.retryMutations === "function"
				? options.retryMutations()
				: options.retryMutations;
		const protectedManifestProbe =
			options.withholdProviderDetails &&
			request?.method?.toUpperCase() === "GET" &&
			MANIFEST_PROBE_PATH.test(path);
		let lastError: unknown;
		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				const response = await doFetch(url, init);
				return protectedManifestProbe && response.status >= 400
					? protectedManifestErrorResponse(response)
					: response;
			} catch (err) {
				lastError = err;
				if (attempt === attempts) {
					break;
				}
				/**
				 * A START is never retried. The owner's call, and it is right.
				 *
				 * The trade this wrapper documents — a lost POST response leaves a duplicate
				 * resource — was accepted because a duplicate is inert. That premise holds for a
				 * spare manifest and fails completely for anything that STARTS WORK: repeating a
				 * start either double-starts the encoding or bills twice, and for live it did
				 * exactly that. Four live encodings ran for up to 7h19m, and the audit log shows
				 * `live/start` issued twice, 249ms apart, against two encodings.
				 *
				 * "The outcome is unknown" is a reason to go and LOOK, not a reason to send it
				 * again. The caller already has that pattern — `startedDuringCrashWindow` re-reads
				 * the status instead of trusting the call — and it is the only safe move here.
				 *
				 * So the rejection propagates untouched. That is a worse-looking failure and a
				 * cheaper one: a start that may or may not have landed becomes a visible error the
				 * orchestrator can resolve by reading status, rather than a second billable run
				 * nobody recorded.
				 */
				if (
					(retryMutations === false &&
						!["GET", "HEAD", "OPTIONS"].includes(
							(
								(init as { method?: string } | undefined)?.method ?? "GET"
							).toUpperCase(),
						)) ||
					!isRetryable(url, init)
				) {
					break;
				}
				// Method and url only — an init body can carry a stream key or an
				// output path, and this line goes to the process log.
				const method =
					typeof init === "object" && init !== null && "method" in init
						? String((init as { method?: unknown }).method ?? "GET")
						: "GET";
				warn(
					options.withholdProviderDetails
						? `[sdk-fetch] ${method} failed at the transport layer; retrying ${attempt}/${attempts - 1}`
						: `[sdk-fetch] ${method} ${url} failed at the transport layer ` +
								`(${errorSummary(err)}); retrying ${attempt}/${attempts - 1}`,
				);
				await sleep(delayMs * 2 ** (attempt - 1));
			}
		}
		throw lastError;
	};
}

async function protectedManifestErrorResponse(response: Response) {
	// SDK 1.289.0 can lose the HTTP status if the body is unreadable or its
	// error envelope contains unexpected nulls. Supply only structured data.
	const body: unknown = await response.json().catch(() => undefined);
	const data =
		body && typeof body === "object" && "data" in body ? body.data : undefined;
	const code =
		data && typeof data === "object" && "code" in data ? data.code : undefined;
	return Response.json(
		{ data: { code: Number.isSafeInteger(code) ? code : undefined } },
		{ status: response.status },
	);
}

function failedOriginalDnsLookup(error: unknown, url: string): boolean {
	const cause = error instanceof Error ? error.cause : undefined;
	if (
		!cause ||
		typeof cause !== "object" ||
		!("syscall" in cause) ||
		cause.syscall !== "getaddrinfo"
	)
		return false;
	return (
		"code" in cause &&
		(cause.code === "EAI_AGAIN" || cause.code === "ENOTFOUND") &&
		"hostname" in cause &&
		URL.canParse(url) &&
		cause.hostname === new URL(url).hostname
	);
}

/**
 * Whether repeating this request is safe when its outcome is unknown.
 *
 * Reads and idempotent verbs always are. A POST that STARTS something never is — repeating it
 * risks a second billable run, which is not a hypothetical: it happened, four times, for up to
 * 7h19m each.
 *
 * Deliberately a denylist of start endpoints rather than "no POST retries at all". The retry
 * exists because a real 26-step VOD job died on `POST /encoding/manifests/hls` with undici's
 * `Premature close` on an idle pooled socket, and a duplicate manifest genuinely is inert. Taking
 * the retry away from every create would trade a measured failure for an unmeasured one.
 */
export function isRetryable(url: string, init: unknown): boolean {
	const method = (
		typeof init === "object" && init !== null && "method" in init
			? String((init as { method?: unknown }).method ?? "GET")
			: "GET"
	).toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
		return true;
	}
	// A verification marker means this POST can create a paid resource whose
	// exact identity must be reconciled by marker. Repeating it inside this
	// transport wrapper would happen before the adoption layer can observe the
	// unknown outcome and can therefore create an unledgered duplicate.
	if (method === "POST" && hasVerificationStamp(init)) {
		return false;
	}
	// `/start` (VOD), `/live/start` (live) — and with a query string or trailing slash, because a
	// path check that a URL shape can slip past is not a guard.
	const path = pathOf(url);
	if (method === "POST" && ENCODING_ACTION_PATH.test(path)) return false;
	if (method === "POST" && ROLE_STORAGE_CREATE_PATH.test(path)) return false;
	if (method === "POST" && isRefusalTrackedCreatePath(path)) return false;
	// This PATCH mutates an active encoder through a durable effect claim.
	// A response lost after assignment must reach that claim as AMBIGUOUS,
	// never be sent again inside the transport layer (or logged with its key).
	if (/\/actions\/update-rtmp-ingest-points\/?$/.test(path)) return false;
	// Repeating this full replacement restarts the running encoder's timeout.
	if (/\/live\/update-autoshutdown-config\/?$/.test(path)) return false;
	if (/\/encoding\/manifests\/(hls|dash|smooth)\/[^/]+\/stop\/?$/.test(path))
		return false;
	return !/\/(live\/)?start\/?$/.test(path);
}

function isRefusalTrackedCreatePath(path: string): boolean {
	return (
		PROGRESSIVE_TS_ID3_CREATE_PATH.test(path) ||
		ENCODING_SUPPLEMENT_CREATE_PATH.test(path)
	);
}

function hasVerificationStamp(init: unknown): boolean {
	if (
		typeof init !== "object" ||
		init === null ||
		!("body" in init) ||
		typeof (init as { body?: unknown }).body !== "string"
	) {
		return false;
	}
	try {
		const body = JSON.parse((init as { body: string }).body) as {
			customData?: { bitovp?: { verification?: unknown } };
		};
		// Presence is enough for the conservative decision. A malformed marker
		// must not make a possibly-paid create retryable.
		return body.customData?.bitovp?.verification !== undefined;
	} catch {
		return false;
	}
}

/** The path, with query and fragment removed; the raw string if it is not a URL. */
function pathOf(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return url.split("?")[0]?.split("#")[0] ?? url;
	}
}

/** A short cause for the log line. undici hides the real reason in `cause`. */
function errorSummary(err: unknown): string {
	if (!(err instanceof Error)) {
		return String(err);
	}
	const cause = (err as { cause?: unknown }).cause;
	const causeText =
		cause instanceof Error
			? `${(cause as { code?: string }).code ?? cause.name}: ${cause.message}`
			: cause === undefined
				? undefined
				: String(cause);
	return causeText ? `${err.message} — ${causeText}` : err.message;
}
