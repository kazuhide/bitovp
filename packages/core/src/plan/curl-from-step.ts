import {
	matchesHistoricalUserinfoMask,
	REDACTED,
} from "../crypto/url-userinfo";
import {
	codecDetailWireControls,
	type DetailCodec,
} from "./codec-detail-controls";
import { CODEC_ENUM_VALUES, codecEnumSchema } from "./codec-enums";
import type { OperationKind } from "./compiler";
import { hasPrivateStorageLocator } from "./hdr-source-paths";
import { liveStartCurlSnapshot } from "./live-start-curl";
import { manifestCurlSnapshot } from "./manifest-curl";
import { externalVttUrlSchema } from "./manifest-options";
import { nativeDeliveryCodecBody } from "./native-delivery-codec";
import { nativeMuxingCurlSnapshot } from "./native-muxing-curl";
import {
	authoredObjectPath,
	hasCompletedResource,
	hasRecordedObjectInput,
	matchesRecordedObjectPath,
} from "./object-input-path";
import {
	h264RenditionSchema,
	h265RenditionSchema,
	hdr10PlusStreamSchema,
	nielsenWatermarkingSchema,
} from "./schema";
import type { StepLogEntry } from "./steplog";

/**
 * Builds a runnable, SECRET-FREE `curl` from a persisted step-log entry.
 *
 * `entry.request` does NOT carry an HTTP method/url — the executor snapshots
 * only `{ ...op.payload, refs: <resolved> }` (executor.ts: `const request =
 * { ...op.payload, refs }`). So the method + URL are reconstructed HERE from
 * an OPERATION_KIND → {method, urlTemplate} table mirroring every `audited(
 * method, path, …)` call in apps/worker/src/orchestrator/sdk-ops.ts (the
 * source of truth — keep these in lockstep). Path params (`{encodingId}`,
 * `{manifestId}`, `{muxingId}`, `{periodId}`, `{adaptationSetId}`,
 * `{streamId}`, `{streamInfoId}`, `{representationId}`) are filled from the
 * step's references. Live starts, MP4 and ContentProtection use IDs from the
 * persisted `request.refs` snapshot, rather than compiled step references.
 * DRM endpoints additionally splice a `{muxingKind}` path segment read
 * from the (redacted) payload.
 *
 * Secret-free by construction:
 *  - the body is `entry.request`, already `redactSecrets`-ed by the executor
 *    before persistence (steplog CONTRACT) — no key/license/passphrase in it;
 *  - the auth header is a shell-variable PLACEHOLDER, never a real key (no key
 *    exists in the step log anyway);
 *  - the org header, when emitted, is a placeholder too.
 *
 * Returns `null` when the kind has no single mappable write endpoint — reads
 * (AWAIT_*), the runtime SCTE35_CUE / ESAM_MEDIA_POINT records, and the resolve-by-list
 * CREATE_INPUT_RTMP (no POST endpoint exists) — so callers render a graceful
 * "cURL unavailable" rather than a wrong command. CREATE_STREAM_FILTERS maps
 * (it is a real POST) even though it returns no own resource id.
 */

export type CurlOptions = {
	/** Base, default the public Bitmovin host. */
	baseUrl?: string;
	/** Emit an `X-Tenant-Org-Id` placeholder header (sub-org calls). */
	includeOrgHeader?: boolean;
	objectInputs?: ReadonlyMap<string, string | null>;
	plan?: unknown;
};

type EndpointDef = {
	method: "POST";
	/** `:param` segments are filled from the resolved refs (or muxingKind). */
	template: string;
};

/**
 * OPERATION_KIND → endpoint. Every entry corresponds to exactly one
 * `audited("POST", "<path>", …)` in sdk-ops.ts. `:name` placeholders resolve
 * from the resolved refs; `:muxingKind` (DRM only) resolves from the payload.
 * Kinds absent here have no single mappable write endpoint (see module doc)
 * and yield a null curl.
 */
const ENDPOINTS: Partial<Record<OperationKind, EndpointDef>> = {
	// inputs / outputs
	CREATE_INPUT_S3: { method: "POST", template: "/encoding/inputs/s3" },
	CREATE_INPUT_AZURE: { method: "POST", template: "/encoding/inputs/azure" },
	CREATE_INPUT_HTTPS: { method: "POST", template: "/encoding/inputs/https" },
	CREATE_INPUT_GENERIC_S3: {
		method: "POST",
		template: "/encoding/inputs/generic-s3",
	},
	CREATE_INPUT_GCS: { method: "POST", template: "/encoding/inputs/gcs" },
	CREATE_INPUT_GCS_SERVICE_ACCOUNT: {
		method: "POST",
		template: "/encoding/inputs/gcs-service-account",
	},
	CREATE_OUTPUT_S3: { method: "POST", template: "/encoding/outputs/s3" },
	CREATE_OUTPUT_AZURE: { method: "POST", template: "/encoding/outputs/azure" },
	CREATE_OUTPUT_GENERIC_S3: {
		method: "POST",
		template: "/encoding/outputs/generic-s3",
	},
	CREATE_OUTPUT_GCS: { method: "POST", template: "/encoding/outputs/gcs" },
	CREATE_OUTPUT_GCS_SERVICE_ACCOUNT: {
		method: "POST",
		template: "/encoding/outputs/gcs-service-account",
	},
	CREATE_OUTPUT_LIVE_MEDIA_INGEST: {
		method: "POST",
		template: "/encoding/outputs/live-media-ingest",
	},
	CREATE_OUTPUT_MOQ: {
		method: "POST",
		template: "/encoding/outputs/moq",
	},
	CREATE_OUTPUT_AKAMAI_MSL: {
		method: "POST",
		template: "/encoding/outputs/akamai-msl",
	},
	// . The SDK's namespace is `akamaiNetstorage` — lowercase `s` —
	// while the model class is `AkamaiNetStorageOutput`. The REST path follows
	// the namespace, and the casing difference is the kind of detail that
	// produces a 404 nobody can explain.
	CREATE_OUTPUT_AKAMAI_NETSTORAGE: {
		method: "POST",
		template: "/encoding/outputs/akamai-netstorage",
	},
	CREATE_INPUT_AKAMAI_NETSTORAGE: {
		method: "POST",
		template: "/encoding/inputs/akamai-netstorage",
	},
	// encoding
	CREATE_ENCODING: { method: "POST", template: "/encoding/encodings" },
	// input streams
	CREATE_INGEST_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/ingest",
	},
	CREATE_FILE_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/file",
	},
	CREATE_DOLBY_ATMOS_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/dolby-atmos",
	},
	CREATE_DOLBY_VISION_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/dolby-vision",
	},
	CREATE_CEA608_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/captions/cea608",
	},
	CREATE_CEA708_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/captions/cea708",
	},
	CREATE_DVB_SUBTITLE_INPUT_STREAM: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/input-streams/subtitles/dvb-subtitle",
	},
	CREATE_HDR10_PLUS_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/hdr10-plus",
	},
	CREATE_DOLBY_VISION_METADATA_INPUT_STREAM: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/input-streams/sidecar/dolby-vision-metadata-ingest",
	},
	CREATE_TRIMMING_TIME_BASED: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/input-streams/trimming/time-based",
	},
	CREATE_TRIMMING_TIMECODE_TRACK: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/input-streams/trimming/timecode-track",
	},
	CREATE_TRIMMING_H264_PICTURE_TIMING: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/input-streams/trimming/h264-picture-timing",
	},
	CREATE_CONCATENATION_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/concatenation",
	},
	CREATE_AUDIO_MIX_INPUT_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/input-streams/audio-mix",
	},
	// codec configs
	CREATE_CODEC_H264: {
		method: "POST",
		template: "/encoding/configurations/video/h264",
	},
	CREATE_CODEC_H265: {
		method: "POST",
		template: "/encoding/configurations/video/h265",
	},
	CREATE_CODEC_VP9: {
		method: "POST",
		template: "/encoding/configurations/video/vp9",
	},
	CREATE_CODEC_AV1: {
		method: "POST",
		template: "/encoding/configurations/video/av1",
	},
	CREATE_CODEC_OPUS: {
		method: "POST",
		template: "/encoding/configurations/audio/opus",
	},
	CREATE_CODEC_PCM: {
		method: "POST",
		template: "/encoding/configurations/audio/pcm",
	},
	CREATE_CODEC_AUDIO_PASSTHROUGH: {
		method: "POST",
		template: "/encoding/configurations/audio/passthrough",
	},
	CREATE_CODEC_IMSC: {
		method: "POST",
		template: "/encoding/configurations/subtitles/imsc",
	},
	CREATE_MUXING_TEXT: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/text",
	},
	CREATE_DASH_REPRESENTATION_IMSC: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/imsc",
	},
	CREATE_FILTER_ENHANCED_DEINTERLACE: {
		method: "POST",
		template: "/encoding/filters/enhanced-deinterlace",
	},
	CREATE_FILTER_CONFORM: {
		method: "POST",
		template: "/encoding/filters/conform",
	},
	CREATE_FILTER_INTERLACE: {
		method: "POST",
		template: "/encoding/filters/interlace",
	},
	CREATE_FILTER_ENHANCED_WATERMARK: {
		method: "POST",
		template: "/encoding/filters/enhanced-watermark",
	},
	CREATE_FILTER_DOLBY_LOUDNESS: {
		method: "POST",
		template: "/encoding/filters/dolby-loudness",
	},
	CREATE_FILTER_AUDIO_MIX: {
		method: "POST",
		template: "/encoding/filters/audio-mix",
	},
	CREATE_FILTER_DENOISE_HQDN3D: {
		method: "POST",
		template: "/encoding/filters/denoise-hqdn3d",
	},
	CREATE_FILTER_UNSHARP: {
		method: "POST",
		template: "/encoding/filters/unsharp",
	},
	CREATE_CODEC_AAC: {
		method: "POST",
		template: "/encoding/configurations/audio/aac",
	},
	CREATE_CODEC_HE_AAC_V1: {
		method: "POST",
		template: "/encoding/configurations/audio/he-aac-v1",
	},
	CREATE_CODEC_HE_AAC_V2: {
		method: "POST",
		template: "/encoding/configurations/audio/he-aac-v2",
	},
	CREATE_CODEC_DOLBY_ATMOS: {
		method: "POST",
		template: "/encoding/configurations/audio/dolby-atmos",
	},
	CREATE_CODEC_DDPLUS: {
		method: "POST",
		template: "/encoding/configurations/audio/dolby-digital-plus",
	},
	CREATE_CODEC_DD: {
		method: "POST",
		template: "/encoding/configurations/audio/dolby-digital",
	},
	CREATE_CODEC_DVB_SUBTITLE: {
		method: "POST",
		template: "/encoding/configurations/subtitles/dvb-subtitle",
	},
	CREATE_CODEC_WEBVTT: {
		method: "POST",
		template: "/encoding/configurations/subtitles/webvtt",
	},
	// streams / filters / keyframes / thumbnails / watermarks
	CREATE_STREAM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/streams",
	},
	CREATE_STREAM_HDR_DOLBY_VISION: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/streams/:streamId/hdr/dolby-vision",
	},
	CREATE_BURN_IN_SRT: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/streams/:streamId/burn-in-subtitles/srt",
	},
	CREATE_DASH_ADAPTATION_SET_SUBTITLE: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/subtitle",
	},
	CREATE_DASH_REPRESENTATION_CHUNKED_TEXT: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/chunked-text",
	},
	CREATE_FILTER_CROP: { method: "POST", template: "/encoding/filters/crop" },
	CREATE_FILTER_SCALE: { method: "POST", template: "/encoding/filters/scale" },
	CREATE_FILTER_ROTATE: {
		method: "POST",
		template: "/encoding/filters/rotate",
	},
	CREATE_FILTER_WATERMARK: {
		method: "POST",
		template: "/encoding/filters/watermark",
	},
	CREATE_FILTER_TEXT: { method: "POST", template: "/encoding/filters/text" },
	CREATE_FILTER_AUDIO_VOLUME: {
		method: "POST",
		template: "/encoding/filters/audio-volume",
	},
	CREATE_FILTER_EBU_R128_SINGLE_PASS: {
		method: "POST",
		template: "/encoding/filters/ebu-r128-single-pass",
	},
	CREATE_FILTER_DEINTERLACE: {
		method: "POST",
		template: "/encoding/filters/deinterlace",
	},
	CREATE_STREAM_FILTERS: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/streams/:streamId/filters",
	},
	CREATE_KEYFRAME: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/keyframes",
	},
	CREATE_NIELSEN_WATERMARK: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/watermarking/nielsen",
	},
	CREATE_KANTAR_WATERMARK: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/kantar-watermark",
	},
	CREATE_NEXGUARD_FILE_MARKER: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/streams/:streamId/watermarking/nexguard-file-marker",
	},
	CREATE_THUMBNAIL: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/streams/:streamId/thumbnails",
	},
	CREATE_SPRITE: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/streams/:streamId/sprites",
	},
	// muxings
	CREATE_CODEC_MP3: {
		method: "POST",
		template: "/encoding/configurations/audio/mp3",
	},
	CREATE_CODEC_H262: {
		method: "POST",
		template: "/encoding/configurations/video/h262",
	},
	CREATE_MUXING_BROADCAST_TS: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/broadcast-ts",
	},
	CREATE_MUXING_MP3: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/mp3",
	},
	CREATE_MUXING_MXF: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/mxf",
	},
	CREATE_MUXING_PACKED_AUDIO: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/packed-audio",
	},
	CREATE_MUXING_SEGMENTED_RAW: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/segmented-raw",
	},
	CREATE_MUXING_CMAF: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/cmaf",
	},
	CREATE_MUXING_FMP4: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/fmp4",
	},
	CREATE_MUXING_MP4: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/mp4",
	},
	CREATE_MUXING_PROGRESSIVE_WEBM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/progressive-webm",
	},
	CREATE_MUXING_PROGRESSIVE_TS: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/progressive-ts",
	},
	CREATE_MUXING_PROGRESSIVE_MOV: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/progressive-mov",
	},
	CREATE_MUXING_PROGRESSIVE_WAV: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/progressive-wav",
	},
	CREATE_MUXING_TS: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/ts",
	},
	CREATE_MUXING_WEBM: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/webm",
	},
	CREATE_MUXING_CHUNKED_TEXT: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/muxings/chunked-text",
	},
	// drm — :muxingKind resolves to the lowercase muxing path (fmp4/mp4/ts/webm)
	CREATE_DRM_CENC: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/muxings/:muxingKind/:muxingId/drm/cenc",
	},
	CREATE_DRM_SPEKE: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/muxings/:muxingKind/:muxingId/drm/speke",
	},
	CREATE_DRM_FAIRPLAY: {
		method: "POST",
		template:
			"/encoding/encodings/:encodingId/muxings/:muxingKind/:muxingId/drm/fairplay",
	},
	// HLS manifest tree
	CREATE_DASH_PERIOD_XML: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/custom-xml-elements",
	},
	CREATE_DASH_ADAPTATION_SET_IMAGE: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/image",
	},
	CREATE_DASH_REPRESENTATION_PROGRESSIVE_WEBM: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/progressive-webm",
	},
	CREATE_DASH_REPRESENTATION_VTT: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/vtt",
	},
	CREATE_DASH_REPRESENTATION_SPRITE: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/sprite",
	},
	CREATE_HLS_VIDEO_MEDIA: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/video",
	},
	CREATE_HLS_CLOSED_CAPTIONS_MEDIA: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/closed-captions",
	},
	CREATE_HLS_VTT_MEDIA: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/vtt",
	},
	CREATE_HLS_CUSTOM_TAG: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/:mediaId/custom-tags",
	},
	CREATE_MANIFEST_HLS: { method: "POST", template: "/encoding/manifests/hls" },
	CREATE_HLS_AUDIO_MEDIA: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/audio",
	},
	CREATE_HLS_STREAM_INFO: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/streams",
	},
	CREATE_HLS_SUBTITLES_MEDIA: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/media/subtitles",
	},
	CREATE_HLS_IFRAME_PLAYLIST: {
		method: "POST",
		template:
			"/encoding/manifests/hls/:manifestId/streams/:streamInfoId/iframe",
	},
	// DASH manifest tree
	CREATE_MANIFEST_DASH: {
		method: "POST",
		template: "/encoding/manifests/dash",
	},
	CREATE_DASH_PERIOD: {
		method: "POST",
		template: "/encoding/manifests/dash/:manifestId/periods",
	},
	CREATE_DASH_ADAPTATION_SET_VIDEO: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/video",
	},
	CREATE_DASH_ADAPTATION_SET_AUDIO: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/audio",
	},
	CREATE_DASH_REPRESENTATION_CMAF: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/cmaf",
	},
	CREATE_DASH_REPRESENTATION_FMP4: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/fmp4",
	},
	CREATE_DASH_REPRESENTATION_WEBM: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/webm",
	},
	CREATE_DASH_REPRESENTATION_MP4: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/mp4",
	},
	CREATE_DASH_CONTENT_PROTECTION: {
		method: "POST",
		template:
			"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/fmp4/:representationId/contentprotection",
	},
	// SMOOTH manifest tree
	CREATE_MANIFEST_SMOOTH: {
		method: "POST",
		template: "/encoding/manifests/smooth",
	},
	CREATE_SMOOTH_REPRESENTATION_MP4: {
		method: "POST",
		template: "/encoding/manifests/smooth/:manifestId/representations/mp4",
	},
	CREATE_SMOOTH_CONTENT_PROTECTION: {
		method: "POST",
		template: "/encoding/manifests/smooth/:manifestId/contentprotection",
	},
	// starts (AWAIT_* are reads → no curl)
	START_ENCODING: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/start",
	},
	START_MANIFEST_HLS: {
		method: "POST",
		template: "/encoding/manifests/hls/:manifestId/start",
	},
	START_MANIFEST_DASH: {
		method: "POST",
		template: "/encoding/manifests/dash/:manifestId/start",
	},
	START_MANIFEST_SMOOTH: {
		method: "POST",
		template: "/encoding/manifests/smooth/:manifestId/start",
	},
	// live (P3)
	CREATE_INPUT_REDUNDANT_RTMP: {
		method: "POST",
		template: "/encoding/inputs/redundant-rtmp",
	},
	CREATE_INPUT_SRT: { method: "POST", template: "/encoding/inputs/srt" },
	CREATE_INPUT_ZIXI: { method: "POST", template: "/encoding/inputs/zixi" },
	CREATE_INPUT_HLS_LIVE: { method: "POST", template: "/encoding/inputs/hls" },
	START_LIVE_ENCODING: {
		method: "POST",
		template: "/encoding/encodings/:encodingId/live/start",
	},
	// NOTE absent (null curl): AWAIT_ENCODING / AWAIT_MANIFEST_* /
	// AWAIT_LIVE_RUNNING (status reads), SCTE35_CUE, ESAM_MEDIA_POINT,
	// SLATE_INSERTED and its three #238 verdicts SLATE_CONFIRMED /
	// SLATE_FAILED / SLATE_UNCONFIRMED (runtime records — the step log
	// records that they happened, and the reproducible request lives in the
	// C7 audit row; the verdicts additionally describe a READ, not a call),
	// CREATE_INPUT_RTMP (resolve-by-list; no POST endpoint),
	// CREATE_DASH_PER_TITLE_REPRESENTATIONS / CREATE_HLS_PER_TITLE_VARIANTS /
	// CREATE_SMOOTH_PER_TITLE_ENTRIES (expansion ops — many calls, not one).
};

/** A single resolved-ref value (string id). Arrays are not path params. */
function refScalar(entry: StepLogEntry, key: string): string | undefined {
	const value = entry.refs[key];
	return typeof value === "string" ? value : undefined;
}

const providerId = (id: unknown): id is string =>
	typeof id === "string" &&
	/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

/** The persisted request, unlike the compiled operation, has the provider IDs.
 * A missing or unresolved historical snapshot cannot reproduce this POST. */
function streamFilterAttachment(snapshot: unknown) {
	if (
		!snapshot ||
		typeof snapshot !== "object" ||
		!("refs" in snapshot) ||
		!("positions" in snapshot)
	)
		return;
	const refs = snapshot.refs;
	const positions = snapshot.positions;
	if (
		!refs ||
		typeof refs !== "object" ||
		!("encodingId" in refs) ||
		!("streamId" in refs) ||
		!("filterIds" in refs)
	)
		return;
	if (
		!providerId(refs.encodingId) ||
		!providerId(refs.streamId) ||
		!Array.isArray(refs.filterIds) ||
		!refs.filterIds.every(providerId) ||
		!Array.isArray(positions) ||
		!positions.length ||
		positions.length !== refs.filterIds.length ||
		!positions.every((p) => Number.isSafeInteger(p) && p >= 0)
	)
		return;
	return {
		refs: { encodingId: refs.encodingId, streamId: refs.streamId },
		body: refs.filterIds.map((id, i) => ({ id, position: positions[i] })),
	};
}

/** DRM muxing path segment (fmp4/mp4/ts/webm) from the redacted payload. */
function muxingKindSegment(entry: StepLogEntry): string | undefined {
	const kind = (entry.payload as { muxingKind?: unknown }).muxingKind;
	return typeof kind === "string"
		? kind.toLowerCase().replaceAll("_", "-")
		: undefined;
}

/**
 * Fills `:param` segments. Returns null if any required segment is missing —
 * a half-substituted URL would be a wrong command (we render "unavailable"
 * instead).
 */
function fillTemplate(template: string, entry: StepLogEntry): string | null {
	const segments = template.split("/").map((segment) => {
		if (!segment.startsWith(":")) {
			return segment;
		}
		const name = segment.slice(1);
		const value =
			name === "muxingKind" ? muxingKindSegment(entry) : refScalar(entry, name);
		return value;
	});
	if (segments.some((segment) => segment === undefined)) {
		return null;
	}
	return segments.join("/");
}

/** Whether this op kind carries a request body worth sending with `--data`. */
function hasBody(
	method: string,
	body: unknown,
): body is Record<string, unknown> {
	if (method !== "POST" || body === null || typeof body !== "object") {
		return false;
	}
	// `entry.request` always carries at least `{ refs }`; the curl body should
	// be the persisted snapshot MINUS the refs bookkeeping (refs are URL/body
	// material the SDK assembles, not literal request JSON the operator pastes).
	const keys = Object.keys(body as Record<string, unknown>).filter(
		(k) => k !== "refs",
	);
	return keys.length > 0;
}

/** Single-quote a value for safe inclusion in a `'…'` shell argument. */
function shellSingleQuote(value: string): string {
	// Close quote, escaped literal quote, reopen — POSIX-portable.
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Strips the `refs` bookkeeping key from the snapshot so the `--data` body is
 * the actual (redacted) request JSON. Returns undefined when nothing remains.
 */
function curlBody(request: unknown, watermark = false): string | undefined {
	if (request === null || typeof request !== "object") {
		return undefined;
	}
	const {
		refs: _refs,
		internalHevcV2: _internalHevcV2,
		bcfVersion: _bcfVersion,
		...rest
	} = request as Record<string, unknown>;
	if (watermark) {
		delete rest.inputKey;
		delete rest.imagePath;
		delete rest.imageInput;
		rest.image = "{{WATERMARK_IMAGE_URL}}";
	}
	if (Object.keys(rest).length === 0) {
		return undefined;
	}
	return JSON.stringify(rest, null, 2);
}

/**
 * Why no curl could be built. A CODE plus the step kind, not a sentence: this package
 * is UI-free (ARCHITECTURE §2), so it cannot hold a translator, and the reason is
 * rendered as a tooltip in a Japanese UI. The caller maps the code to copy — the same
 * split `ingest-coordinates.ts` and `dvrGaugeModel` use.
 */
export type CurlUnavailable =
	/** No single Bitmovin endpoint maps to this step kind (reads, list-resolves, fan-outs). */
	| { code: "NO_ENDPOINT"; kind: string }
	/** The request needs vault fields that are intentionally absent from saved logs. */
	| { code: "VAULT_FIELDS_OMITTED"; kind: string }
	/** The endpoint exists but the step lacks a ref the URL template needs. */
	| { code: "UNRESOLVED_PATH_PARAMS"; kind: string }
	/** An older or unvalidated VTT snapshot contains a URL that cannot be exported safely. */
	| { code: "UNSAFE_EXTERNAL_VTT_URL"; kind: string };

export type CurlResult =
	| { ok: true; command: string }
	| ({ ok: false } & CurlUnavailable);

/**
 * Returns the curl command for a step, or a `CurlUnavailable` code saying why not.
 * The placeholder auth header is a shell variable — NEVER a real key.
 */
export function curlForStep(
	entry: StepLogEntry,
	options: CurlOptions = {},
): CurlResult {
	if (
		entry.kind === "CREATE_INPUT_S3_ROLE_BASED" ||
		entry.kind === "CREATE_OUTPUT_S3_ROLE_BASED" ||
		entry.kind === "CREATE_DRM_CENC" ||
		entry.kind === "CREATE_DRM_FAIRPLAY" ||
		entry.kind === "CREATE_DRM_TYPED" ||
		entry.kind === "CREATE_DRM_SPEKE"
	) {
		return { ok: false, code: "VAULT_FIELDS_OMITTED", kind: entry.kind };
	}
	let endpoint = ENDPOINTS[entry.kind];
	if (
		entry.kind === "CREATE_DASH_CONTENT_PROTECTION" &&
		entry.payload.representationKind !== undefined &&
		!["FMP4", "WEBM", "CMAF", "FMP4_DRM", "ADAPTATION_SET"].includes(
			String(entry.payload.representationKind),
		)
	)
		return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
	if (
		(entry.kind === "CREATE_MANIFEST_HLS" ||
			entry.kind === "CREATE_MANIFEST_DASH") &&
		entry.payload.generationMode === "DEFAULT"
	)
		endpoint = {
			method: "POST",
			template: `/encoding/manifests/${entry.kind === "CREATE_MANIFEST_HLS" ? "hls" : "dash"}/default`,
		};
	if (
		entry.kind === "CREATE_MANIFEST_SMOOTH" &&
		entry.payload.generationMode === "DEFAULT"
	)
		endpoint = {
			method: "POST",
			template: "/encoding/manifests/smooth/default",
		};
	if (
		entry.kind === "CREATE_HLS_CUSTOM_TAG" &&
		entry.payload.target === "STREAM"
	)
		endpoint = {
			method: "POST",
			template:
				"/encoding/manifests/hls/:manifestId/streams/:streamInfoId/custom-tags",
		};
	if (
		(entry.kind === "CREATE_DASH_REPRESENTATION_FMP4" ||
			entry.kind === "CREATE_DASH_REPRESENTATION_MP4") &&
		entry.refs.drmId
	)
		endpoint = {
			method: "POST",
			template: `/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/${entry.kind === "CREATE_DASH_REPRESENTATION_FMP4" ? "fmp4" : "mp4"}/drm`,
		};
	if (entry.kind === "CREATE_DASH_CONTENT_PROTECTION") {
		const kind = entry.payload.representationKind;
		if (kind === "WEBM")
			endpoint = {
				method: "POST",
				template:
					"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/webm/:representationId/contentprotection",
			};
		else if (kind === "ADAPTATION_SET")
			endpoint = {
				method: "POST",
				template:
					"/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/contentprotection",
			};
		else if (kind === "CMAF" || kind === "FMP4_DRM")
			endpoint = {
				method: "POST",
				template: `/encoding/manifests/dash/:manifestId/periods/:periodId/adaptationsets/:adaptationSetId/representations/${kind === "CMAF" ? "cmaf" : "fmp4/drm"}/:representationId/contentprotection`,
			};
	}
	if (
		entry.kind === "CREATE_CODEC_H265" &&
		entry.payload.internalHevcV2 === true
	)
		endpoint = {
			method: "POST",
			template: "/encoding/configurations/video/h265v2",
		};
	let request = entry.request;
	if (entry.kind === "START_LIVE_ENCODING") {
		const option = entry.payload.encodingOption;
		if (
			option !== undefined &&
			option !== "HD" &&
			option !== "CUSTOM" &&
			option !== "CHANNEL"
		)
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		const snapshot = liveStartCurlSnapshot(entry);
		if (snapshot.code)
			return { ok: false, code: snapshot.code, kind: entry.kind };
		entry = { ...entry, refs: snapshot.refs };
		request = snapshot.request;
		if (option === "HD" || option === "CHANNEL")
			endpoint = {
				method: "POST",
				template: `/encoding/encodings/:encodingId/live/${option === "HD" ? "hd" : "channel"}/start`,
			};
	}
	if (!endpoint) {
		return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
	}
	if (entry.kind === "CREATE_NIELSEN_WATERMARK") {
		const { refs, ...body } = (request ?? {}) as Record<string, unknown>;
		if (
			!refs ||
			typeof refs !== "object" ||
			!("encodingId" in refs) ||
			!providerId(refs.encodingId)
		)
			return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
		const parsed = nielsenWatermarkingSchema.safeParse(body);
		if (!parsed.success)
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		entry = { ...entry, refs: { encodingId: refs.encodingId } };
		request = parsed.data;
	}
	const ingest = entry.kind === "CREATE_INGEST_INPUT_STREAM";
	const snapshotPath =
		entry.request &&
		typeof entry.request === "object" &&
		"inputPath" in entry.request
			? entry.request.inputPath
			: undefined;
	const sensitiveIngest =
		ingest &&
		typeof snapshotPath === "string" &&
		(snapshotPath.includes(REDACTED) || hasPrivateStorageLocator(snapshotPath));
	const caption =
		entry.kind === "CREATE_CEA608_INPUT_STREAM" ||
		entry.kind === "CREATE_CEA708_INPUT_STREAM" ||
		entry.kind === "CREATE_DVB_SUBTITLE_INPUT_STREAM";
	if (
		entry.kind === "CREATE_DOLBY_VISION_INPUT_STREAM" ||
		caption ||
		sensitiveIngest
	) {
		if (
			ingest &&
			entry.response &&
			typeof entry.response === "object" &&
			"inputReceiptId" in entry.response
		)
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		const data = request as Record<string, unknown> | null | undefined;
		const refs = data?.refs as Record<string, unknown> | undefined;
		const proven = hasRecordedObjectInput(entry, data, options.objectInputs);
		const replay = { ...data };
		const completed = hasCompletedResource(entry);
		if (
			typeof refs?.encodingId !== "string" ||
			!refs.encodingId.trim() ||
			typeof refs.inputId !== "string" ||
			!refs.inputId.trim()
		)
			return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
		for (const field of ingest || caption
			? ["inputPath"]
			: ["videoInputPath", "metadataInputPath"]) {
			const actual = data?.[field];
			const compiled = entry.payload[field];
			if (
				actual === undefined &&
				compiled === undefined &&
				field === "metadataInputPath"
			)
				continue;
			const verified =
				proven && completed && matchesRecordedObjectPath(actual, compiled);
			const restored = verified ? compiled : actual;
			if (
				typeof restored !== "string" ||
				!restored ||
				(restored.includes(REDACTED) &&
					!(
						verified &&
						authoredObjectPath(
							options.plan,
							entry.step,
							entry.refs.inputId,
							field,
							restored,
						)
					)) ||
				hasPrivateStorageLocator(restored, verified ? "OBJECT_KEY" : "UNKNOWN")
			)
				return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
			replay[field] = restored;
		}
		entry = { ...entry, refs: { encodingId: refs.encodingId } };
		replay.inputId = refs.inputId;
		request = replay;
	}
	if (entry.kind === "CREATE_HDR10_PLUS_INPUT_STREAM") {
		const snapshot = request as Record<string, unknown> | null | undefined;
		const refs = snapshot?.refs as Record<string, unknown> | undefined;
		if (
			typeof refs?.encodingId !== "string" ||
			!refs.encodingId.trim() ||
			typeof refs.inputId !== "string" ||
			!refs.inputId.trim()
		)
			return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
		const source = hdr10PlusStreamSchema.safeParse({
			key: "source",
			inputKey: "input",
			videoInputPath: recordedObjectPath(
				snapshot?.videoInputPath,
				entry.payload.videoInputPath,
			),
			metadataInputPath: recordedObjectPath(
				snapshot?.metadataInputPath,
				entry.payload.metadataInputPath,
			),
			selectionMode: snapshot?.selectionMode,
			position: snapshot?.position,
		});
		if (!source.success)
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		const { videoInputPath, metadataInputPath, selectionMode, position } =
			source.data;
		entry = { ...entry, refs: { encodingId: refs.encodingId } };
		request = {
			type: "HDR10_PLUS",
			inputId: refs.inputId,
			videoInputPath,
			metadataInputPath,
			selectionMode,
			position,
		};
	}
	if (
		[
			"CREATE_FILTER_ENHANCED_DEINTERLACE",
			"CREATE_FILTER_CONFORM",
			"CREATE_FILTER_INTERLACE",
			"CREATE_FILTER_ENHANCED_WATERMARK",
			"CREATE_FILTER_AUDIO_MIX",
			"CREATE_FILTER_DOLBY_LOUDNESS",
		].includes(entry.kind)
	) {
		if (!request || typeof request !== "object" || Array.isArray(request))
			return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
		// Generated SDK filter models put their discriminator on the wire even
		// when all user-editable options are unset.
		request = { ...request, type: entry.kind.slice("CREATE_FILTER_".length) };
	}
	let filterBody: string | undefined;
	if (entry.kind === "CREATE_STREAM_FILTERS") {
		const attachment = streamFilterAttachment(request);
		if (!attachment)
			return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
		entry = { ...entry, refs: attachment.refs };
		filterBody = JSON.stringify(attachment.body, null, 2);
	}
	if (entry.kind === "CREATE_CODEC_H262" || entry.kind === "CREATE_CODEC_MP3") {
		try {
			request = nativeDeliveryCodecBody(
				entry.kind === "CREATE_CODEC_H262" ? "H262" : "MP3",
				request,
			);
		} catch {
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		}
	}
	const muxingSnapshot = nativeMuxingCurlSnapshot(entry);
	if (muxingSnapshot === false)
		return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
	if (muxingSnapshot) {
		request = muxingSnapshot.request;
		entry = { ...entry, refs: muxingSnapshot.refs };
	}
	const manifestSnapshot = manifestCurlSnapshot(entry);
	if (manifestSnapshot === false)
		return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
	if (manifestSnapshot) {
		request = manifestSnapshot.request;
		entry = { ...entry, refs: manifestSnapshot.refs };
	}
	if (
		[
			"CREATE_CODEC_AAC",
			"CREATE_CODEC_HE_AAC_V1",
			"CREATE_CODEC_HE_AAC_V2",
		].includes(entry.kind) &&
		request !== null &&
		typeof request === "object" &&
		!Array.isArray(request)
	) {
		const snapshot = request as Record<string, unknown>;
		if (snapshot.channelLayout !== undefined) {
			const name = "AacChannelLayout";
			const layout = codecEnumSchema(name).safeParse(snapshot.channelLayout);
			if (!layout.success)
				return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
			const values: Readonly<Record<string, string>> = CODEC_ENUM_VALUES[name];
			request = { ...snapshot, channelLayout: values[layout.data] };
		}
	}
	if (
		[
			"CREATE_CODEC_H264",
			"CREATE_CODEC_H265",
			"CREATE_CODEC_VP9",
			"CREATE_CODEC_AV1",
		].includes(entry.kind) &&
		request !== null &&
		typeof request === "object" &&
		!Array.isArray(request)
	) {
		try {
			const codec = entry.kind.slice("CREATE_CODEC_".length) as DetailCodec;
			const snapshot = request as Record<string, unknown>;
			// A historical request may contain a preset or slice count no longer accepted.
			if (codec === "H264") {
				h264RenditionSchema.shape.slices.parse(snapshot.slices);
				h264RenditionSchema.shape.presetConfiguration.parse(
					snapshot.presetConfiguration,
				);
			} else if (codec === "H265") {
				h265RenditionSchema.shape.presetConfiguration.parse(
					snapshot.presetConfiguration,
				);
			}
			request = { ...request, ...codecDetailWireControls(codec, request) };
		} catch {
			return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
		}
	}

	if (
		(entry.kind === "CREATE_HLS_VTT_MEDIA" ||
			entry.kind === "CREATE_DASH_REPRESENTATION_VTT") &&
		!externalVttUrlSchema.safeParse(
			request !== null && typeof request === "object" && "vttUrl" in request
				? request.vttUrl
				: undefined,
		).success
	)
		return { ok: false, code: "UNSAFE_EXTERNAL_VTT_URL", kind: entry.kind };
	if (
		entry.kind === "CREATE_CODEC_AV1" &&
		request !== null &&
		typeof request === "object" &&
		!Array.isArray(request)
	) {
		const snapshot = request as Record<string, unknown>;
		if (
			Object.hasOwn(snapshot, "maxLevel") &&
			snapshot.maxLevel !== undefined
		) {
			const level = codecEnumSchema("LevelAv1").safeParse(snapshot.maxLevel);
			if (!level.success)
				return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
			const levels: Readonly<Record<string, string>> =
				CODEC_ENUM_VALUES.LevelAv1;
			request = { ...snapshot, maxLevel: levels[level.data] };
		}
	}
	if (
		!manifestSnapshot &&
		(entry.kind === "CREATE_DASH_REPRESENTATION_MP4" ||
			entry.kind === "CREATE_DASH_CONTENT_PROTECTION")
	) {
		// These variants assemble their SDK body from resolved request refs;
		// entry.refs still names the compiler's producing steps.
		const snapshot =
			request !== null && typeof request === "object" && !Array.isArray(request)
				? (request as Record<string, unknown>)
				: {};
		const refs =
			snapshot.refs !== null &&
			typeof snapshot.refs === "object" &&
			!Array.isArray(snapshot.refs)
				? (snapshot.refs as Record<string, unknown>)
				: {};
		const contentProtection = entry.kind === "CREATE_DASH_CONTENT_PROTECTION";
		const encrypted =
			contentProtection ||
			"drmId" in entry.refs ||
			Object.hasOwn(refs, "drmId");
		const resolved: Record<string, string> = {};
		for (const key of [
			"manifestId",
			"periodId",
			"adaptationSetId",
			"encodingId",
			"muxingId",
			...(contentProtection ? ["representationId"] : []),
			...(encrypted ? ["drmId"] : []),
		]) {
			const value = refs[key];
			if (typeof value !== "string" || value.length === 0)
				return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
			resolved[key] = value;
		}
		entry = { ...entry, refs: resolved };
		const bodyRefs = {
			encodingId: resolved.encodingId,
			muxingId: resolved.muxingId,
			...(encrypted ? { drmId: resolved.drmId } : {}),
		};
		if (contentProtection) {
			const kind = entry.payload.representationKind;
			if (kind !== undefined && kind !== "FMP4" && kind !== "WEBM")
				return { ok: false, code: "NO_ENDPOINT", kind: entry.kind };
			if (kind === "WEBM")
				endpoint = {
					...endpoint,
					template: endpoint.template.replace(
						"/representations/fmp4/",
						"/representations/webm/",
					),
				};
			request = { typeDiscriminator: "CONTENT_PROTECTION", ...bodyRefs };
		} else {
			if (
				typeof snapshot.filePath !== "string" ||
				snapshot.filePath.length === 0
			)
				return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
			if (encrypted)
				endpoint = { ...endpoint, template: `${endpoint.template}/drm` };
			request = {
				typeDiscriminator: encrypted ? "DRM_MP4" : "MP4",
				type: snapshot?.type,
				filePath: snapshot?.filePath,
				...bodyRefs,
			};
		}
	}
	const path = fillTemplate(endpoint.template, entry);
	if (path === null) {
		return { ok: false, code: "UNRESOLVED_PATH_PARAMS", kind: entry.kind };
	}
	const base = (options.baseUrl ?? "https://api.bitmovin.com/v1").replace(
		/\/$/,
		"",
	);
	const url = `${base}${path}`;

	const lines = [`curl -X ${endpoint.method} ${shellSingleQuote(url)}`];
	// References expand in the operator's shell; this app never reads the values.
	lines.push(`  -H "X-Api-Key: $BITMOVIN_API_KEY"`);
	if (options.includeOrgHeader) {
		lines.push(`  -H "X-Tenant-Org-Id: $BITMOVIN_TENANT_ORG_ID"`);
	}
	if (typeof entry.payload.bcfVersion === "string")
		lines.push(
			`  -H ${shellSingleQuote(`X-BITMOVIN-BCF-VERSION: ${entry.payload.bcfVersion}`)}`,
		);
	const body =
		filterBody ??
		(hasBody(endpoint.method, request)
			? curlBody(
					request,
					entry.kind === "CREATE_FILTER_WATERMARK" ||
						entry.kind === "CREATE_FILTER_ENHANCED_WATERMARK",
				)
			: undefined);
	if (body !== undefined) {
		lines.push(`  -H 'Content-Type: application/json'`);
		lines.push(`  --data ${shellSingleQuote(body)}`);
	}
	return { ok: true, command: lines.join(" \\\n") };
}

function recordedObjectPath(actual: unknown, compiled: unknown) {
	if (typeof actual !== "string" || !actual.includes(REDACTED)) return actual;
	if (typeof compiled !== "string") return undefined;
	// The unredacted compiler payload records the exact object key. Older
	// snapshot writers masked through the first or last @ of a path segment.
	return actual === compiled || matchesHistoricalUserinfoMask(actual, compiled)
		? compiled
		: undefined;
}

/** True when a step has a mappable, fully-resolvable curl. */
export function canCurlStep(entry: StepLogEntry): boolean {
	return curlForStep(entry).ok;
}
