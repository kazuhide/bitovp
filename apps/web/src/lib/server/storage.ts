import "server-only";
import {
	matchesExpectedAzureAccount,
	parseStorageEndpointAllowlist,
	type SourceIdentity,
} from "@bitovp/core";
import { type CredentialSummary, tenantOrganizationId } from "@bitovp/db";
import {
	assertGenericS3ObjectEndpointAllowed,
	type BrowserCredential,
	createBrowserForCredential,
	describeStorageError,
	fileQcStorageNamespace,
	type ObjectStorageBrowser,
	storageErrorText,
	UnsupportedBrowseError,
} from "@bitovp/storage";
import type { FileQcPlaybackStorage } from "@/app/qc/files/file-qc-shared";
import { customerErrorDetails } from "@/lib/customer-error";
import type { getServerContext } from "./context";
import { jsonError } from "./http";

export type FileQcPlaybackBinding = FileQcPlaybackStorage & {
	captureOrganizationId?: string;
	bucket: string;
	key: string;
};

type StorageReadOptions = {
	readTimeoutMs?: number;
	requireCredentialEndpoint?: boolean;
	expectedCredential?: Pick<CredentialSummary, "provider" | "updatedAt">;
	/** Recorded Azure account, independent of the current credential config. */
	expectedAccountName?: string;
};

/** undefined = variable absent (unrestricted, warned); throws on set-but-empty. */
function storageEndpointAllowlist(): readonly string[] | undefined {
	const raw = process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS;
	if (raw === undefined) {
		return undefined;
	}
	return parseStorageEndpointAllowlist(raw);
}

let warnedUnrestrictedEndpoint = false;
function warnUnrestrictedEndpointOnce(message: string): void {
	if (warnedUnrestrictedEndpoint) {
		return;
	}
	warnedUnrestrictedEndpoint = true;
	console.warn(`[storage] ${message}`);
}

/**
 * Resolves a credential row + decrypted secret into a browsing driver.
 * Returns null when the credential does not exist. Callers must invoke
 * browser.dispose?. in a finally block (socket pools).
 */
export async function browserForCredentialId(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
): Promise<ObjectStorageBrowser | null>;
export async function browserForCredentialId(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	stopIf: undefined,
	options: StorageReadOptions,
): Promise<ObjectStorageBrowser | null>;
export async function browserForCredentialId(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	stopIf: (config: Record<string, unknown>) => boolean,
	options?: StorageReadOptions,
): Promise<ObjectStorageBrowser | null | "stopped">;
export async function browserForCredentialId(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	/**
	 * Inspect the non-secret config and stop, BEFORE the secret is decrypted.
	 *
	 * The CORS check needs to know whether a `publicBaseUrls` entry makes the
	 * bucket the wrong host to ask about, and that decision needs config only. Its
	 * first version did a separate `findUnique` first, which bought the early exit
	 * on the declared path at the cost of a THIRD read on the common one — this
	 * store already does two (`get` + `revealSecret`). Passing the decision in
	 * costs nothing on either path: declared exits after one read with no
	 * decryption, and not-declared stays at two (review catch).
	 */
	stopIf?: (config: Record<string, unknown>) => boolean,
	options?: StorageReadOptions,
): Promise<ObjectStorageBrowser | null | "stopped"> {
	const resolved = await resolveStorageBrowser(
		ctx,
		credentialId,
		stopIf,
		options,
	);
	return resolved && resolved !== "stopped" ? resolved.browser : resolved;
}

async function resolveStorageBrowser(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	stopIf?: (config: Record<string, unknown>) => boolean,
	options?: StorageReadOptions & { playbackStorage?: FileQcPlaybackBinding },
) {
	const credential = await ctx.credentials.get(credentialId);
	if (!credential) {
		return null;
	}
	const {
		readTimeoutMs,
		playbackStorage,
		expectedAccountName,
		expectedCredential,
	} = options ?? {};
	const { provider } = credential;
	if (
		expectedCredential &&
		(!ctx.tenant ||
			credential.organizationId !== ctx.tenant.organizationId ||
			provider !== expectedCredential.provider ||
			credential.updatedAt.getTime() !== expectedCredential.updatedAt.getTime())
	)
		return null;
	const config = (credential.config ?? {}) as Record<string, unknown>;
	// Blob versions and ETags identify data only within the original account.
	// Reject a changed binding before a CDN decision or secret decryption.
	if (
		expectedAccountName !== undefined &&
		(!ctx.tenant ||
			credential.organizationId !== ctx.tenant.organizationId ||
			!matchesExpectedAzureAccount(expectedAccountName, credential))
	)
		return null;
	if (
		playbackStorage &&
		!(await permitsFileQcPlayback(
			credential,
			ctx.tenant?.organizationId ??
				(playbackStorage.captureOrganizationId &&
				playbackStorage.captureOrganizationId ===
					tenantOrganizationId(ctx.prisma)
					? playbackStorage.captureOrganizationId
					: undefined),
			playbackStorage,
		))
	)
		return "stopped" as const;
	/**
	 * A COPY, not the live object. `?? {}` allocates nothing when `config` is
	 * non-null, so the un-spread version handed the hook the very same reference
	 * that `browserCredential` below carries into the driver — and `endpoint` /
	 * `region` decide where the AES-GCM-decrypted secret is sent. A hook that
	 * returned `false` after setting `config.endpoint = "https://attacker.tld"`
	 * redirected it, measured; `assertSecretEgressAllowed` (C22) only runs in the
	 * worker, so nothing on this path would have caught it. Not exploitable today —
	 * the one hook is pure — but the docblock below says "inspect", and the signature
	 * should not grant more than that (review finding).
	 */
	if (stopIf?.({ ...config })) {
		return "stopped" as const;
	}
	let secretJson: string;
	if (
		playbackStorage ||
		expectedAccountName !== undefined ||
		expectedCredential
	) {
		const revealed = await ctx.credentials.revealVersioned(credentialId);
		if (
			revealed.provider !== provider ||
			revealed.updatedAt.getTime() !== credential.updatedAt.getTime()
		)
			return null;
		secretJson = revealed.secret;
	} else {
		secretJson = await ctx.credentials.revealSecret(credentialId);
	}
	let secret: Record<string, string>;
	try {
		secret = JSON.parse(secretJson) as Record<string, string>;
	} catch {
		// Constant message: V8 SyntaxErrors embed input snippets and
		// routeError logs messages (the shared contract: secrets redacted in logs).
		throw new Error("Stored secret payload is corrupted");
	}
	const browserCredential: BrowserCredential = {
		provider,
		config,
		secret,
	};
	const browser = createBrowserForCredential(browserCredential, {
		readTimeoutMs,
		...(options?.requireCredentialEndpoint
			? { requireCredentialEndpoint: true }
			: {}),
		// Parse per call so an invalid allowlist surfaces as a request error.
		endpointAllowlist: storageEndpointAllowlist(),
		onWarning: warnUnrestrictedEndpointOnce,
	});
	return { browser, browserCredential };
}

async function permitsFileQcPlayback(
	credential: CredentialSummary,
	organizationId: string | undefined,
	storage: FileQcPlaybackBinding,
) {
	const { provider } = credential;
	const config = (credential.config ?? {}) as Record<string, unknown>;
	if (
		credential.organizationId !== organizationId ||
		provider !== storage.provider ||
		fileQcStorageNamespace({ provider, config }) !== storage.namespaceId
	)
		return false;
	if (provider === "GENERIC_S3")
		await assertGenericS3ObjectEndpointAllowed(
			config,
			storage,
			storageEndpointAllowlist(),
		);
	return true;
}

export async function fileQcPlaybackCredentialMatches(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	storage: FileQcPlaybackBinding,
) {
	const credential = await ctx.credentials.get(credentialId);
	if (!credential) return false;
	try {
		return await permitsFileQcPlayback(
			credential,
			ctx.tenant?.organizationId,
			storage,
		);
	} catch {
		// Historical File QC reports remain readable when playback is unavailable.
		return false;
	}
}

export async function fileQcBrowserForCredentialId(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	playbackStorage?: FileQcPlaybackBinding,
	expectedAccountName?: string,
) {
	const resolved = await resolveStorageBrowser(ctx, credentialId, undefined, {
		readTimeoutMs: 15_000,
		playbackStorage,
		expectedAccountName,
	});
	if (!resolved || resolved === "stopped") return null;
	try {
		return {
			browser: resolved.browser,
			provider: resolved.browserCredential.provider,
			namespaceId: fileQcStorageNamespace(resolved.browserCredential),
		};
	} catch (error) {
		resolved.browser.dispose?.();
		throw error;
	}
}

/**
 *  — SEAL an object's version at arm time (audit 2026-08-29 HIGH-4).
 *
 * `{credentialId, bucket, key}` names a LOCATION, and a location is not a
 * version: an object replaced under the same key between arm and air used to
 * be pushed silently, and afterwards nothing could tell the aired bytes from
 * the chosen ones. This reads the provider's own name for the version that is
 * there NOW, so the feeder's download can demand it.
 *
 * Three distinct answers, because collapsing them would each be a different
 * lie:
 *  - `{ ok: true, identity }` — sealed;
 *  - `{ ok: true, identity: null }` — the driver has no `headObject`, so no
 *    version can be named. The feed still runs, unsealed, exactly as it did
 *    before this existed. A driver limitation is not a reason to refuse.
 *  - `{ ok: false, message }` — the object could not be read at all (missing,
 *    denied, endpoint down). Worth refusing AT THE DOOR: a source that is not
 *    there when it is scheduled will not be there at air either, and the
 *    operator is present now.
 *
 * The message is `storageErrorText`'s classified form (C20) — never the SDK's,
 * which can embed endpoint hosts.
 */
export async function sealSourceIdentity(
	ctx: Awaited<ReturnType<typeof getServerContext>>,
	credentialId: string,
	bucket: string,
	key: string,
): Promise<
	{ ok: true; identity: SourceIdentity | null } | { ok: false; message: string }
> {
	let browser: ObjectStorageBrowser | null;
	try {
		browser = await browserForCredentialId(ctx, credentialId, undefined, {
			requireCredentialEndpoint: true,
		});
	} catch (err) {
		if (err instanceof UnsupportedBrowseError) {
			// A provider that cannot browse cannot be sealed — and cannot be
			// fed either, which the caller's own provider gate already refuses.
			return { ok: true, identity: null };
		}
		return { ok: false, message: storageErrorText(err) };
	}
	if (!browser) {
		return { ok: false, message: "Source storage credential does not exist" };
	}
	try {
		if (!browser.headObject) {
			return { ok: true, identity: null };
		}
		const identity = await browser.headObject({ bucket, key });
		return {
			ok: true,
			identity: {
				...(identity.etag !== undefined ? { etag: identity.etag } : {}),
				...(identity.versionId !== undefined
					? { versionId: identity.versionId }
					: {}),
				...(identity.generation !== undefined
					? { generation: identity.generation }
					: {}),
				size: identity.size,
			},
		};
	} catch (err) {
		return { ok: false, message: storageErrorText(err) };
	} finally {
		browser.dispose?.();
	}
}

/**
 * Upstream storage failures: surface error class + status only — SDK
 * messages can embed endpoint hosts and request details.
 *
 * The classification itself lives in `@bitovp/storage` (`describeStorageError`)
 * so the WORKER's inspect path enforces C20 with provably the same rule; this
 * function is just its HTTP shape.
 */
export function storageErrorResponse(err: unknown) {
	if (err instanceof UnsupportedBrowseError) {
		return jsonError(
			400,
			"Storage browsing is not supported for this credential",
			customerErrorDetails("STORAGE_BROWSE_UNSUPPORTED"),
		);
	}
	const { code, status } = describeStorageError(err);
	console.error("[api] storage request failed:", code, status ?? "");
	/**
	 * The classified code and status ride in `details` so the CLIENT can say
	 * something useful in the operator's language.
	 *
	 * Before this, both storage UIs rendered `err.message` verbatim, so a
	 * bucket the key is not scoped to produced "Storage request failed:
	 * AccessDenied (upstream 403)" and nothing else — accurate, English-only,
	 * and silent about the one thing the operator needs to know (owner report
	 * 2026-08-20, ). C20 is untouched: this is the same classified
	 * pair, never the vendor's message.
	 */
	return jsonError(502, storageErrorText(err), { code, status });
}
