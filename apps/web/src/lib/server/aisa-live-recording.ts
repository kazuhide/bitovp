import "server-only";
import { randomUUID } from "node:crypto";
import { aisaFinalizationProofSchema } from "@bitovp/core";
import { z } from "zod";
import {
	type AisaAnalysis,
	aisaAnalysisSchema,
} from "@/lib/aisa-live/contracts";
import {
	AISA_RECORDING_MAX_FRAGMENTS,
	AISA_RECORDING_MAX_PLAYLIST_BYTES,
	type AisaRecordingErrorCode,
} from "@/lib/aisa-live/recording-limits";
import { parseAisaRecordingMediaPlaylist } from "@/lib/aisa-live/recording-timeline";
import {
	bindPassiveRequestUrl,
	EXPECTED_ORGANIZATION_QUERY,
	passiveOrganizationBinding,
	requestOrganizationId,
} from "@/lib/passive-request";
import { aisaLiveAccessAllowed } from "./aisa-live-access";
import { aisaLivePreviewEnabled } from "./aisa-live-sdk";
import { getServerContext, type ServerContext } from "./context";
import { readBoundedBody } from "./request-body";

const MAX_UPSTREAM_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_PROVIDER_JSON_BYTES = 256 * 1024;
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const TOKEN_LIFETIME_MS = 5 * 60 * 1000;
// Each segment may also carry a distinct initialization object.
const MAX_ASSETS = AISA_RECORDING_MAX_FRAGMENTS * 2;
const MEDIA_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PLATFORM_ORIGIN = "https://api.bitmovin.com";
const LIVE_ANALYSES_PATH = "/v1/ai-scene-analysis/live-analyses";
const PLAYLIST_CACHE_LIFETIME_MS = 30_000;
const PLAYLIST_CACHE_MARGIN_MS = 5_000;
const MAX_CACHED_PLAYLIST_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_PLAYLISTS = 8;
const HLS_VARIANT_TAG = "#EXT-X-STREAM-INF:";
const HLS_MEDIA_TAG = "#EXT-X-MEDIA:";
const HLS_DEFINE_TAG = "#EXT-X-DEFINE:";
const HLS_RENDITION_TYPES = new Set([
	"AUDIO",
	"VIDEO",
	"SUBTITLES",
	"CLOSED-CAPTIONS",
]);
const finalizedPlaylists = new Map<
	string,
	{ url: string; text: string; bytes: number; expires: number }
>();
let cachedPlaylistBytes = 0;
// One opaque token bounds invalidation state. An unrelated status transition may
// skip an in-flight fill, but leaves existing entries for other scopes intact.
let playlistGeneration = Symbol();
const uuid = z.uuid();
const mediaDescriptorSchema = z.object({ hlsUrl: z.string().min(1).max(4096) });
const providerEnvelopeSchema = z.object({
	data: z.object({ result: z.unknown() }),
});
const providerErrorSchema = z.object({
	data: z.object({ developerMessage: z.string() }),
});
const claimSchema = z.strictObject({
	url: z.string().min(1).max(4096),
	expires: z.number().int().positive(),
	depth: z.number().int().min(0).max(3),
});
type Scope = {
	ctx: ServerContext;
	accountId: string;
	analysisId: string;
	encodingId: string;
	organizationId: string;
};
type PlatformAuth = { apiKey: string; tenantOrgId: string | null };

class RecordingError extends Error {
	constructor(
		readonly status: number,
		readonly code?: AisaRecordingErrorCode,
	) {
		super("AISA recording unavailable");
	}
}

const headers = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};
const fail = (status: number, code?: AisaRecordingErrorCode) =>
	Response.json(
		{
			error:
				status === 404
					? "Not found"
					: status === 403 || status === 410
						? "Recording link is invalid or expired"
						: "AISA recording unavailable",
			...(code ? { code } : {}),
		},
		{ status, headers },
	);

/** Only the Google recording namespace observed in the provider recording contract is accepted. */
export function validateAisaRecordingUrl(
	value: string,
	analysisId: string,
): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new RecordingError(502);
	}
	let path: string;
	try {
		path = decodeURIComponent(url.pathname);
	} catch {
		throw new RecordingError(502);
	}
	const prefix = `/aisa-live-recordings-prod/live/${analysisId}/`;
	const signatures = url.searchParams.getAll("X-Goog-Signature");
	if (
		!uuid.safeParse(analysisId).success ||
		value.length > 4096 ||
		url.protocol !== "https:" ||
		url.hostname !== "storage.googleapis.com" ||
		(url.port && url.port !== "443") ||
		url.username ||
		url.password ||
		url.hash ||
		signatures.length !== 1 ||
		!signatures[0] ||
		!path.startsWith(prefix) ||
		path !== url.pathname ||
		path.includes("%") ||
		path.split("/").some((part) => part === "." || part === "..") ||
		!/^[A-Za-z0-9_./-]+\.(?:m3u8|mp4|m4s|ts|aac)$/.test(path)
	)
		throw new RecordingError(502);
	return url;
}

/** Only authenticated playlists beneath the requested Analysis's media route. */
function analysisPlaylistUrl(value: string, analysisId: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new RecordingError(502, "RECORDING_UNAVAILABLE");
	}
	const prefix = `${LIVE_ANALYSES_PATH}/${analysisId}/media/`;
	if (
		value.length > 4096 ||
		url.href !== value ||
		url.origin !== PLATFORM_ORIGIN ||
		url.username ||
		url.password ||
		url.hash ||
		!url.pathname.startsWith(prefix) ||
		!/^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.m3u8$/.test(
			url.pathname.slice(prefix.length),
		)
	)
		throw new RecordingError(502, "RECORDING_UNAVAILABLE");
	return url;
}

function recordingReference(
	value: string,
	analysisId: string,
	source?: URL,
): URL {
	if (value.startsWith(`${PLATFORM_ORIGIN}/`))
		return analysisPlaylistUrl(value, analysisId);
	if (
		source?.origin === PLATFORM_ORIGIN &&
		/^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.m3u8$/.test(value)
	)
		return analysisPlaylistUrl(new URL(value, source).href, analysisId);
	return validateAisaRecordingUrl(value, analysisId);
}

function aad(scope: Scope) {
	return [
		"aisa-recording-v1",
		scope.organizationId,
		scope.accountId,
		scope.analysisId,
		scope.encodingId,
	].join(":");
}

function removePlaylist(key: string) {
	const entry = finalizedPlaylists.get(key);
	if (entry) cachedPlaylistBytes -= entry.bytes;
	finalizedPlaylists.delete(key);
}

function cachedPlaylist(key: string, url: string) {
	for (const [candidate, entry] of finalizedPlaylists)
		if (entry.expires <= Date.now()) removePlaylist(candidate);
	const entry = finalizedPlaylists.get(key);
	if (entry?.url !== url) {
		removePlaylist(key);
		return undefined;
	}
	finalizedPlaylists.delete(key);
	finalizedPlaylists.set(key, entry);
	return entry.text;
}

function retainPlaylist(
	key: string,
	url: string,
	text: string,
	expires: number,
) {
	const bytes = Buffer.byteLength(text);
	if (expires <= Date.now() || bytes > MAX_CACHED_PLAYLIST_BYTES) return;
	removePlaylist(key);
	while (
		finalizedPlaylists.size >= MAX_CACHED_PLAYLISTS ||
		cachedPlaylistBytes + bytes > MAX_CACHED_PLAYLIST_BYTES
	) {
		const oldest = finalizedPlaylists.keys().next().value;
		if (oldest === undefined) return;
		removePlaylist(oldest);
	}
	finalizedPlaylists.set(key, { url, text, bytes, expires });
	cachedPlaylistBytes += bytes;
}

/** Cache eligibility is deliberately narrower than the proxy's accepted HLS. */
function finalPlaylistExpiry(text: string, analysisId: string, now: number) {
	try {
		if (!parseAisaRecordingMediaPlaylist(text).endList) return null;
	} catch {
		// Untrusted timelines remain proxyable, but must not receive a reuse lease.
		return null;
	}
	const lines = text.trimEnd().split(/\r?\n/);
	if (lines[0] !== "#EXTM3U" || lines.at(-1) !== "#EXT-X-ENDLIST") return null;
	let targetDuration = 0;
	let endLists = 0;
	let segments = 0;
	let pendingSegment = false;
	const singletonTags = new Set<string>();
	let expires = now + PLAYLIST_CACHE_LIFETIME_MS;
	for (const [index, line] of lines.entries()) {
		if (!line || (index === 0 && line === "#EXTM3U")) continue;
		const references: string[] = [];
		if (!line.startsWith("#")) {
			if (!pendingSegment) return null;
			pendingSegment = false;
			segments++;
			references.push(line);
		} else if (line.startsWith("#EXTINF:")) {
			const duration = /^#EXTINF:(\d+(?:\.\d+)?),[^\r\n]*$/.exec(line);
			if (
				pendingSegment ||
				!duration ||
				!Number.isFinite(Number(duration[1])) ||
				!(Number(duration[1]) > 0) ||
				Math.round(Number(duration[1])) > targetDuration
			)
				return null;
			pendingSegment = true;
		} else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
			if (targetDuration || !/^#EXT-X-TARGETDURATION:[1-9]\d*$/.test(line))
				return null;
			targetDuration = Number(line.slice(line.indexOf(":") + 1));
			if (!Number.isSafeInteger(targetDuration)) return null;
		} else if (line === "#EXT-X-ENDLIST") {
			if (pendingSegment || index !== lines.length - 1) return null;
			endLists++;
		} else if (line.startsWith("#EXT-X-MAP:")) {
			if (!/^#EXT-X-MAP:URI="[^"]+"(?:,BYTERANGE="\d+(?:@\d+)?")?$/.test(line))
				return null;
		} else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
			const date = line.slice(line.indexOf(":") + 1);
			if (
				!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
					date,
				) ||
				!Number.isFinite(Date.parse(date))
			)
				return null;
		} else if (line.startsWith("#EXT")) {
			if (
				!/^#EXT-X-(?:VERSION:[1-9]\d*|MEDIA-SEQUENCE:\d+|INDEPENDENT-SEGMENTS)$/.test(
					line,
				)
			)
				return null;
			const tag = line.split(":")[0] ?? "";
			if (
				singletonTags.has(tag) ||
				(tag === "#EXT-X-MEDIA-SEQUENCE" && (segments || pendingSegment))
			)
				return null;
			singletonTags.add(tag);
		}
		for (const match of line.matchAll(/\bURI="([^"]*)"/g))
			references.push(match[1] ?? "");
		for (const reference of references) {
			const url = validateAisaRecordingUrl(reference, analysisId);
			if (url.pathname.endsWith(".m3u8")) return null;
			const params = url.searchParams;
			if (
				[
					"X-Goog-Algorithm",
					"X-Goog-Date",
					"X-Goog-Expires",
					"X-Goog-Signature",
				].some((name) => params.getAll(name).length !== 1) ||
				params.get("X-Goog-Algorithm") !== "GOOG4-RSA-SHA256" ||
				!params.get("X-Goog-Signature")
			)
				return null;
			const date = params.get("X-Goog-Date") ?? "";
			const lifetime = params.get("X-Goog-Expires") ?? "";
			if (!/^\d{8}T\d{6}Z$/.test(date) || !/^\d+$/.test(lifetime)) return null;
			const issued = Date.parse(
				`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
			);
			if (
				!Number.isFinite(issued) ||
				new Date(issued)
					.toISOString()
					.replaceAll(/[-:]/g, "")
					.replace(".000", "") !== date ||
				issued > now ||
				!Number.isSafeInteger(Number(lifetime)) ||
				Number(lifetime) < 1 ||
				Number(lifetime) > 604800
			)
				return null;
			const signedUntil =
				issued + Number(lifetime) * 1000 - PLAYLIST_CACHE_MARGIN_MS;
			if (signedUntil <= now) return null;
			expires = Math.min(expires, signedUntil);
		}
	}
	return targetDuration && segments && endLists === 1 && !pendingSegment
		? expires
		: null;
}

async function issue(scope: Scope, url: string, depth: number) {
	if (depth > 3) throw new RecordingError(502);
	const expires = Date.now() + TOKEN_LIFETIME_MS;
	const encrypted = await scope.ctx.cipher.encrypt(
		JSON.stringify({ url, expires, depth }),
		aad(scope),
	);
	const token = Buffer.from(encrypted).toString("base64url");
	return {
		path: bindPassiveRequestUrl(
			`/api/live/analyses/${scope.analysisId}/recording/media?bitmovinAccountId=${scope.accountId}&encodingId=${scope.encodingId}&token=${token}`,
			scope.organizationId,
		),
		expires,
	};
}

async function open(scope: Scope, token: string) {
	if (token.length > 12000 || !/^[A-Za-z0-9_-]+$/.test(token))
		throw new RecordingError(403);
	try {
		const clear = await scope.ctx.cipher.decrypt(
			Buffer.from(token, "base64url").toString("utf8"),
			aad(scope),
		);
		const claim = claimSchema.parse(JSON.parse(clear));
		if (
			claim.expires <= Date.now() ||
			claim.expires > Date.now() + TOKEN_LIFETIME_MS + 1000
		)
			throw new RecordingError(410);
		return claim;
	} catch (error) {
		if (error instanceof RecordingError) throw error;
		throw new RecordingError(403);
	}
}

function hlsAttributes(list: string) {
	const attributes = new Map<string, string>();
	for (const [, name, value] of list.matchAll(
		/(?:^|,)[ \t]*([A-Z0-9-]+)=("[^"]*"|[^",]*)(?=,|$)/gy,
	)) {
		if (name && value) attributes.set(name, value);
	}
	return attributes;
}

function hlsQuotedValue(
	attribute: string | undefined,
	variables: ReadonlyMap<string, string>,
	maxCharacters = MAX_UPSTREAM_MANIFEST_BYTES,
) {
	if (!attribute?.startsWith('"')) return;
	const value = attribute.slice(1, -1);
	let characters = value.length;
	let unresolved = false;
	const resolved = value.replace(
		/\{\$([A-Za-z0-9_-]+)\}/g,
		(reference, name: string) => {
			const substitution = variables.get(name);
			if (substitution === undefined) {
				unresolved = true;
				return reference;
			}
			characters += substitution.length - reference.length;
			if (characters > maxCharacters)
				throw new RecordingError(502, "RECORDING_TOO_LARGE");
			return substitution;
		},
	);
	if (characters > maxCharacters)
		throw new RecordingError(502, "RECORDING_TOO_LARGE");
	return unresolved ? undefined : resolved;
}

function hlsRenditionGroups(
	lines: string[],
	primaryIndex: number,
	playbackUrl: string,
) {
	if (primaryIndex < 0) return;
	const playbackQuery = new URL(playbackUrl).searchParams;
	const groups = new Map<string, string>();
	const variables = new Map<string, string>();
	// Bound expanded definitions as well as the original playlist body.
	let remainingCharacters = MAX_UPSTREAM_MANIFEST_BYTES;
	for (const [index, line] of lines.entries()) {
		if (index === primaryIndex) {
			const attributes = hlsAttributes(line.slice(HLS_VARIANT_TAG.length));
			for (const type of HLS_RENDITION_TYPES) {
				const group = hlsQuotedValue(attributes.get(type), variables);
				if (group !== undefined) groups.set(type, group);
			}
		}
		if (!line.startsWith(HLS_DEFINE_TAG)) continue;
		const attributes = hlsAttributes(line.slice(HLS_DEFINE_TAG.length));
		if (attributes.has("IMPORT")) continue;
		const queryAttribute = attributes.get("QUERYPARAM");
		const nameAttribute = queryAttribute ?? attributes.get("NAME");
		if (!nameAttribute) continue;
		const name = hlsQuotedValue(nameAttribute, variables);
		if (!name || !/^[A-Za-z0-9_-]+$/.test(name) || variables.has(name))
			continue;
		const valueBudget =
			remainingCharacters - (nameAttribute.includes("{$") ? name.length : 0);
		const value =
			queryAttribute === undefined
				? hlsQuotedValue(attributes.get("VALUE"), variables, valueBudget)
				: (playbackQuery.get(name) ?? undefined);
		if (value === undefined) continue;
		if (value.length > valueBudget)
			throw new RecordingError(502, "RECORDING_TOO_LARGE");
		variables.set(name, value);
		remainingCharacters = valueBudget - value.length;
	}
	// hls.js parses the primary variant in order, then reads media with the full variable list.
	return { groups, variables };
}

/** URI rewriting accepts provider references only; a browser never supplies an upstream URL. */
async function rewrite(
	text: string,
	scope: Scope,
	source: URL,
	depth: number,
	playbackUrl: string,
) {
	if (
		!/^#EXTM3U(?:\r?\n|$)/.test(text) ||
		depth > 3 ||
		Buffer.byteLength(text) > MAX_UPSTREAM_MANIFEST_BYTES
	)
		throw new RecordingError(502);
	const assets = new Map<string, string>();
	let expires = Number.POSITIVE_INFINITY;
	const path = async (value: string) => {
		if (assets.has(value)) return assets.get(value) as string;
		if (assets.size >= MAX_ASSETS)
			throw new RecordingError(502, "RECORDING_TOO_LARGE");
		const url = recordingReference(value, scope.analysisId, source);
		const result = await issue(scope, url.href, depth + 1);
		assets.set(value, result.path);
		expires = Math.min(expires, result.expires);
		return result.path;
	};
	const sourceLines = text.split(/\r?\n/);
	// Pin playback to the first variant inspected by the timeline reader.
	const primaryIndex = sourceLines.findIndex((line) =>
		line.startsWith(HLS_VARIANT_TAG),
	);
	const renditions = hlsRenditionGroups(sourceLines, primaryIndex, playbackUrl);
	const lines: string[] = [];
	let bytes = 0;
	let segments = 0;
	let omitVariantUri = false;
	const append = (line: string) => {
		bytes += Buffer.byteLength(line) + Number(lines.length > 0);
		if (bytes > AISA_RECORDING_MAX_PLAYLIST_BYTES)
			throw new RecordingError(502, "RECORDING_TOO_LARGE");
		lines.push(line);
	};
	for (const [index, line] of sourceLines.entries()) {
		if (!line.trim()) {
			append("");
			continue;
		}
		if (!line.startsWith("#")) {
			segments++;
			if (segments > AISA_RECORDING_MAX_FRAGMENTS)
				throw new RecordingError(502, "RECORDING_TOO_LARGE");
			const rewritten = await path(line);
			if (!omitVariantUri) append(rewritten);
			omitVariantUri = false;
			continue;
		}
		const variant = line.startsWith(HLS_VARIANT_TAG);
		if (variant) omitVariantUri = index !== primaryIndex;
		let replaced = line;
		for (const match of line.matchAll(/\bURI="([^"]*)"/g))
			replaced = replaced.replace(
				match[0],
				`URI="${await path(match[1] ?? "")}"`,
			);
		if (
			/https?:\/\/|(?:^|[^:])\/\//i.test(replaced) ||
			/\bURI=(?!")/.test(replaced)
		)
			throw new RecordingError(502);
		if (variant && omitVariantUri) continue;
		if (renditions && line.startsWith(HLS_MEDIA_TAG)) {
			const attributes = hlsAttributes(line.slice(HLS_MEDIA_TAG.length));
			const expectedGroup = renditions.groups.get(attributes.get("TYPE") ?? "");
			if (expectedGroup === undefined) continue;
			const group = hlsQuotedValue(
				attributes.get("GROUP-ID"),
				renditions.variables,
			);
			if (expectedGroup !== group) continue;
		}
		append(replaced);
	}
	return { text: lines.join("\n"), expires };
}

function platformFetch(
	url: string,
	auth: PlatformAuth,
	signal: AbortSignal,
	method = "GET",
) {
	return fetch(url, {
		method,
		headers: {
			"X-Api-Key": auth.apiKey,
			"Correlation-Id": randomUUID(),
			...(auth.tenantOrgId ? { "X-Tenant-Org-Id": auth.tenantOrgId } : {}),
		},
		redirect: "error",
		cache: "no-store",
		signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
	});
}

function analysisUrl(analysisId: string) {
	return `${PLATFORM_ORIGIN}${LIVE_ANALYSES_PATH}/${analysisId}`;
}

async function providerJson(response: Response): Promise<unknown> {
	try {
		const bytes = await readBoundedBody(response, MAX_PROVIDER_JSON_BYTES);
		if (bytes === null) return null;
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return null;
	}
}

async function providerResult(response: Response) {
	upstreamStatus(response);
	const parsed = providerEnvelopeSchema.safeParse(await providerJson(response));
	if (!parsed.success) throw new RecordingError(502, "RECORDING_UNAVAILABLE");
	return parsed.data.data.result;
}

async function scopeFor(
	req: Request,
	analysisId: string,
	media: boolean,
	ctx: ServerContext,
): Promise<{
	scope: Scope;
	token: string | null;
	status: AisaAnalysis["status"];
	auth: PlatformAuth;
	cacheGeneration: symbol;
}> {
	if (!uuid.safeParse(analysisId).success) throw new RecordingError(400);
	const url = new URL(req.url);
	const allowed = new Set([
		"bitmovinAccountId",
		"encodingId",
		EXPECTED_ORGANIZATION_QUERY,
		...(media ? ["token"] : []),
	]);
	if (
		[...url.searchParams.keys()].some((key) => !allowed.has(key)) ||
		[...allowed].some((key) => url.searchParams.getAll(key).length !== 1)
	)
		throw new RecordingError(400);
	const accountId = url.searchParams.get("bitmovinAccountId");
	const encodingId = url.searchParams.get("encodingId");
	if (
		!accountId ||
		!encodingId ||
		!uuid.safeParse(accountId).success ||
		!uuid.safeParse(encodingId).success
	)
		throw new RecordingError(400);
	const binding = passiveOrganizationBinding(url, req.method);
	if (binding.kind !== "bound") throw new RecordingError(400);
	const organizationId = requestOrganizationId(ctx);
	if (binding.organizationId !== organizationId) throw new RecordingError(409);
	const account = await ctx.bitmovinAccounts.get(accountId);
	if (!account) throw new RecordingError(404);
	const auth = {
		apiKey: await ctx.bitmovinAccounts.revealApiKey(accountId),
		tenantOrgId: account.tenantOrgId ?? null,
	};
	const detail = await platformFetch(analysisUrl(analysisId), auth, req.signal);
	if (detail.status === 404) {
		void detail.body?.cancel().catch(() => {});
		throw new RecordingError(404);
	}
	const current = aisaAnalysisSchema.safeParse(await providerResult(detail));
	if (
		!current.success ||
		current.data.analysisId !== analysisId ||
		current.data.encodingId !== encodingId
	)
		throw new RecordingError(502);
	const scope = { ctx, organizationId, accountId, analysisId, encodingId };
	if (current.data.status !== "FINISHED") {
		removePlaylist(aad(scope));
		playlistGeneration = Symbol();
	}
	return {
		scope,
		token: url.searchParams.get("token"),
		status: current.data.status,
		auth,
		cacheGeneration: playlistGeneration,
	};
}

async function boundedText(response: Response) {
	const bytes = await readBoundedBody(response, MAX_UPSTREAM_MANIFEST_BYTES);
	if (bytes === null) throw new RecordingError(502, "RECORDING_TOO_LARGE");
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new RecordingError(502);
	}
}

async function mediaUnavailable(scope: Scope, status: AisaAnalysis["status"]) {
	if (status === "CREATED" || status === "QUEUED" || status === "RUNNING")
		return new RecordingError(404, "RECORDING_PENDING");
	const run = await scope.ctx.prisma.liveChannelRun.findFirst({
		where: {
			organizationId: scope.organizationId,
			aisaAnalysisId: scope.analysisId,
			bitmovinEncodingId: scope.encodingId,
			liveChannel: { bitmovinAccountId: scope.accountId },
		},
		select: {
			aisaFinalization: true,
			aisaStatus: true,
			aisaObservedAt: true,
			liveChannel: { select: { origin: true } },
		},
	});
	const proof = aisaFinalizationProofSchema.safeParse(run?.aisaFinalization);
	// The terminal observation is an upper bound on when the Analysis ended.
	// A creation time or a result publication timestamp is insufficient.
	let observedAt: number | undefined;
	if (
		proof.success &&
		proof.data.analysisId === scope.analysisId &&
		proof.data.encodingId === scope.encodingId &&
		proof.data.status === status
	) {
		observedAt = Date.parse(proof.data.observedAt);
	} else if (
		run?.aisaFinalization === null &&
		run.liveChannel.origin === "AISA_IMPORTED" &&
		status === "FINISHED" &&
		run.aisaStatus === status
	) {
		// Read-only imports persist their verified observation on the bound run.
		observedAt = run.aisaObservedAt?.getTime();
	}
	if (observedAt !== undefined && Date.now() >= observedAt + MEDIA_RETENTION_MS)
		return new RecordingError(404, "RECORDING_EXPIRED");
	return new RecordingError(404, "RECORDING_UNAVAILABLE");
}

async function analysisMediaPlaylist(
	scope: Scope,
	status: AisaAnalysis["status"],
	auth: PlatformAuth,
	signal: AbortSignal,
) {
	const response = await platformFetch(
		`${analysisUrl(scope.analysisId)}/media`,
		auth,
		signal,
	);
	if (response.status === 404) {
		const error = providerErrorSchema.safeParse(await providerJson(response));
		if (
			error.success &&
			error.data.data.developerMessage === "LIVE_ANALYSIS_MEDIA_NOT_AVAILABLE"
		)
			throw await mediaUnavailable(scope, status);
		throw new RecordingError(404, "RECORDING_UNAVAILABLE");
	}
	const descriptor = mediaDescriptorSchema.safeParse(
		await providerResult(response),
	);
	if (!descriptor.success)
		throw new RecordingError(502, "RECORDING_UNAVAILABLE");
	return analysisPlaylistUrl(descriptor.data.hlsUrl, scope.analysisId);
}

function upstreamStatus(response: Response) {
	if (!response.ok || response.redirected) {
		void response.body?.cancel().catch(() => {});
		throw new RecordingError(
			response.status === 404 ? 404 : 502,
			"RECORDING_UNAVAILABLE",
		);
	}
}

async function handle(
	req: Request,
	run: (ctx: ServerContext) => Promise<Response>,
) {
	if (!aisaLivePreviewEnabled()) return fail(404);
	if (req.method !== "GET" && req.method !== "HEAD") return fail(405);
	if (req.signal.aborted) return fail(408);
	try {
		const ctx = await getServerContext();
		if (!aisaLiveAccessAllowed(ctx.tenant)) return fail(404);
		return await run(ctx);
	} catch (error) {
		if (error instanceof RecordingError)
			return fail(
				error.status,
				error.code ??
					(error.status === 502 ? "RECORDING_UNAVAILABLE" : undefined),
			);
		return req.signal.aborted ? fail(408) : fail(502, "RECORDING_UNAVAILABLE");
	}
}

function playlistResponse(req: Request, text: string) {
	return new Response(req.method === "HEAD" ? null : text, {
		headers: {
			...headers,
			"Content-Type": "application/vnd.apple.mpegurl",
			"Content-Length": String(Buffer.byteLength(text)),
		},
	});
}

export function serveAisaRecording(req: Request, analysisId: string) {
	return handle(req, async (ctx) => {
		const { scope, status, auth, cacheGeneration } = await scopeFor(
			req,
			analysisId,
			false,
			ctx,
		);
		const key = aad(scope);
		const mediaUrl = await analysisMediaPlaylist(
			scope,
			status,
			auth,
			req.signal,
		);
		const retained =
			status === "FINISHED" ? cachedPlaylist(key, mediaUrl.href) : undefined;
		if (retained !== undefined) return playlistResponse(req, retained);
		const response = await platformFetch(mediaUrl.href, auth, req.signal);
		const allowReuse = !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(
			response.headers.get("Cache-Control") ?? "",
		);
		upstreamStatus(response);
		const source = await boundedText(response);
		const rewritten = await rewrite(source, scope, mediaUrl, 0, req.url);
		if (status === "FINISHED" && allowReuse) {
			const expires = finalPlaylistExpiry(source, analysisId, Date.now());
			if (expires !== null && cacheGeneration === playlistGeneration)
				retainPlaylist(
					key,
					mediaUrl.href,
					rewritten.text,
					Math.min(expires, rewritten.expires - PLAYLIST_CACHE_MARGIN_MS),
				);
		}
		return playlistResponse(req, rewritten.text);
	});
}

export function serveAisaRecordingMedia(req: Request, analysisId: string) {
	return handle(req, async (ctx) => {
		const { scope, token, auth } = await scopeFor(req, analysisId, true, ctx);
		if (!token) throw new RecordingError(403);
		const claim = await open(scope, token);
		const url = recordingReference(claim.url, analysisId);
		const range = req.headers.get("Range");
		if (range) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range);
			if (!match || (!match[1] && !match[2])) throw new RecordingError(416);
			const start = match[1] ? Number(match[1]) : null;
			const end = match[2] ? Number(match[2]) : null;
			if (
				(start !== null && !Number.isSafeInteger(start)) ||
				(end !== null && !Number.isSafeInteger(end)) ||
				(start !== null &&
					end !== null &&
					(end < start || end - start + 1 > MAX_MEDIA_BYTES)) ||
				(start === null && (end === null || end <= 0 || end > MAX_MEDIA_BYTES))
			)
				throw new RecordingError(416);
		}
		const response =
			url.origin === PLATFORM_ORIGIN
				? await platformFetch(url.href, auth, req.signal, req.method)
				: await fetch(url.href, {
						method: req.method,
						headers: range ? { Range: range } : {},
						redirect: "error",
						cache: "no-store",
						signal: AbortSignal.any([req.signal, AbortSignal.timeout(20000)]),
					});
		if (
			url.origin !== PLATFORM_ORIGIN &&
			(response.status === 401 || response.status === 403)
		) {
			void response.body?.cancel().catch(() => {});
			removePlaylist(aad(scope));
			playlistGeneration = Symbol();
			throw new RecordingError(403);
		}
		upstreamStatus(response);
		if (url.pathname.endsWith(".m3u8")) {
			if (req.method === "HEAD") {
				void response.body?.cancel().catch(() => {});
				return new Response(null, {
					headers: {
						...headers,
						"Content-Type": "application/vnd.apple.mpegurl",
					},
				});
			}
			return new Response(
				(
					await rewrite(
						await boundedText(response),
						scope,
						url,
						claim.depth,
						req.url,
					)
				).text,
				{
					headers: {
						...headers,
						"Content-Type": "application/vnd.apple.mpegurl",
					},
				},
			);
		}
		const type = url.pathname.endsWith(".ts")
			? "video/mp2t"
			: url.pathname.endsWith(".aac")
				? "audio/aac"
				: "video/mp4";
		const safeHeaders: Record<string, string> = {
			...headers,
			"Content-Type": type,
			"Accept-Ranges": "bytes",
		};
		const length = response.headers.get("Content-Length");
		if (length && /^\d+$/.test(length)) safeHeaders["Content-Length"] = length;
		const contentRange = response.headers.get("Content-Range");
		let rangeLength: number | undefined;
		if (response.status === 206) {
			const match = contentRange
				? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange)
				: null;
			if (!match) throw new RecordingError(502);
			const from = Number(match[1]),
				to = Number(match[2]),
				total = Number(match[3]);
			if (
				![from, to, total].every(Number.isSafeInteger) ||
				to < from ||
				total <= to ||
				to - from + 1 > MAX_MEDIA_BYTES
			)
				throw new RecordingError(502);
			rangeLength = to - from + 1;
			safeHeaders["Content-Range"] = contentRange || "";
		}
		if (req.method === "HEAD") {
			void response.body?.cancel().catch(() => {});
			return new Response(null, {
				status: response.status,
				headers: safeHeaders,
			});
		}
		const bytes = await readBoundedBody(response, MAX_MEDIA_BYTES);
		if (
			bytes === null ||
			(rangeLength !== undefined && bytes.length !== rangeLength)
		)
			throw new RecordingError(502);
		safeHeaders["Content-Length"] = String(bytes.length);
		return new Response(Buffer.from(bytes), {
			status: response.status,
			headers: safeHeaders,
		});
	});
}
