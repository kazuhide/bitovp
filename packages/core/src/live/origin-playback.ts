import { z } from "zod";
import { isPrivateOrLoopbackHost } from "../verify/live-evidence";

export const ORIGIN_PLAYBACK_URL_REQUIREMENT =
	"Enter a public HTTPS playback URL without credentials, query parameters, or a fragment";

const publicManifest = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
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
			!isPrivateOrLoopbackHost(url.hostname)
		);
	}, ORIGIN_PLAYBACK_URL_REQUIREMENT)
	.transform((value) => new URL(value).href);

/** Viewer-facing metadata, never an encoder output or an ingest credential. */
export const liveOriginPlaybackSchema = z.strictObject({
	hls: publicManifest.optional(),
	dash: publicManifest.optional(),
});
export type LiveOriginPlayback = z.infer<typeof liveOriginPlaybackSchema>;
