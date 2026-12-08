import { z } from "zod";
import { isPrivateOrLoopbackHost } from "../verify/live-evidence";

export const ORIGIN_PLAYBACK_URL_REQUIREMENT =
	"Enter a public HTTPS playback URL without credentials, query parameters, or a fragment.";

const maxManifestUrlLength = 2048;

function hasPublishingRoute(url: URL): boolean {
	// Inspect the same route even when a CDN decodes escaped separators or
	// rewrites duplicate slashes. Leave legitimate viewer URLs untouched.
	let path = url.pathname;
	for (;;) {
		const decoded = path.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		if (decoded === path) break;
		path = decoded;
	}
	const isMediaPackageHost =
		/\.mediapackagev2\.[a-z\d-]+\.amazonaws\.com(?:\.cn)?\.?$/i.test(
			url.hostname,
		);
	const segments: string[] = [];
	for (const segment of path.toLowerCase().split(/[\\/]+/)) {
		if (!segment || segment === ".") continue;
		if (segment === "..") {
			segments.pop();
			continue;
		}
		segments.push(segment);
		if (
			segments.length === 2 &&
			((segments[0] === "ingest" && /^[a-z0-9._~-]{32,}$/.test(segment)) ||
				(isMediaPackageHost && segments[0] === "in" && segment === "v1"))
		)
			return true;
	}
	// An ISML publishing point also serves viewer manifests beneath it.
	return segments.some((segment, index) => {
		if (!segment.endsWith(".isml")) return false;
		const child = segments[index + 1];
		return !child || /^(?:streams|events|state|settings)(?:$|\()/.test(child);
	});
}

const publicManifest = z
	.string()
	.trim()
	.max(maxManifestUrlLength)
	.refine((value) => {
		if (value.length > maxManifestUrlLength) return false;
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return false;
		}
		return (
			/^https:\/\//i.test(value) &&
			!/[\\\s?#]/.test(value) &&
			!url.username &&
			!url.password &&
			!isPrivateOrLoopbackHost(url.hostname) &&
			!hasPublishingRoute(url)
		);
	}, ORIGIN_PLAYBACK_URL_REQUIREMENT)
	.transform((value) => new URL(value).href)
	.pipe(z.string().max(maxManifestUrlLength));

/** Viewer-facing metadata, never an encoder output or an ingest credential. */
export const liveOriginPlaybackSchema = z.strictObject({
	hls: publicManifest.optional(),
	dash: publicManifest.optional(),
});
export type LiveOriginPlayback = z.infer<typeof liveOriginPlaybackSchema>;
