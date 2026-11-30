import { isFileOnlyMuxingKind } from "./muxing-streams";
import { isPerTitleRendition } from "./per-title-results";
import type { EncodingPlan, PlanManifest } from "./schema";

type HlsManifest = Extract<PlanManifest, { kind: "HLS" }>;

/**
 * Which muxing legs an HLS manifest lists, and the playlist version those legs
 * imply — the two rules spelled ONCE, for the same reason `dash-legs.ts`
 * exists (review-323 S2, "one derivation, two callers").
 *
 * Both rules had hand-written copies, and the copy that did NOT get widened is
 * where the defect landed. The wizard's default-version scan read VIDEO legs
 * only, so an audio-only plan whose audio muxing is fMP4 defaulted to V4 while
 * every one of its media playlists carries EXT-X-MAP; the validator's warning
 * carried the identical narrow scan and so stayed silent about it (2026-08-29
 * paid re-audit HIGH-4 — the explicit-V6 audio-only run passed, which is what
 * proves the DEFAULT was the wrong half).
 */

/**
 * Does a manifest with this `videoMuxingKind` / `audioMuxingKind` pin list this
 * muxing leg?
 *
 * An ABSENT pin lists every leg of its family — which is exactly why one
 * rendition packaged into two legs needs a pin: unpinned, the manifest lists
 * the rendition twice (2026-08-29 paid re-audit HIGH-5).
 */
export type HlsVideoLegKind = NonNullable<HlsManifest["videoMuxingKind"]>;
export type HlsAudioLegKind = NonNullable<HlsManifest["audioMuxingKind"]>;

export function hlsPerTitleMuxings(plan: EncodingPlan, manifest: HlsManifest) {
	if (manifest.generationMode === "DEFAULT") return [];
	const templates = new Set(
		plan.renditions.filter(isPerTitleRendition).map(({ key }) => key),
	);
	return plan.muxings.filter(
		(muxing) =>
			templates.has(muxing.streamKey) &&
			["FMP4", "TS", "MP4"].includes(muxing.kind) &&
			(!manifest.videoMuxingKind || muxing.kind === manifest.videoMuxingKind),
	);
}

const perTitleVariantPrefix = "video_";
const perTitleVariantSuffix = ".m3u8";

/** fMP4 SAMPLE-AES variants reference an audio group only when one is selected. */
export function hlsVideoAudioFields(
	manifest: HlsManifest,
	muxingKind: string,
	hasSeparateAudio: boolean,
) {
	return muxingKind === "FMP4" &&
		manifest.drmKind === "AES" &&
		!hasSeparateAudio
		? {}
		: { audio: manifest.audioGroupId };
}

/** The generated variant's filename, segment base and protection selector. */
export function hlsPerTitleVariantTarget(manifest: HlsManifest) {
	const bitrate =
		manifest.perTitleVariantUri === "CODEC_BITRATE"
			? "{codecBitrate}"
			: "{avgBitrate}";
	return {
		uriTemplate: `${perTitleVariantPrefix}${bitrate}${perTitleVariantSuffix}`,
		stripBase: manifest.destination.path,
		...(manifest.drmKind ? { drm: { kind: manifest.drmKind } } : {}),
	};
}

export function isHlsPerTitleVariantFilename(filename: string): boolean {
	if (
		!filename.startsWith(perTitleVariantPrefix) ||
		!filename.endsWith(perTitleVariantSuffix)
	)
		return false;
	const value = filename.slice(
		perTitleVariantPrefix.length,
		-perTitleVariantSuffix.length,
	);
	const bitrate = Number(value);
	return Number.isFinite(bitrate) && bitrate >= 0 && String(bitrate) === value;
}

export function hlsLegSelected(
	// A muxing's kind is wider than the HLS pin set (WEBM legs exist and are
	// never listed by an HLS manifest); the PIN is the narrow half.
	legKind: string,
	pin: HlsAudioLegKind | undefined,
): boolean {
	// A whole-file kind is no leg at all, pinned or not: an unpinned manifest
	// would otherwise list a `.mov` beside the ladder it sits next to.
	if (isFileOnlyMuxingKind(legKind)) {
		return false;
	}
	return legKind !== "CMAF" && (pin === undefined || legKind === pin);
}

/**
 * The media-playlist version the legs a manifest lists imply: an fMP4 playlist
 * carries EXT-X-MAP, which RFC 8216 §7 places at protocol version 6. TS and MP4
 * legs are complete at version 4, which is what the vendor samples spell.
 *
 * FAMILY-BLIND on purpose. `mediaVersion` is ONE value covering every child
 * playlist the master lists, and an fMP4 AUDIO playlist needs EXT-X-MAP exactly
 * as an fMP4 video playlist does — the assumption "video decides" is the whole
 * of HIGH-4, and stating the rule over legs rather than over videos is what
 * stops it from being re-assumed.
 */
export function hlsVersionForLegs(
	kinds: Iterable<string>,
): "HLS_V4" | "HLS_V6" {
	for (const kind of kinds) {
		if (kind === "FMP4" || kind === "CMAF") {
			return "HLS_V6";
		}
	}
	return "HLS_V4";
}
