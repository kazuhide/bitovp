export const EXPECTED_ORGANIZATION_QUERY = "expectedOrganizationId";
const UUID = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
const ORGANIZATION_ID = new RegExp(`^${UUID}$`);
const LIVE_CLIP_ID = "[A-Za-z0-9][A-Za-z0-9_.-]{0,199}";
const PASSIVE_PATH = new RegExp(
	`^/api/(?:library/(?:(?:sources|media-versions|artifacts|image-assets)/${UUID}/media|artifacts/${UUID}/download)|file-qc/jobs/${UUID}/(?:report|preview|findings/${UUID}/(?:thumbnail|preview))|vmaf-jobs/${UUID}/preview|encoding-jobs/${UUID}/(?:qc-report|standalone-analysis/(?:metadata|render-[A-Za-z0-9_-]{1,120}))|live/analyses/${UUID}/(?:recording(?:/media)?|clips/${LIVE_CLIP_ID}/renders/${LIVE_CLIP_ID}/media)|vod/input-previews/${UUID}/content)$`,
);
const LIBRARY_MEDIA_PATH = new RegExp(`^/api/library/sources/${UUID}/media$`);
const CANONICAL_UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const MOQ_PASSIVE_PATH = new RegExp(
	`^/api/(?:player-assets/moq|live-channels/${CANONICAL_UUID}/runs/${CANONICAL_UUID}/moq-observations/${CANONICAL_UUID}/archive)$`,
);

const VOD_CLIP_PASSIVE_PATH = new RegExp(
	`^/api/library/${UUID}/(?:clip-analyses(?:/destinations)?|clip-renders/${UUID}/[A-Za-z0-9_-]{1,120})$`,
);

/** These read routes may carry the document organization in their URL. */
export function passiveRequestPath(pathname: string, method: string) {
	return (
		(method === "GET" || method === "HEAD") &&
		(PASSIVE_PATH.test(pathname) ||
			MOQ_PASSIVE_PATH.test(pathname) ||
			VOD_CLIP_PASSIVE_PATH.test(pathname))
	);
}

export type PassiveOrganizationBinding =
	| { kind: "absent" }
	| { kind: "invalid" }
	| { kind: "bound"; organizationId: string };

export function passiveOrganizationBinding(
	url: URL,
	method: string,
): PassiveOrganizationBinding {
	if (!passiveRequestPath(url.pathname, method)) return { kind: "absent" };
	if (
		MOQ_PASSIVE_PATH.test(url.pathname) &&
		[...url.searchParams.keys()].some(
			(key) => key !== EXPECTED_ORGANIZATION_QUERY,
		)
	)
		return { kind: "invalid" };
	const values = url.searchParams.getAll(EXPECTED_ORGANIZATION_QUERY);
	if (!values.length) return { kind: "absent" };
	const value = values[0];
	return values.length === 1 && value && ORGANIZATION_ID.test(value)
		? { kind: "bound", organizationId: value }
		: { kind: "invalid" };
}

/** A consistency assertion, never an authentication credential or an organization selector. */
export function bindPassiveRequestUrl(value: string, organizationId: string) {
	const url = relativePassiveUrl(value);
	if (!url || !ORGANIZATION_ID.test(organizationId))
		throw new Error("Invalid passive request binding");
	const binding = passiveOrganizationBinding(url, "GET");
	if (
		binding.kind === "invalid" ||
		(binding.kind === "bound" && binding.organizationId !== organizationId)
	)
		throw new Error("Conflicting passive request binding");
	url.searchParams.set(EXPECTED_ORGANIZATION_QUERY, organizationId);
	return `${url.pathname}${url.search}`;
}

function relativePassiveUrl(value: string): URL | null {
	if (!value.startsWith("/") || value.startsWith("//")) return null;
	const url = new URL(value, "http://passive.invalid");
	if (
		url.origin !== "http://passive.invalid" ||
		url.hash ||
		url.pathname !== value.split("?")[0] ||
		!passiveRequestPath(url.pathname, "GET")
	)
		return null;
	return url;
}

/** Only independent HTTP(S) references can be used without a verified storage
 * locator. An old absolute console URL is still an internal playback route. */
export function isPublicLibraryPlaybackUrl(value: string) {
	try {
		const url = new URL(value);
		return (
			(url.protocol === "https:" || url.protocol === "http:") &&
			!url.username &&
			!url.password &&
			!passiveRequestPath(url.pathname, "GET")
		);
	} catch {
		return false;
	}
}

/** Keep catalog classification and one-byte diagnostics on the same exact local media route. */
export function isLibraryMediaUrl(value: string) {
	const url = relativePassiveUrl(value);
	if (!url || !LIBRARY_MEDIA_PATH.test(url.pathname)) return false;
	const key = url.searchParams.get("key");
	return (
		url.searchParams.getAll("key").length === 1 &&
		key !== null &&
		key.length <= 160 &&
		/^[A-Za-z0-9_.!~*'()%:-]+$/.test(key) &&
		[...url.searchParams.keys()].every(
			(name) => name === "key" || name === EXPECTED_ORGANIZATION_QUERY,
		) &&
		passiveOrganizationBinding(url, "GET").kind !== "invalid"
	);
}

/** Require the organization resolved by the server request before producing a native URL. */
export function requestOrganizationId(ctx: {
	tenant?: { organizationId: string };
}): string {
	const organizationId = ctx.tenant?.organizationId;
	if (!organizationId || !ORGANIZATION_ID.test(organizationId))
		throw new Error("Authenticated organization is unavailable");
	return organizationId;
}
