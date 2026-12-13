import type { PlanMuxing } from "./schema";

/**
 * Container/codec matrix: the CLOSED set of codecs each muxing kind may
 * package. Everything else is `PLAN_MUXING_CODEC_MISMATCH`.
 *
 * Exported because a form that offers a container has to offer only the codecs
 * this rail will accept — a second, hand-kept list in the UI would agree on the
 * day it was written and drift on the next edit here. `Record` over the muxing
 * union rather than `Record<string, …>`: a kind added to the schema does not
 * compile until its row exists, where the old string-keyed lookup fell back to
 * `[]` and refused every codec with no hint as to why.
 *
 * WHERE EACH ROW COMES FROM is not uniform, and the difference matters to
 * anyone widening it:
 *
 *  - FMP4, CMAF, TS, WEBM and CHUNKED_TEXT are sample-derived — the
 *    combinations Bitmovin's vendor samples build, each exercised by a golden.
 *  - MP4 and the three PROGRESSIVE_* rows are the whole-file containers. They
 *    hold what Bitmovin documents for them, looked up on 2026-11-13 in its
 *    support matrix ("Product Support Matrix - ENCODING - VOD Muxings", last
 *    reviewed for encoder 2.193.1 on 25-Mar-2024 and marked as guidance), its
 *    guides "Creating Progressive MOV, MP4 and TS Outputs" and "Creating Dolby
 *    Digital (Plus) Encodings", and the encoder release notes:
 *      MP4: H.264, H.265, AAC, Dolby Digital, Dolby Digital Plus and Dolby
 *        Atmos (the matrix); AV1, with audio in the same file (encoder
 *        2.105.0); the older AC3 and E-AC3 configurations (encoder 2.19.0).
 *      PROGRESSIVE_TS: H.264, H.265, AAC, Dolby Digital and Dolby Digital Plus
 *        (the matrix; the Dolby guide names ProgressiveTS); AC3 (encoder
 *        2.6.0).
 *      PROGRESSIVE_WEBM: VP9 and AV1 (the matrix); Opus beside VP9 (two
 *        examples in Bitmovin's older API clients).
 *      PROGRESSIVE_MOV: Dolby Digital ("MOV (DD only)"). H.264, H.265 and AAC
 *        are blank in the matrix — "support unknown, combination not tested by
 *        Bitmovin" — and are in the row on that footing: the kind as a whole
 *        raises `PLAN_MUXING_UNMEASURED_KIND`.
 *    A pair the matrix marks "not feasible" or "not supported" stays out, also
 *    where the container's own format defines it: VP9 in MP4; VP9 and AV1 in
 *    TS and MOV; Dolby Digital Plus and Dolby Atmos in MOV; H.264, H.265 and
 *    the Dolby codecs in WebM. So do pairs neither Bitmovin nor a format
 *    definition read for this table names: Opus in TS and in MOV, Dolby Atmos
 *    in TS, AAC in WebM.
 *  - A pair no Bitmovin source names either way is in the row where the
 *    container side is known to take that kind of stream, and is listed in
 *    `UNVERIFIED_MUXING_CODECS`, which raises a warning on every plan that
 *    uses it (owner directive 2026-11-13: a file job is offered every
 *    combination that can be built, not only the ones on record).
 */
export const MUXING_CODEC_MATRIX: Record<
	PlanMuxing["kind"],
	readonly string[]
> = {
	// AV1 packages into fMP4 and WebM; dedicated CMAF is H264/AAC only.
	FMP4: [
		"HE_AAC_V1",
		"HE_AAC_V2",
		"H264",
		"H265",
		"AV1",
		"AAC",
		"DOLBY_ATMOS",
		"DDPLUS",
		"DD",
		"AC3",
		"EAC3",
	],
	CMAF: ["H264", "AAC"],
	MP4: [
		"AUDIO_PASSTHROUGH",
		"H264",
		"H265",
		"AV1",
		"AAC",
		"OPUS",
		"DOLBY_ATMOS",
		"DDPLUS",
		"DD",
		"AC3",
		"EAC3",
	],
	TS: ["H264", "AAC", "AC3"],
	WEBM: ["VP9", "AV1", "OPUS"],
	// Encoder 2.22 documents sidecar WebVTT with a Text muxing.
	TEXT: ["IMSC", "WEBVTT"],
	CHUNKED_TEXT: ["WEBVTT"],
	PROGRESSIVE_TS: ["H264", "H265", "AAC", "DDPLUS", "DD", "AC3", "EAC3"],
	PROGRESSIVE_MOV: ["H264", "H265", "AAC", "DD", "AC3", "AUDIO_PASSTHROUGH"],
	PROGRESSIVE_WAV: ["PCM", "AUDIO_PASSTHROUGH"],
	PROGRESSIVE_WEBM: ["VP9", "AV1", "OPUS"],
	BROADCAST_TS: ["H264", "AAC", "AC3", "DVB_SUBTITLE"],
	MP3: ["MP3"],
	MXF: ["H262", "PCM"],
	PACKED_AUDIO: ["AAC"],
	SEGMENTED_RAW: ["AAC"],
};

/**
 * Whole-file kinds whose row holds H.265 and for which no Bitmovin source read
 * for the table says anything of Dolby Vision. Bitmovin's sources name Dolby
 * Vision for fMP4 and MP4 only; its formats page lists it as an output without
 * crossing it with the containers. A Dolby Vision rendition in one of these
 * raises `PLAN_MUXING_UNVERIFIED_CODEC`, as a codec in
 * `UNVERIFIED_MUXING_CODECS` does.
 */
export const UNVERIFIED_DOLBY_VISION_MUXING_KINDS: readonly PlanMuxing["kind"][] =
	["PROGRESSIVE_TS", "PROGRESSIVE_MOV"];

/**
 * The audio codecs Bitmovin's VOD rulebook takes beside Dolby Vision video in
 * one muxing: "Muxings carrying Dolby Vision video may only contain AAC or
 * DOLBY_ATMOS audio streams." Another audio codec there raises
 * `PLAN_MUXING_DOLBY_VISION_AUDIO`, a warning and not a refusal: `AC3` and
 * `EAC3` were accepted beside Dolby Vision before the rule was read, no encode
 * of the pair has been run by this app, and a plan that was accepted is not
 * refused on a reading.
 */
export const DOLBY_VISION_AUDIO_CODECS: readonly string[] = [
	"AAC",
	"DOLBY_ATMOS",
];

/**
 * Kinds for which this app has no live run on record. Each one raises
 * `PLAN_MUXING_UNMEASURED_KIND` — a warning, never a block: the request shape
 * is the SDK's own, so it may well be accepted, and an error would forbid a
 * plan on a guess (`PLAN_MUXING_CONDITIONAL_STREAM` and
 * `PLAN_PER_TITLE_MUXED_AUDIO` are the precedents for "unmeasured → say so").
 *
 * What else is known differs by kind, so the warning is worded per kind
 * (`unmeasuredKindDetail`).
 */
export const UNMEASURED_MUXING_KINDS: ReadonlySet<PlanMuxing["kind"]> = new Set(
	["PROGRESSIVE_MOV", "PROGRESSIVE_WEBM"],
);

/**
 * What is and is not known about an unmeasured kind — the middle of its
 * `PLAN_MUXING_UNMEASURED_KIND` message.
 *
 *  - PROGRESSIVE_MOV: Bitmovin's guide shows no request for it, and its
 *    support matrix leaves H.264, H.265 and AAC in it blank.
 *  - PROGRESSIVE_WEBM: the support matrix lists VP9 and AV1 for it. What this
 *    app has is the same request for a single stream, and this kind is the
 *    first here to put audio beside the picture.
 */
export function unmeasuredKindDetail(kind: PlanMuxing["kind"]): string {
	if (kind === "PROGRESSIVE_WEBM") {
		return "which Bitmovin's support matrix lists for VP9 and AV1, and for which this app has no live encode on record: it builds the same request for one stream elsewhere (the QC mirror of a VP9 rendition, a WEBM muxing marked progressive), and a file that holds video and audio together is new with this kind";
	}
	return "which this app has not measured on a live encode, for which Bitmovin publishes no sample request, and in which its support matrix leaves H.264, H.265 and AAC untested";
}

/**
 * Pairs of `MUXING_CODEC_MATRIX` that no Bitmovin source names, as supported
 * or as not. Each raises `PLAN_MUXING_UNVERIFIED_CODEC` — a warning, never a
 * block, for the reason `UNMEASURED_MUXING_KINDS` gives: the encoding may well
 * be accepted, and an error would forbid a plan on silence.
 *
 * Why each is in the matrix at all:
 *  - Opus in MP4: the format defines it ("Encapsulation of Opus in ISO Base
 *    Media File Format", 1.0.0). Bitmovin names no container for Opus anywhere
 *    but in its two WebM examples.
 *  - E-AC3 in progressive TS, AC3 in MOV: Bitmovin documents the container
 *    with its Dolby Digital Plus and Dolby Digital configurations, which write
 *    the same two bitstream formats, and names the older E-AC3 and AC3
 *    configurations for other containers only.
 *
 * Exported for the same reason as the matrix: a form that offers one of these
 * says so where it is chosen.
 */
export const UNVERIFIED_MUXING_CODECS: Partial<
	Record<PlanMuxing["kind"], readonly string[]>
> = {
	MP4: ["OPUS"],
	PROGRESSIVE_TS: ["EAC3"],
	PROGRESSIVE_MOV: ["AC3"],
};
