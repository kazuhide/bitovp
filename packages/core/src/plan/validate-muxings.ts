import {
	DOLBY_VISION_AUDIO_CODECS,
	MUXING_CODEC_MATRIX,
	UNMEASURED_MUXING_KINDS,
	UNVERIFIED_DOLBY_VISION_MUXING_KINDS,
	UNVERIFIED_MUXING_CODECS,
	unmeasuredKindDetail,
} from "./muxing-codecs";
import {
	isFileOnlyMuxingKind,
	muxingStreamKeys,
	physicalMuxingKind,
	supportsCencPlayReadyCustomAttributes,
	supportsProgressiveTsSampleAesCodec,
	supportsSingleTrackMuxingConditionMode,
	VOD_DRM_MUXINGS,
} from "./muxing-streams";
import { outputKindHasAcl } from "./role-output-acl";
import { AUDIO_CODECS, type EncodingPlan, type PlanRendition } from "./schema";
import type { PlanIssue, PlanValidationOptions } from "./validate";

type RenditionIndex = ReadonlyMap<string, PlanRendition>;

/** Record every stream packaged by a container for later unused-rendition checks. */
export function validateMuxings(
	plan: EncodingPlan,
	issues: PlanIssue[],
	{
		renditionKeys,
		renditionByKey,
		outputKeys,
	}: {
		renditionKeys: ReadonlySet<string>;
		renditionByKey: RenditionIndex;
		outputKeys: ReadonlySet<string>;
	},
) {
	const muxedRenditions = new Set<string>();
	for (const [index, muxing] of plan.muxings.entries()) {
		// EVERY stream the container packages, not just the primary. The
		// unmuxed-rendition rail below reads `muxedRenditions`, and counting
		// only `streamKey` would report a muxed-in audio rendition as "never
		// packaged" — about a rendition that is packaged, inside the video
		// container the operator deliberately put it in.
		const containerKeys = muxingStreamKeys(muxing);
		for (const [at, streamKey] of containerKeys.entries()) {
			const path =
				at === 0
					? `muxings[${index}].streamKey`
					: `muxings[${index}].additionalStreamKeys[${at - 1}]`;
			if (!renditionKeys.has(streamKey)) {
				issues.push({
					code: "PLAN_UNRESOLVED_REF",
					level: "error",
					message: `muxing "${muxing.key}" references unknown rendition "${streamKey}"`,
					path,
				});
			}
			muxedRenditions.add(streamKey);
		}
		// A container listing the same rendition twice would send Bitmovin two
		// MuxingStream entries for one stream. Nothing downstream can tell that
		// apart from a genuine second track, so it is refused here.
		const duplicated = containerKeys.filter(
			(key, at) => containerKeys.indexOf(key) !== at,
		);
		if (duplicated.length > 0) {
			issues.push({
				code: "PLAN_MUXING_DUPLICATE_STREAM",
				level: "error",
				message: `muxing "${muxing.key}" packages rendition "${duplicated[0]}" more than once`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		// One picture per container. Two video streams in one TS is legal
		// MPEG-TS and unplayable as an HLS variant — the player has no way to
		// choose, and the ladder rung it is supposed to BE becomes ambiguous.
		// Everything muxed alongside a picture has to be audio.
		const videoInContainer = containerKeys.filter((key) => {
			const packaged = renditionByKey.get(key);
			return (
				packaged !== undefined &&
				packaged.codec !== "WEBVTT" &&
				packaged.codec !== "IMSC" &&
				packaged.codec !== "DVB_SUBTITLE" &&
				!AUDIO_CODECS.has(packaged.codec)
			);
		});
		// The picture is stream 0. Not a style rule — `streamKey` is what the
		// VMAF target resolver, the verification compiler and the detail view
		// all use to answer "which rendition is this container FOR", and each
		// of them would quietly miss a container whose video sat in the
		// additional list behind an audio primary. Cheaper to make the plan
		// hold the invariant than to teach four readers to look for it.
		if (
			videoInContainer.length === 1 &&
			videoInContainer[0] !== muxing.streamKey
		) {
			issues.push({
				code: "PLAN_MUXING_VIDEO_NOT_PRIMARY",
				level: "error",
				message: `muxing "${muxing.key}" muxes video rendition "${videoInContainer[0]}" behind a non-video primary — the video belongs in streamKey, with the audio in additionalStreamKeys`,
				path: `muxings[${index}].streamKey`,
			});
		}
		/**
		 * C2 (review) — A CONTAINER BELONGS TO ONE ENCODING.
		 *
		 * Bitmovin creates a muxing under a specific encoding, so every stream
		 * in it must live there too. Before multi-stream containers existed
		 * this was true by construction: one stream, its own encoding.
		 *
		 * The compiler emits a muxing on the LAST of its constituent
		 * renditions, and that loop is nested inside the per-encoding one — so
		 * a container whose primary is in encoding A and whose muxed-in track
		 * is in encoding B compiles with `encodingId` naming B while `streamId`
		 * still names A's stream. `refIdList` resolves both (the steps exist),
		 * so the malformed request reaches Bitmovin only AFTER both encodings
		 * are created and billed — exactly the mid-run class the emit-position
		 * fix was written to remove, on the axis it did not cover.
		 *
		 * Pointing the op at the primary's encoding instead is NOT the fix: the
		 * additional stream would still be foreign to it. The plan has to be
		 * refused. Precedent in this file: the encoding-scoped input-stream
		 * rail above.
		 */
		const containerEncodings = new Set(
			containerKeys.flatMap((key) => {
				const packaged = renditionByKey.get(key);
				return packaged === undefined ? [] : [packaged.encodingKey ?? ""];
			}),
		);
		if (containerEncodings.size > 1) {
			issues.push({
				code: "PLAN_MUXING_CROSS_ENCODING",
				level: "error",
				message: `muxing "${muxing.key}" packages renditions from more than one encoding (${[...containerEncodings].map((e) => (e === "" ? "(implicit)" : e)).join(", ")}) — a container belongs to exactly one`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		const conditional = containerKeys.some(
			(key) => renditionByKey.get(key)?.conditions !== undefined,
		);
		const mode = muxing.streamConditionsMode;
		if (
			muxing.kind === "MXF" &&
			mode === "DROP_STREAM" &&
			renditionByKey.get(muxing.streamKey)?.conditions
		) {
			issues.push({
				code: "PLAN_MXF_CONDITIONAL_VIDEO",
				level: "error",
				message:
					"XDCAM MXF requires a picture. Choose to omit the entire output when the picture fails its condition.",
				path: `muxings[${index}].streamConditionsMode`,
			});
		}
		if (
			mode &&
			(!conditional ||
				(containerKeys.length < 2 &&
					!supportsSingleTrackMuxingConditionMode(muxing)))
		) {
			issues.push({
				code: "PLAN_MUXING_CONDITION_MODE_UNUSED",
				level: "error",
				message:
					"Choose a track omission policy only for a supported output with a conditional track.",
				path: `muxings[${index}].streamConditionsMode`,
			});
		} else if (!mode && containerKeys.length > 1 && conditional) {
			issues.push({
				code: "PLAN_MUXING_CONDITIONAL_STREAM",
				level: "warning",
				message: `Muxing "${muxing.key}" carries a conditional track. The encoder defaults to dropping the output if a track condition fails. Set streamConditionsMode to choose an explicit policy.`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		if (
			muxing.kind === "FMP4" &&
			muxing.ptsAlignMode &&
			!["H264", "H265"].includes(
				renditionByKey.get(muxing.streamKey)?.codec ?? "",
			)
		) {
			issues.push({
				code: "PLAN_MUXING_PTS_CODEC",
				level: "error",
				message: "fMP4 timestamp alignment requires H.264 or H.265 video.",
				path: `muxings[${index}].ptsAlignMode`,
			});
		}
		if (videoInContainer.length > 1) {
			issues.push({
				code: "PLAN_MUXING_MULTIPLE_VIDEO",
				level: "error",
				message: `muxing "${muxing.key}" packages ${videoInContainer.length} video renditions (${videoInContainer.join(", ")}) — a container carries at most one picture, with audio muxed alongside it`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		/**
		 * ONE ADDRESSABLE AUDIO TRACK PER CONTAINER .
		 *
		 * MPEG-TS happily carries several audio PIDs, and a `.mp4` several
		 * audio tracks — the container is not the constraint. The MANIFEST is:
		 * an HLS variant references a MUXING, and there is no syntax for
		 * choosing between the tracks inside it. A second track is encoded,
		 * stored and delivered, and no player can ever reach it. The
		 * `MULTIPLE_VIDEO` rail above says the same thing about pictures; this
		 * is its missing twin, flagged in review as a suggestion and shipped
		 * without it until the owner hit it in the wizard.
		 *
		 * TS is an ERROR: every TS delivery this app builds is HLS, so the
		 * second track is unreachable by construction. MP4 is a WARNING: a
		 * progressive file legitimately carries several tracks and a player
		 * opening the FILE can pick between them — it is only the manifest
		 * families we generate (byte-range HLS, Smooth, DASH on-demand) that
		 * cannot address it, so the plan may be exactly what was meant.
		 */
		const audioInContainer = containerKeys.filter((key) => {
			const packaged = renditionByKey.get(key);
			return packaged !== undefined && AUDIO_CODECS.has(packaged.codec);
		});
		if (
			muxing.kind === "MXF" &&
			renditionByKey.get(muxing.streamKey)?.codec === "PCM"
		) {
			issues.push({
				code: "PLAN_MXF_VIDEO",
				level: "error",
				path: `muxings[${index}].streamKey`,
				message: "XDCAM MXF requires an H.262 video stream.",
			});
		}
		if (audioInContainer.length > 1) {
			issues.push({
				code: "PLAN_MUXING_MULTIPLE_AUDIO",
				level: muxing.kind === "TS" ? "error" : "warning",
				// A whole-file kind is on no manifest, so "a manifest references
				// the container" would be a sentence about something that does not
				// exist. What is true of it is narrower, and unmeasured.
				message: isFileOnlyMuxingKind(muxing.kind)
					? `muxing "${muxing.key}" (${muxing.kind}) packages ${audioInContainer.length} audio renditions (${audioInContainer.join(", ")}) — a file can hold several audio tracks, but nothing this app generates chooses between them: which one plays is up to whatever opens the file, and a multi-track ${muxing.kind} output has not been measured here`
					: `muxing "${muxing.key}" (${muxing.kind}) packages ${audioInContainer.length} audio renditions (${audioInContainer.join(", ")}) — a manifest references the CONTAINER, so only the first is reachable and the rest are encoded and delivered to nobody`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		if (muxing.destination && !outputKeys.has(muxing.destination.outputKey)) {
			issues.push({
				code: "PLAN_UNRESOLVED_REF",
				level: "error",
				message: `muxing "${muxing.key}" references unknown output "${muxing.destination.outputKey}"`,
				path: `muxings[${index}].destination.outputKey`,
			});
		}
		// A muxing without a destination writes nowhere unless a DRM
		// resource carries the (encrypted) output for it.
		if (
			!muxing.destination &&
			!plan.drm.some((d) => d.muxingKey === muxing.key)
		) {
			issues.push({
				code: "PLAN_MUXING_NO_OUTPUT",
				level: "error",
				message: `muxing "${muxing.key}" has no destination and no DRM resource carrying one — its output would be discarded`,
				path: `muxings[${index}]`,
			});
		}
		// A container this app has never seen the API accept. Said once per
		// muxing, at plan time, so the operator learns it before the encode is
		// billed rather than from a 400 thirty ops in.
		if (UNMEASURED_MUXING_KINDS.has(muxing.kind)) {
			issues.push({
				code: "PLAN_MUXING_UNMEASURED_KIND",
				level: "warning",
				message: `muxing "${muxing.key}" writes a ${muxing.kind} container, ${unmeasuredKindDetail(muxing.kind)} — the request is built from the SDK model alone, so check the first output before relying on it`,
				path: `muxings[${index}].kind`,
			});
		}
		// Container/codec matrix: each muxing kind has a closed set of codecs
		// it can package (`MUXING_CODEC_MATRIX`, module scope — the packaging
		// form reads the same table).
		const target = renditionByKey.get(muxing.streamKey);
		if (muxing.kind === "BROADCAST_TS") {
			const settings = muxing.configuration;
			const invalidTrack = containerKeys.some((key) => {
				const codec = renditionByKey.get(key)?.codec;
				const track = settings?.trackSettings?.[key];
				return (
					(codec === "DVB_SUBTITLE" &&
						(key === muxing.streamKey ||
							track ||
							settings?.trackAlignPes?.[key] !== undefined)) ||
					(codec !== "DVB_SUBTITLE" &&
						settings?.subtitleTrackRates?.[key] !== undefined) ||
					(codec !== "DD" && track?.useATSCBufferModel !== undefined) ||
					(codec !== "H264" &&
						(track?.insertAccessUnitDelimiterInAvc !== undefined ||
							track?.maxDecodeDelay !== undefined))
				);
			});
			if (invalidTrack)
				issues.push({
					code: "PLAN_MUXING_TRACK_SETTINGS",
					level: "error",
					message:
						"Broadcast TS track settings must match the codecs of the attached streams",
					path: `muxings[${index}].configuration`,
				});
		}
		if (
			muxing.kind === "TEXT" &&
			muxing.startOffset !== undefined &&
			target?.codec === "IMSC"
		) {
			issues.push({
				code: "PLAN_MUXING_TIMESTAMP_CODEC",
				level: "error",
				message: "The subtitle timestamp offset is available only for WebVTT",
				path: `muxings[${index}].startOffset`,
			});
		}
		if (target) {
			const allowed = MUXING_CODEC_MATRIX;
			// The matrix judges EVERY stream in the container. It used to see
			// only the primary, which was complete while a container held one
			// stream and silently stopped being complete when it could hold
			// two: a WEBVTT or DDPLUS rendition muxed into a TS would have
			// reached the encoder unchecked, because the H264 primary passed.
			for (const [at, streamKey] of containerKeys.entries()) {
				const packaged = renditionByKey.get(streamKey);
				if (!packaged) {
					continue; // already reported as an unresolved ref above
				}
				// Historical audio already has a migration error on the rendition itself.
				if (packaged.codec === "AC3" || packaged.codec === "EAC3") continue;
				// The AV1 Dolby Vision path exposed here is fMP4 only.
				const av1DolbyVision =
					packaged.codec === "AV1" &&
					packaged.dynamicRangeFormat?.startsWith("DOLBY_VISION_PROFILE_10_");
				if (av1DolbyVision && muxing.kind !== "FMP4") {
					issues.push({
						code: "PLAN_MUXING_CODEC_MISMATCH",
						level: "error",
						message: `muxing "${muxing.key}" (${muxing.kind}) cannot package AV1 Dolby Vision rendition "${packaged.key}" — this path supports fMP4 only`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
					continue;
				}
				if (!allowed[muxing.kind].includes(packaged.codec)) {
					issues.push({
						code: "PLAN_MUXING_CODEC_MISMATCH",
						level: "error",
						message: `muxing "${muxing.key}" (${muxing.kind}) cannot package the ${packaged.codec} rendition "${packaged.key}" — allowed: ${allowed[muxing.kind].join("/")}`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
				} else if (
					UNVERIFIED_MUXING_CODECS[muxing.kind]?.includes(packaged.codec)
				) {
					issues.push({
						code: "PLAN_MUXING_UNVERIFIED_CODEC",
						level: "warning",
						message: `muxing "${muxing.key}" (${muxing.kind}) packages the ${packaged.codec} rendition "${packaged.key}": no Bitmovin document was found that names that combination, as supported or as not, and this app has no live encode of it — the encoding may be refused, so check the first output before relying on it`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
				} else if (
					packaged.codec === "H265" &&
					packaged.dynamicRangeFormat?.startsWith("DOLBY_VISION") &&
					UNVERIFIED_DOLBY_VISION_MUXING_KINDS.includes(muxing.kind)
				) {
					issues.push({
						code: "PLAN_MUXING_UNVERIFIED_CODEC",
						level: "warning",
						message: `muxing "${muxing.key}" (${muxing.kind}) packages the Dolby Vision rendition "${packaged.key}": the Bitmovin documents read for this check name Dolby Vision for fMP4 and MP4 only, and this app has no live encode of it in this container — the encoding may be refused or the file may carry no Dolby Vision signalling, so check the first output before relying on it`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
				}
			}
			// Audio beside Dolby Vision video in one container. A codec the row
			// does not hold, or one already warned of as unlisted, has its issue.
			const dolbyVisionVideo = containerKeys.find((streamKey) => {
				const packaged = renditionByKey.get(streamKey);
				return (
					(packaged?.codec === "H265" || packaged?.codec === "AV1") &&
					packaged.dynamicRangeFormat?.startsWith("DOLBY_VISION")
				);
			});
			if (dolbyVisionVideo !== undefined) {
				for (const [at, streamKey] of containerKeys.entries()) {
					const packaged = renditionByKey.get(streamKey);
					if (
						!packaged ||
						!AUDIO_CODECS.has(packaged.codec) ||
						DOLBY_VISION_AUDIO_CODECS.includes(packaged.codec) ||
						!allowed[muxing.kind].includes(packaged.codec) ||
						UNVERIFIED_MUXING_CODECS[muxing.kind]?.includes(packaged.codec)
					) {
						continue;
					}
					issues.push({
						code: "PLAN_MUXING_DOLBY_VISION_AUDIO",
						level: "warning",
						message: `muxing "${muxing.key}" (${muxing.kind}) packages the ${packaged.codec} rendition "${packaged.key}" beside the Dolby Vision rendition "${dolbyVisionVideo}": Bitmovin's rules for a muxing that carries Dolby Vision video name AAC and Dolby Atmos audio only, and this app has no live encode of the pair — the encoding may be refused, so check the first output before relying on it, or carry the audio as AAC`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
				}
			}
			// AV1 in a fragmented MP4 is taken for DASH on-demand only. Bitmovin's
			// VOD rulebook: "AV1 streams in a fragmented MP4 muxing are only
			// allowed when fragmentedMP4MuxingManifestType is DASH_ON_DEMAND or
			// NONE." A plan cannot say NONE, and the API reads a fragmented MP4
			// with no type as Smooth ("If this is not set, Smooth Streaming is
			// assumed", Mp4Muxing reference), so DASH_ON_DEMAND is the one type
			// left. The row held no AV1 before, which refused these with every
			// other AV1 MP4; an unfragmented AV1 MP4 is the file the row gained.
			if (
				muxing.kind === "MP4" &&
				muxing.fragmentDuration !== undefined &&
				muxing.manifestType !== "DASH_ON_DEMAND"
			) {
				for (const [at, streamKey] of containerKeys.entries()) {
					if (renditionByKey.get(streamKey)?.codec !== "AV1") {
						continue;
					}
					issues.push({
						code: "PLAN_MP4_AV1_FRAGMENTED_MANIFEST_TYPE",
						level: "error",
						message: `muxing "${muxing.key}" is a fragmented MP4 ${muxing.manifestType === undefined ? "with no manifestType, which Bitmovin reads as SMOOTH," : `for ${muxing.manifestType}`} and packages the AV1 rendition "${streamKey}": Bitmovin takes AV1 in a fragmented MP4 for DASH_ON_DEMAND only — set manifestType to DASH_ON_DEMAND, drop fragmentDuration to write a plain MP4 file, or package the rendition as fMP4`,
						path:
							at === 0
								? `muxings[${index}].streamKey`
								: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
					});
				}
			}
			// AV1 with another stream in one progressive WebM is in the table and
			// in a Bitmovin release note as refused ("Added validation that if
			// AV1 is used in progressive WebM muxing, no other streams are
			// allowed in that muxing", REST API Services 1.4.0). The note is old
			// and no later one was found that says either way, so the plan is
			// warned and not refused: the provider answers at muxing creation,
			// before anything is encoded.
			if (
				muxing.kind === "PROGRESSIVE_WEBM" &&
				containerKeys.length > 1 &&
				containerKeys.some(
					(streamKey) => renditionByKey.get(streamKey)?.codec === "AV1",
				)
			) {
				issues.push({
					code: "PLAN_MUXING_AV1_NOT_ALONE",
					level: "warning",
					message: `muxing "${muxing.key}" puts AV1 video and ${containerKeys.length - 1 === 1 ? "another stream" : "other streams"} in one progressive WebM file: Bitmovin's API release notes say such a muxing takes no other stream beside AV1, and no later note was found that says otherwise — the encoding may be refused, so check the first output, or write the AV1 video to a file of its own, or to an MP4 with AAC audio`,
					path: `muxings[${index}].additionalStreamKeys`,
				});
			}
			// DolbyVision MP4 track signaling only makes sense on a DV H265
			// muxing (the OnDemand sample sets DVH1 on the DV ladder only).
			if (
				muxing.kind === "MP4" &&
				muxing.dolbyVisionConfiguration &&
				!(
					target.codec === "H265" &&
					target.dynamicRangeFormat?.startsWith("DOLBY_VISION")
				)
			) {
				issues.push({
					code: "PLAN_MUXING_DV_CONFIG_MISMATCH",
					level: "error",
					message: `muxing "${muxing.key}" sets dolbyVisionConfiguration but its rendition "${target.key}" is not a DolbyVision H265 stream`,
					path: `muxings[${index}].dolbyVisionConfiguration`,
				});
			}
			// SegmentBase playback needs the sidx index — the sample marks
			// fragment_duration as mandatory for DASH_ON_DEMAND.
			if (
				muxing.kind === "MP4" &&
				muxing.manifestType === "DASH_ON_DEMAND" &&
				muxing.fragmentDuration === undefined
			) {
				issues.push({
					code: "PLAN_MP4_FRAGMENT_DURATION_MISSING",
					level: "error",
					message: `muxing "${muxing.key}" sets manifestType DASH_ON_DEMAND without fragmentDuration — sidx fragmentation requires it`,
					path: `muxings[${index}].fragmentDuration`,
				});
			}
		}
	}

	return muxedRenditions;
}

/** Run after the AISA destination check so diagnostics retain their original order. */
export function validateMuxingDrm(
	plan: EncodingPlan,
	issues: PlanIssue[],
	renditionByKey: RenditionIndex,
	options: Pick<PlanValidationOptions, "credentialProviders">,
) {
	// DRM: resolve refs, enforce the drm-kind × container matrix and C9
	// (CENC ivSize: CTR→8 bytes, CBC→16 bytes).
	const muxingByKey = new Map(plan.muxings.map((m) => [m.key, m]));
	for (const [index, drm] of plan.drm.entries()) {
		const muxing = muxingByKey.get(drm.muxingKey);
		if (
			(muxing?.kind === "TS" || muxing?.kind === "PROGRESSIVE_TS") &&
			muxingStreamKeys(muxing).some((key) => {
				const codec = renditionByKey.get(key)?.codec;
				return codec === "AC3" || codec === "EAC3";
			})
		) {
			issues.push({
				code: "PLAN_DRM_AUDIO_TS_UNSUPPORTED",
				level: "error",
				path: `drm[${index}].muxingKey`,
				message:
					"AC3/EAC3 audio cannot be encrypted in TS containers; choose fMP4 encryption or an unencrypted supported container",
			});
		}
		if (!muxing) {
			issues.push({
				code: "PLAN_UNRESOLVED_REF",
				level: "error",
				message: `drm "${drm.key}" references unknown muxing "${drm.muxingKey}"`,
				path: `drm[${index}].muxingKey`,
			});
		} else if (
			!VOD_DRM_MUXINGS[drm.kind].includes(physicalMuxingKind(muxing))
		) {
			issues.push({
				code: "PLAN_DRM_MUXING_MISMATCH",
				level: "error",
				message: `drm "${drm.key}" (${drm.kind}) cannot encrypt the ${muxing.kind} muxing "${muxing.key}" — allowed: ${VOD_DRM_MUXINGS[drm.kind].join("/")}`,
				path: `drm[${index}].muxingKey`,
			});
		}
		if (muxing?.kind === "PROGRESSIVE_TS" && drm.kind === "AES") {
			if (drm.iv) {
				issues.push({
					code: "PLAN_PROGRESSIVE_TS_AES_IV",
					level: "error",
					path: `drm[${index}].iv`,
					message: "Progressive TS AES requires the IV to be omitted",
				});
			}
			if (
				drm.method === "SAMPLE_AES" &&
				muxingStreamKeys(muxing).some((key) => {
					const codec = renditionByKey.get(key)?.codec;
					return (
						codec !== undefined && !supportsProgressiveTsSampleAesCodec(codec)
					);
				})
			) {
				issues.push({
					code: "PLAN_PROGRESSIVE_TS_SAMPLE_AES_CODEC",
					level: "error",
					path: `drm[${index}].method`,
					message:
						"Progressive TS SAMPLE-AES supports H.264 video and AAC audio. Use AES-128 for whole-file encryption with other supported codecs",
				});
			}
		}
		const drmOutput = plan.outputs.find(
			(output) => output.key === drm.destination.outputKey,
		);
		if (!drmOutput) {
			issues.push({
				code: "PLAN_UNRESOLVED_REF",
				level: "error",
				message: `drm "${drm.key}" references unknown output "${drm.destination.outputKey}"`,
				path: `drm[${index}].destination.outputKey`,
			});
		} else if (drm.destination.acl && !outputKindHasAcl(drmOutput.kind)) {
			issues.push({
				code: "DRM_OUTPUT_ACL",
				level: "error",
				message: `${drmOutput.kind} does not support object ACLs for DRM output`,
				path: `drm[${index}].destination.acl`,
			});
		}
		if (drm.kind === "SPEKE") {
			const provider = options.credentialProviders?.get(drm.credentialId);
			if (provider && provider !== "DRM_SPEKE")
				issues.push({
					code: "DRM_CREDENTIAL",
					level: "error",
					message: `drm "${drm.key}" needs a SPEKE key provider credential`,
					path: `drm[${index}].credentialId`,
				});
			if (
				drm.systemIds.some((id) =>
					[
						"94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
						"3ea8778f-7742-4bf9-b18b-e834b2acbd47",
					].includes(id.toLowerCase()),
				) &&
				!drm.iv
			)
				issues.push({
					code: "DRM_IV",
					level: "error",
					message: `drm "${drm.key}": FairPlay/AES-128 requires a 16-byte IV`,
					path: `drm[${index}].iv`,
				});
		}
		if (drm.kind !== "SPEKE") {
			const provider = options.credentialProviders?.get(drm.credentialId);
			const useSeed = drm.kind === "PLAYREADY" && drm.keySource === "KEY_SEED";
			if (
				provider &&
				provider !== (useSeed ? "DRM_PLAYREADY_KEY_SEED" : "DRM_CENC")
			)
				issues.push({
					code: "DRM_CREDENTIAL",
					level: "error",
					message: useSeed
						? "Select a vaulted PlayReady key seed."
						: "This DRM configuration requires a vaulted DRM content key.",
					path: `drm[${index}].credentialId`,
				});
		}
		if (drm.kind === "CENC") {
			const playReady = drm.playReady;
			if (
				muxing &&
				playReady?.additionalInformation &&
				(!supportsCencPlayReadyCustomAttributes(
					physicalMuxingKind(muxing),
					renditionByKey.get(muxing.streamKey)?.codec,
				) ||
					(!playReady.laUrl && !playReady.pssh))
			) {
				issues.push({
					code: "PLAN_DRM_PLAYREADY_CUSTOM_ATTRIBUTES",
					level: "error",
					message:
						"PlayReady custom attributes require a license URL or PSSH and fMP4, MP4, or AV1 WebM packaging.",
					path: `drm[${index}].playReady.additionalInformation.wrmHeaderCustomAttributes`,
				});
			}
			const mode = drm.encryptionMode ?? "CTR";
			const expected = mode === "CBC" ? "IV_16_BYTES" : "IV_8_BYTES";
			if (drm.ivSize && drm.ivSize !== expected) {
				issues.push({
					code: "C9",
					level: "error",
					message: `drm "${drm.key}": CENC ${mode} requires ivSize ${expected} (got ${drm.ivSize})`,
					path: `drm[${index}].ivSize`,
				});
			}
		}
	}

	return muxingByKey;
}
