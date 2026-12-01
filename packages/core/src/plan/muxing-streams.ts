import { broadcastAudioLanguage } from "./broadcast-audio-language";
import type { PlanDrm, PlanMuxing, PlanRendition } from "./schema";
import { AUDIO_CODECS } from "./schema";
import type { BroadcastTransportPayload } from "./transport-stream";

/**
 * What a container packages — the ONE answer, for every reader.
 *
 * Until `additionalStreamKeys` landed, "which renditions does this muxing
 * package?" had a trivial answer (`muxing.streamKey`) that a dozen modules
 * each open-coded: the validator's unmuxed-rendition rail, the verification
 * compiler's artefact enumeration, the VMAF target resolver, the detail view,
 * the template instantiator, and both plan compilers. Every one of those was
 * CORRECT while a container held exactly one stream, and every one of them
 * silently answers the wrong question the moment a container holds two.
 *
 * That failure has a shape this repo keeps meeting: nothing throws, nothing
 * goes red, and the reader just does not see the second stream. The unmuxed
 * rail would warn that a muxed-in audio rendition "will be encoded but never
 * packaged" — about a rendition that IS packaged. So the rule lives here,
 * once, and the readers ask instead of remembering.
 */

/**
 * Every rendition key this container packages, primary first.
 *
 * Wire order matters and is preserved: the compiler maps this list straight
 * onto `Muxing.streams` as `MuxingStream[]`, and `streamKey` is stream 0 for
 * every plan ever written — which is what keeps the goldens byte-identical.
 */
export function muxingStreamKeys(muxing: PlanMuxing): readonly string[] {
	// `in` rather than an optional read: FMP4/WEBM/CHUNKED_TEXT do not carry
	// the field at all, so this is the narrowing TypeScript actually has.
	const extra =
		"additionalStreamKeys" in muxing ? muxing.additionalStreamKeys : undefined;
	return extra === undefined
		? [muxing.streamKey]
		: [muxing.streamKey, ...extra];
}

/** VOD DRM resources available on each physical Bitmovin muxing. */
export const VOD_DRM_MUXINGS: Record<PlanDrm["kind"], readonly string[]> = {
	CENC: ["FMP4", "MP4", "WEBM", "PROGRESSIVE_WEBM"],
	FAIRPLAY: ["FMP4", "TS", "PROGRESSIVE_TS"],
	SPEKE: ["FMP4", "MP4", "TS", "PROGRESSIVE_TS", "WEBM", "PROGRESSIVE_WEBM"],
	AES: ["FMP4", "TS", "PROGRESSIVE_TS", "PACKED_AUDIO"],
	CLEARKEY: ["FMP4", "MP4"],
	MARLIN: ["FMP4", "MP4"],
	PLAYREADY: ["FMP4", "MP4"],
	PRIMETIME: ["FMP4"],
	WIDEVINE: ["FMP4", "MP4"],
};

/** AES methods offered by the VOD HLS editor for these muxing kinds. */
export function vodHlsAesMethodForMuxing(
	kind: string,
): Extract<PlanDrm, { kind: "AES" }>["method"] | undefined {
	if (kind === "FMP4") return "SAMPLE_AES";
	if (kind === "TS" || kind === "PACKED_AUDIO") return "AES_128";
}

export function supportsFmp4SampleAesCodec(codec: string | undefined): boolean {
	return codec === "H264" || codec === "H265" || codec === "AAC";
}

/** The Progressive TS sample-encryption choices use the supported AVC and AAC mappings. */
export function supportsProgressiveTsSampleAesCodec(
	codec: string | undefined,
): boolean {
	return codec === "H264" || codec === "AAC";
}

export function isStandaloneDeliveryDrm(
	kind: PlanDrm["kind"] | undefined,
): boolean {
	return (
		kind === "AES" ||
		kind === "CLEARKEY" ||
		kind === "WIDEVINE" ||
		kind === "PLAYREADY"
	);
}

/** Progressive WebM lacks PlayReady CENC. Segmented WebM supports it on AV1. */
export function supportsCencPlayReadyCustomAttributes(
	kind: string,
	codec: string | undefined,
): boolean {
	return (
		kind === "FMP4" || kind === "MP4" || (kind === "WEBM" && codec === "AV1")
	);
}

export function physicalMuxingKind(muxing: {
	kind: string;
	progressive?: boolean;
}): string {
	return muxing.kind === "WEBM" && muxing.progressive
		? "PROGRESSIVE_WEBM"
		: muxing.kind;
}

type ProgressiveWebmDashMuxing = Extract<
	PlanMuxing,
	{ kind: "WEBM" | "PROGRESSIVE_WEBM" }
>;

export function manualDashProgressiveWebmMuxing(
	muxing: PlanMuxing | undefined,
): muxing is ProgressiveWebmDashMuxing {
	return (
		(muxing?.kind === "WEBM" && muxing.progressive === true) ||
		(muxing?.kind === "PROGRESSIVE_WEBM" &&
			muxing.manifestType === "DASH_ON_DEMAND")
	);
}

/** The Progressive WebM representation API binds a file path without a DRM ID. */
export function progressiveWebmDashProtectionIssue(
	muxing: ProgressiveWebmDashMuxing,
	manifestDrmKind: PlanDrm["kind"] | undefined,
	drm: readonly PlanDrm[],
): string | undefined {
	if (
		manifestDrmKind !== undefined ||
		(muxing.kind === "PROGRESSIVE_WEBM" &&
			drm.some((row) => row.muxingKey === muxing.key))
	)
		return "Progressive WebM DASH representations require a clear muxing and a clear manifest.";
}

/** True when this container packages more than its primary stream. */
export function isMuxedContainer(muxing: PlanMuxing): boolean {
	return muxingStreamKeys(muxing).length > 1;
}

/**
 * Whole-file kinds excluded from the automatic manifest selections.
 *
 * The distinction needs a name because most manifest selections in this
 * package are OPEN — an unpinned HLS manifest lists "every video muxing", a
 * `drmKind` pin checks "every muxing the manifest selects" — and each of those
 * was complete while every kind was a streaming container. A file kind that
 * walks through an open selection becomes an HLS variant pointing at a `.mov`,
 * or a "this entry would silently lose protection" error about a file no
 * manifest ever lists. So the selections ask this instead of each remembering
 * a list of their own.
 *
 * `MP4` and progressive `WEBM` are deliberately NOT here: both are files, and
 * both are also manifest legs (byte-range HLS, Smooth, DASH on-demand; DASH
 * progressive-WebM representations). A native `PROGRESSIVE_WEBM` can be
 * selected explicitly by a manual DASH on-demand representation.
 */
export const FILE_ONLY_MUXING_KINDS = [
	"PROGRESSIVE_TS",
	"PROGRESSIVE_MOV",
	"PROGRESSIVE_WAV",
	"PROGRESSIVE_WEBM",
	"BROADCAST_TS",
	"MP3",
	"MXF",
] as const satisfies readonly PlanMuxing["kind"][];

export type FileOnlyMuxingKind = (typeof FILE_ONLY_MUXING_KINDS)[number];

/** True for a kind excluded from automatic HLS, DASH and Smooth selection. */
export function isFileOnlyMuxingKind(kind: string): kind is FileOnlyMuxingKind {
	return (FILE_ONLY_MUXING_KINDS as readonly string[]).includes(kind);
}

export { broadcastTsWireConfiguration as broadcastTsConfiguration } from "./transport-stream";
export function broadcastTransportForMuxing(
	muxing: Extract<PlanMuxing, { kind: "BROADCAST_TS" }>,
	renditions: ReadonlyMap<string, PlanRendition>,
): BroadcastTransportPayload | undefined {
	const streamKeys = [...muxingStreamKeys(muxing)];
	const subtitleKeys: string[] = [];
	const audioLanguages: [string, string][] = [];
	for (const key of streamKeys) {
		const rendition = renditions.get(key);
		if (!rendition) continue;
		if (rendition.codec === "DVB_SUBTITLE") subtitleKeys.push(key);
		const language = broadcastAudioLanguage(rendition.metadata?.language);
		if (language && AUDIO_CODECS.has(rendition.codec))
			audioLanguages.push([key, language]);
	}
	if (!muxing.configuration && !subtitleKeys.length && !audioLanguages.length)
		return undefined;
	return {
		streamKeys,
		settings: muxing.configuration ?? {},
		primaryVideo: renditions.get(muxing.streamKey)?.codec === "H264",
		...(subtitleKeys.length && { subtitleKeys }),
		...(audioLanguages.length && {
			audioLanguages: Object.fromEntries(audioLanguages),
		}),
	};
}

/**
 * Can a container of this kind hold audio BESIDE its primary stream — that is,
 * does its schema carry `additionalStreamKeys`?
 *
 * One answer for the plan builder (which legs may carry a muxed-in track), the
 * packaging form (which rows offer the control) and the automatic-packaging
 * reconciler (whether every leg already covers an audio rendition). Those were
 * three hand-written `TS || MP4` tests, and a kind added to the schema without
 * being added to all three would build a plan that drops the track the form
 * showed as muxed in.
 *
 * The `Record` is the guard: a new member of the muxing union does not compile
 * until someone decides its answer here.
 */
const CARRIES_AUDIO: Record<PlanMuxing["kind"], boolean> = {
	FMP4: false,
	CMAF: false,
	MP4: true,
	TS: true,
	WEBM: false,
	TEXT: false,
	CHUNKED_TEXT: false,
	PROGRESSIVE_TS: true,
	PROGRESSIVE_MOV: true,
	PROGRESSIVE_WAV: false,
	PROGRESSIVE_WEBM: true,
	BROADCAST_TS: true,
	MP3: false,
	MXF: true,
	PACKED_AUDIO: false,
	SEGMENTED_RAW: false,
};

/** Fields shared by VOD, Live and provider template export. */
export function fragmentedMuxingFields(
	muxing: Extract<PlanMuxing, { kind: "FMP4" | "CMAF" }>,
) {
	return {
		...(muxing.initSegmentNameTemplate
			? { initSegmentNameTemplate: muxing.initSegmentNameTemplate }
			: { initSegmentName: muxing.initSegmentName }),
		...(muxing.kind === "FMP4"
			? {
					...(muxing.minimumSegmentLength !== undefined && {
						minimumSegmentLength: muxing.minimumSegmentLength,
					}),
					...(muxing.ptsAlignMode && { ptsAlignMode: muxing.ptsAlignMode }),
					...(muxing.writeDurationPerSample !== undefined && {
						writeDurationPerSample: muxing.writeDurationPerSample,
					}),
				}
			: muxing.framesPerCmafChunk !== undefined
				? { framesPerCmafChunk: muxing.framesPerCmafChunk }
				: {}),
	};
}

/** Bitmovin accepts either the literal or the template in each naming pair. */
export function segmentedWebmFields(
	muxing: Extract<PlanMuxing, { kind: "WEBM" }>,
) {
	return {
		segmentLength: muxing.segmentLength,
		...(muxing.segmentNamingTemplate
			? { segmentNamingTemplate: muxing.segmentNamingTemplate }
			: { segmentNaming: muxing.segmentNaming }),
		...(muxing.initSegmentNameTemplate
			? { initSegmentNameTemplate: muxing.initSegmentNameTemplate }
			: { initSegmentName: muxing.initSegmentName }),
	};
}

const SINGLE_TRACK_CONDITION_MUXINGS = new Set([
	"CHUNKED_TEXT",
	"CMAF",
	"FMP4",
	"MP3",
	"PACKED_AUDIO",
	"PROGRESSIVE_WAV",
	"SEGMENTED_RAW",
	"TEXT",
	"WEBM",
]);

export function supportsSingleTrackMuxingConditionMode(muxing: {
	kind: string;
	progressive?: boolean;
}): boolean {
	return SINGLE_TRACK_CONDITION_MUXINGS.has(physicalMuxingKind(muxing));
}

export function muxingStreamConditionFields(
	muxing: PlanMuxing,
	primary?: Pick<PlanRendition, "conditions">,
) {
	// Bitmovin drops the output if its only stream is skipped.
	const mode =
		muxing.streamConditionsMode ??
		(primary?.conditions && supportsSingleTrackMuxingConditionMode(muxing)
			? "DROP_MUXING"
			: undefined);
	return mode === undefined ? {} : { streamConditionsMode: mode };
}

export function muxingKindCarriesAudio(kind: string): boolean {
	return (CARRIES_AUDIO as Record<string, boolean>)[kind] === true;
}

/**
 * Does this container carry audio ALONGSIDE its primary (video) stream?
 *
 * This is the HLS master-playlist question, and both compilers must answer it
 * the same way — the VOD one and the live one are separate files that have
 * drifted before .
 *
 * When it is true the variant's audio travels INSIDE the segments, so there is
 * no EXT-X-MEDIA audio rendition group to point at. Writing `audio=<group-id>`
 * anyway names a GROUP-ID that appears nowhere else in the playlist, which is
 * a broken master playlist rather than a cosmetic wart — the player resolves
 * the group, finds nothing, and has no audio. The compilers therefore OMIT the
 * attribute for such a variant (C33).
 *
 * "Is this rendition audio?" reads `AUDIO_CODECS`, the set the validator's
 * HLS-media rail and the compiler's Kantar fan-out already share — the same
 * question deserves the same answer, and three modules had already open-coded
 * their own `isAudioCodec` before this one arrived.
 */
export function hasMuxedInAudio(
	muxing: PlanMuxing,
	renditionByKey: ReadonlyMap<string, PlanRendition>,
): boolean {
	// The docstring above says "alongside its primary (VIDEO) stream" and the
	// first cut did not check that half — so a container holding two audio
	// tracks answered yes, and the C33 rails that ask this question treated it
	// as a self-contained video variant (review found it). A container whose
	// primary is not a picture is not a variant at all.
	const primary = renditionByKey.get(muxing.streamKey);
	if (
		primary === undefined ||
		primary.codec === "WEBVTT" ||
		primary.codec === "IMSC" ||
		AUDIO_CODECS.has(primary.codec)
	) {
		return false;
	}
	return muxingStreamKeys(muxing)
		.slice(1)
		.some((key) => {
			const rendition = renditionByKey.get(key);
			return rendition !== undefined && AUDIO_CODECS.has(rendition.codec);
		});
}
