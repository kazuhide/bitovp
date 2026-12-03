import { checkAkamaiMslConstraints } from "../plan/akamai-msl-constraint";
import { checkH26xCodecControls } from "../plan/codec-controls";
import { checkCodecDetailControls } from "../plan/codec-detail-controls";
import { checkSecretEgressHosts, type EgressSite } from "../plan/egress";
import { checkMslEncoderVersion } from "../plan/msl-encoder-version";
import {
	muxingStreamKeys,
	supportsSingleTrackMuxingConditionMode,
} from "../plan/muxing-streams";
import { outputStorageKeys } from "../plan/output-files";
import { AUDIO_CODECS } from "../plan/schema";
import { checkStreamConditions } from "../plan/stream-condition-validation";
import type { PlanIssue, PlanValidationOptions } from "../plan/validate";
import { isAisaManagedLivePlan, validateAisaManagedLivePlan } from "./aisa";
import {
	liveHlsAudioName,
	liveHlsEntryUri,
	liveHlsEntryUris,
	selectLiveManifestMuxings,
} from "./compiler";
import { liveDvbBurnInIssues, liveDvbIssues } from "./dvb-subtitles";
import { LIVE_MANIFEST_ELEMENT_BUDGET } from "./dvr";
import {
	isLiveAacChannelLayout,
	resolveLiveEncodingOption,
} from "./encoding-option";
import { checkLiveHlsVideoUris } from "./hls-video-uri-validation";
import { liveManifestDetailIssues } from "./manifest-details";
import { liveManifestPathIssues } from "./manifest-paths";
import {
	liveManifestElementEstimate,
	liveManifestSegmentLists,
} from "./manifest-segment-lists";
import {
	liveDrmIssues,
	liveFallbackRegionIssues,
	liveMediaDestination,
} from "./protection";
import {
	isMoqMuxingKind,
	type LiveChannelPlan,
	liveInputSelectionMode,
	SRT_LISTENER_PORTS,
} from "./schema";
import { AGGREGATE_CLOUD_REGIONS } from "./startup";

/**
 * Cross-field validation for live channel plans — runs after zod parsing,
 * before compilation (same contract as plan/validate). LIVE_* codes are
 * structural; the SRT and REDUNDANT_RTMP codes duplicate the schema
 * superRefines for plans constructed in TS without parsing; C8 is the DVR
 * element budget.
 *
 * Deliberately schema-covered (no validator duplicate): streamKey format,
 * reupload intervals ≥30, SRT keyLength↔credentialId, the static-ingest
 * GENERATE/ASSIGN refinement.
 *
 * Codecs: the live encoder supports H264/H265 video and AAC/DD/DDPLUS
 * audio. VP9, Dolby Atmos and WebVTT subtitle tracks are VOD-only — the
 * rendition union is shared, so the rail closes the gap.
 */

/**
 * The live encoder's codec support matrix, exported because the feeder's
 * ingest preflight  needs the SAME video/audio split to work out
 * what media type each declared ingest position expects. A second copy in the
 * worker would drift the moment a codec is added here.
 */
export const LIVE_VIDEO_CODECS = new Set(["H264", "H265"]);
export const LIVE_AUDIO_CODECS = new Set([
	"AAC",
	"HE_AAC_V1",
	"HE_AAC_V2",
	"DDPLUS",
	"DD",
]);

/** Container/codec matrix for the live muxing kinds (mirror of VOD's). */
const LIVE_MUXING_ALLOWED: Record<string, string[]> = {
	FMP4: ["H264", "H265", "AAC", "HE_AAC_V1", "HE_AAC_V2", "DDPLUS", "DD"],
	CMAF: ["H264", "AAC"],
	TS: ["H264", "AAC", "HE_AAC_V1", "HE_AAC_V2"],
	// Deliberately scoped to the provider's HD progressive-archive regression.
	MP4: ["H264", "AAC"],
};

function checkUniqueKeys(
	items: { key: string }[],
	collection: string,
	issues: PlanIssue[],
): void {
	const seen = new Set<string>();
	for (const item of items) {
		if (seen.has(item.key)) {
			issues.push({
				code: "LIVE_DUPLICATE_KEY",
				level: "error",
				message: `Duplicate key "${item.key}" in ${collection}`,
				path: collection,
			});
		}
		seen.add(item.key);
	}
}

type SrtConnectionLike = {
	mode: "LISTENER" | "CALLER";
	host?: string;
	port: number;
};

function checkSrtConnection(
	connection: SrtConnectionLike,
	path: string,
	issues: PlanIssue[],
): void {
	if (connection.mode === "CALLER" && !connection.host) {
		issues.push({
			code: "SRT_CALLER_NEEDS_HOST",
			level: "error",
			message: "SRT CALLER mode requires host (Bitmovin dials the source)",
			path: `${path}.host`,
		});
	}
	if (connection.mode === "LISTENER" && connection.host) {
		// Duplicates the schema refine for TS-constructed plans — the SDK
		// marks host as CALLER-only; a LISTENER host would be silently dead.
		issues.push({
			code: "SRT_LISTENER_HOST_FORBIDDEN",
			level: "error",
			message: "SRT LISTENER mode must not set host (CALLER-only field)",
			path: `${path}.host`,
		});
	}
	if (
		connection.mode === "LISTENER" &&
		!SRT_LISTENER_PORTS.includes(
			connection.port as (typeof SRT_LISTENER_PORTS)[number],
		)
	) {
		issues.push({
			code: "SRT_LISTENER_PORT",
			level: "error",
			message: `SRT LISTENER port must be one of ${SRT_LISTENER_PORTS.join("/")} (got ${connection.port})`,
			path: `${path}.port`,
		});
	}
}

/**
 * Regions that don't pin a concrete datacenter (AUTO + continent/provider
 * aggregates) — a region-bound static IP cannot be guaranteed to match.
 */
// Derived from the hoisted core list ( PR1 closed the
// duplicated-list nit): static-IP contexts use the aggregates as-is —
// EXTERNAL is deliberately NOT here (a Cloud Connect region can hold a
// region-bound static IP; the pool list appends EXTERNAL for its own
// reason at its own site).
const LIVE_UNPINNED_REGIONS = new Set<string>(AGGREGATE_CLOUD_REGIONS);

/** Every place this channel makes the encoder POST vault material to a host. */
function secretEgressSites(plan: LiveChannelPlan): EgressSite[] {
	const sites: EgressSite[] = [];
	const poisEndpoint = plan.start.esam?.poisEndpoint;
	// Only when a POIS CREDENTIAL rides. C22 scopes this rail by "does a vaulted
	// secret egress here", explicitly not by "is this field a URL" — and with no
	// credential nothing vaulted egresses. Without this condition the validator
	// blocked an unauthenticated POIS endpoint at submit (400) that the worker
	// then allowed at execution: the two sides disagreed, and the symptom was a
	// false rejection of a case the constraint does not cover (review catch).
	if (poisEndpoint && plan.start.esam?.poisCredentialId !== undefined) {
		sites.push({
			field: "start.esam.poisEndpoint",
			url: poisEndpoint,
			carries: "the ESAM POIS username and password",
		});
	}
	return sites;
}

function moqOutputIssues(
	plan: LiveChannelPlan,
	options: PlanValidationOptions,
): PlanIssue[] {
	const outputs = plan.outputs.filter((output) => output.kind === "MOQ");
	if (outputs.length === 0) return [];
	const issues: PlanIssue[] = [];
	const reject = (code: string, path: string, message: string) =>
		issues.push({ code, level: "error", path, message });
	if (options.credentialProviders)
		for (const [index, output] of plan.outputs.entries())
			if (
				output.kind === "MOQ" &&
				options.credentialProviders.get(output.credentialId) !== "MOQ"
			)
				reject(
					"LIVE_MOQ_CREDENTIAL_PROVIDER",
					`outputs.${index}.credentialId`,
					"MoQ output requires an available MoQ relay credential",
				);
	if (outputs.length !== 1 || plan.outputs.length !== 1)
		reject(
			"LIVE_MOQ_EXCLUSIVE_OUTPUT",
			"outputs",
			"MoQ evaluation requires one dedicated MoQ output without other output types",
		);
	if (plan.deliveryMirrors?.length)
		reject(
			"LIVE_MOQ_MIRRORS_UNSUPPORTED",
			"deliveryMirrors",
			"MoQ delivery cannot use delivery mirrors",
		);
	if (plan.liveManifests.length)
		reject(
			"LIVE_MOQ_MANIFESTS_UNSUPPORTED",
			"liveManifests",
			"MoQ publishes its own catalog; omit HLS and DASH manifests",
		);
	if (plan.drm?.length)
		reject(
			"LIVE_MOQ_DRM_UNSUPPORTED",
			"drm",
			"MoQ output does not support DRM",
		);
	if (plan.adMarkers?.scte35 || plan.start.adInsertion || plan.start.esam)
		reject(
			"LIVE_MOQ_ADS_UNSUPPORTED",
			"start",
			"MoQ output does not support SCTE-35 or ad insertion",
		);
	for (const [index, rendition] of plan.renditions.entries()) {
		if (rendition.codec !== "H264" && rendition.codec !== "AAC")
			reject(
				"LIVE_MOQ_CODEC_UNSUPPORTED",
				`renditions.${index}.codec`,
				"MoQ output supports H264 video and AAC audio only",
			);
		if (
			plan.muxings.filter(
				(muxing) =>
					isMoqMuxingKind(muxing.kind) && muxing.streamKey === rendition.key,
			).length !== 1
		)
			reject(
				"LIVE_MOQ_RENDITION_MUXING",
				`renditions.${index}`,
				`MoQ rendition "${rendition.key}" requires exactly one FMP4 or CMAF muxing`,
			);
	}
	for (const [index, muxing] of plan.muxings.entries()) {
		if (!isMoqMuxingKind(muxing.kind))
			reject(
				"LIVE_MOQ_MUXING_UNSUPPORTED",
				`muxings.${index}.kind`,
				"MoQ output supports FMP4 and CMAF muxing",
			);
		if (!outputs.some((output) => output.key === muxing.destination?.outputKey))
			reject(
				"LIVE_MOQ_DESTINATION",
				`muxings.${index}.destination`,
				"Every MoQ muxing must write directly to the MoQ output",
			);
	}
	return issues;
}

export function validateLiveChannel(
	plan: LiveChannelPlan,
	options: PlanValidationOptions = {},
): PlanIssue[] {
	if (isAisaManagedLivePlan(plan)) return validateAisaManagedLivePlan(plan);
	const issues: PlanIssue[] = [
		...moqOutputIssues(plan, options),
		...liveManifestPathIssues(plan),
		...liveDvbIssues(plan),
		...liveDvbBurnInIssues(plan),
		...liveManifestDetailIssues(plan),
		...liveDrmIssues(plan, options),
		...liveFallbackRegionIssues(plan),
		...checkLiveHlsVideoUris(plan),
	];
	issues.push(...checkH26xCodecControls(plan.renditions));
	issues.push(...checkStreamConditions(plan.renditions, true));
	issues.push(...checkCodecDetailControls(plan.renditions));
	if (plan.start.encodingOption === "HD") {
		const resolution = resolveLiveEncodingOption(plan);
		if (resolution.encodingOption !== "HD")
			issues.push({
				code: "LIVE_HD_INCOMPATIBLE",
				level: "error",
				path: "start.encodingOption",
				message: `Live HD is incompatible: ${resolution.reasons.map((reason) => reason.code).join(", ")}`,
			});
	}

	checkUniqueKeys(plan.outputs, "outputs", issues);
	checkUniqueKeys(plan.ingest, "ingest", issues);
	checkUniqueKeys(plan.renditions, "renditions", issues);
	checkUniqueKeys(plan.muxings, "muxings", issues);
	checkUniqueKeys(plan.liveManifests, "liveManifests", issues);

	// Live deliveryMirrors (2026-08-23, MSL4+Object-Storage simultaneous):
	// Every key resolves and no mirror key appears twice. Unlike VOD, Live
	// excludes a readable storage destination's own output during compilation.
	// Delivery-only outputs retain the overlap refusal: MSL primary/mirror
	// mixed roles need a separate verifier topology contract before admission.
	if (plan.deliveryMirrors) {
		const outputKeys = new Set(plan.outputs.map((o) => o.key));
		const seenMirrors = new Set<string>();
		for (const [index, mirror] of plan.deliveryMirrors.entries()) {
			if (!outputKeys.has(mirror.outputKey)) {
				issues.push({
					code: "PLAN_UNRESOLVED_REF",
					level: "error",
					message: `deliveryMirrors[${index}] references unknown output "${mirror.outputKey}"`,
					path: `deliveryMirrors.${index}.outputKey`,
				});
			}
			if (seenMirrors.has(mirror.outputKey)) {
				issues.push({
					code: "PLAN_DUPLICATE_KEY",
					level: "error",
					message: `deliveryMirrors lists output "${mirror.outputKey}" twice`,
					path: `deliveryMirrors.${index}.outputKey`,
				});
			}
			seenMirrors.add(mirror.outputKey);
		}
		const storageKeys = new Set(
			plan.outputs
				.filter((output) =>
					["S3", "GENERIC_S3", "GCS", "GCS_SERVICE_ACCOUNT", "AZURE"].includes(
						output.kind,
					),
				)
				.map((output) => output.key),
		);
		const sites = [
			...plan.muxings.map((muxing, index) => ({
				path: `muxings.${index}`,
				destination: muxing.destination,
			})),
			...(plan.drm ?? []).map((drm, index) => ({
				path: `drm.${index}`,
				destination: drm.destination,
			})),
			...plan.liveManifests.map((manifest, index) => ({
				path: `liveManifests.${index}`,
				destination: manifest.destination,
			})),
		];
		for (const { path, destination } of sites) {
			if (
				destination &&
				seenMirrors.has(destination.outputKey) &&
				!storageKeys.has(destination.outputKey)
			) {
				issues.push({
					code: "PLAN_DUPLICATE_KEY",
					level: "error",
					message: `${path} writes to delivery-only output "${destination.outputKey}" which is ALSO a delivery mirror — self mirrors are supported only for readable storage outputs`,
					path: `${path}.destination.outputKey`,
				});
			}
		}
	}

	if (
		plan.bitmovin.infrastructure &&
		plan.bitmovin.cloudRegion !== "EXTERNAL"
	) {
		// C18 — same contract as the VOD rail: Cloud Connect requires the
		// top-level region to be EXTERNAL; the in-infrastructure region rides
		// InfrastructureSettings.cloudRegion.
		issues.push({
			code: "LIVE_INFRASTRUCTURE_REQUIRES_EXTERNAL_REGION",
			level: "error",
			message: `bitmovin.infrastructure is set but cloudRegion is "${plan.bitmovin.cloudRegion}" — Cloud Connect requires cloudRegion EXTERNAL (the in-infrastructure region rides InfrastructureSettings.cloudRegion)`,
			path: "bitmovin.cloudRegion",
		});
	}
	if (
		!plan.bitmovin.infrastructure &&
		plan.bitmovin.cloudRegion === "EXTERNAL"
	) {
		// C18 inverse — EXTERNAL with no infrastructure block (e.g. the
		// wizard's fill-then-clear path, or an imported plan).
		issues.push({
			code: "LIVE_EXTERNAL_REGION_REQUIRES_INFRASTRUCTURE",
			level: "error",
			message:
				"cloudRegion EXTERNAL declares a Cloud Connect run but no bitmovin.infrastructure block is set — fill the infrastructure pair or pick a managed-cloud region",
			path: "bitmovin.cloudRegion",
		});
	}
	{
		// C19: adInsertion.clockSynchronizationMode vs an HLS manifest's
		// programDateTimeSettings.source — both set and mismatched fails the
		// ENCODING at Bitmovin (SDK doc contract), so it is an error here.
		const clockMode = plan.start.adInsertion?.clockSynchronizationMode;
		if (clockMode) {
			plan.liveManifests.forEach((m, i) => {
				if (m.kind !== "HLS") {
					return;
				}
				const src = m.programDateTimeSettings?.source;
				if (src && src !== clockMode) {
					issues.push({
						code: "LIVE_CLOCK_SYNC_PDT_CONFLICT",
						level: "error",
						message: `adInsertion.clockSynchronizationMode is ${clockMode} but HLS manifest "${m.key}" sets programDateTimeSettings.source ${src} — mismatched modes FAIL the encoding (align them or set only one)`,
						path: `liveManifests[${i}].programDateTimeSettings.source`,
					});
				}
			});
		}
		// CacheControl headers are honoured on S3/GCS/Azure outputs only.
		// GCS_SERVICE_ACCOUNT is GCS (same provider, different credential
		// shape) so it counts as supported (review catch M4). GENERIC_S3 does
		// NOT: Bitmovin models it as a distinct output type, and the doc names
		// only the three above — recorded in C19 rather than left implicit.
		if (plan.start.cacheControl) {
			const CACHE_CONTROL_PROVIDERS = new Set([
				"S3",
				"GCS",
				"GCS_SERVICE_ACCOUNT",
				"AZURE",
			]);
			const unsupported = plan.outputs.filter(
				(o) => !CACHE_CONTROL_PROVIDERS.has(o.kind),
			);
			if (unsupported.length > 0) {
				issues.push({
					code: "LIVE_CACHE_CONTROL_PROVIDER",
					level: "warning",
					message: `cacheControl settings are honoured on S3/GCS/Azure outputs only — output(s) ${unsupported.map((o) => `"${o.key}" (${o.kind})`).join(", ")} will ignore them`,
					path: "start.cacheControl",
				});
			}
		}
	}
	if (
		plan.bitmovin.staticIpId &&
		LIVE_UNPINNED_REGIONS.has(plan.bitmovin.cloudRegion)
	) {
		// C16 — a StaticIp is region-bound; an AUTO/aggregate encoding region
		// can land elsewhere and the encoding errors at start. Warn, never
		// clamp (C8 philosophy).
		issues.push({
			code: "LIVE_STATIC_IP_REGION_UNPINNED",
			level: "warning",
			message: `staticIpId is set but cloudRegion is "${plan.bitmovin.cloudRegion}" — a static IP is region-bound; pin the encoding to the IP's specific region or the encoding goes to ERROR at create`,
			path: "bitmovin.cloudRegion",
		});
	}

	// Live input rails (schema duplicates — cross-field).
	const input = plan.liveInput;
	if (input.kind === "SRT") {
		checkSrtConnection(input, "liveInput", issues);
		input.backup?.srtInputs.forEach((backup, index) => {
			checkSrtConnection(
				backup,
				`liveInput.backup.srtInputs[${index}]`,
				issues,
			);
		});
	}
	if (input.kind === "REDUNDANT_RTMP") {
		if (
			(input.ingestPoints === undefined) ===
			(input.staticIngestPoints === undefined)
		) {
			issues.push({
				code: "REDUNDANT_RTMP_INGEST_XOR",
				level: "error",
				message:
					"REDUNDANT_RTMP requires exactly one of ingestPoints or staticIngestPoints (the SDK forbids mixing)",
				path: "liveInput.ingestPoints",
			});
		}
	}

	const outputKeys = new Set(plan.outputs.map((o) => o.key));
	const ingestByKey = new Map(
		plan.ingest.map((source) => [source.key, source]),
	);
	const renditionKeys = new Set(plan.renditions.map((r) => r.key));

	const videoSelections = new Set<string>();
	let explicitVideoSelection = false;

	// Renditions: refs, live codec matrix, VOD-only feature rejection.
	for (const [index, rendition] of plan.renditions.entries()) {
		if (
			rendition.codec === "AAC" &&
			!isLiveAacChannelLayout(rendition.channelLayout)
		) {
			issues.push({
				code: "LIVE_AAC_CHANNEL_LAYOUT",
				level: "error",
				path: `renditions[${index}].channelLayout`,
				message:
					"AAC channelLayout must be a supported SDK enum name, such as MONO or CL_STEREO",
			});
		}
		const selection = ingestByKey.get(rendition.ingestKey);
		if (!selection) {
			issues.push({
				code: "LIVE_UNRESOLVED_REF",
				level: "error",
				message: `rendition "${rendition.key}" references unknown ingest "${rendition.ingestKey}"`,
				path: `renditions[${index}].ingestKey`,
			});
		}
		const video = LIVE_VIDEO_CODECS.has(rendition.codec);
		if (!video && !LIVE_AUDIO_CODECS.has(rendition.codec)) {
			issues.push({
				code: "LIVE_CODEC_UNSUPPORTED",
				level: "error",
				message: `rendition "${rendition.key}" (${rendition.codec}) is not live-encodable — live supports H264/H265 + AAC/DD/DDPLUS`,
				path: `renditions[${index}].codec`,
			});
			continue; // the rails below assume a live codec shape
		}
		const selectionMode = selection?.selectionMode;
		if (
			(selectionMode === "VIDEO_RELATIVE" && !video) ||
			(selectionMode === "AUDIO_RELATIVE" && video)
		) {
			issues.push({
				code: "LIVE_INPUT_SELECTION_MEDIA_MISMATCH",
				level: "error",
				path: `renditions[${index}].ingestKey`,
				message:
					"Select video tracks for video renditions and audio tracks for audio renditions",
			});
		}
		if (video) {
			if (selection) {
				explicitVideoSelection ||= selectionMode !== undefined;
				videoSelections.add(
					JSON.stringify([
						selection.inputPath,
						liveInputSelectionMode(selectionMode),
						selection.position,
					]),
				);
			}
			// Per-title is a VOD start-request feature (C1 family) — live
			// ladders are fixed.
			if (
				("mode" in rendition &&
					typeof rendition.mode === "string" &&
					rendition.mode.startsWith("PER_TITLE")) ||
				("perTitleSettings" in rendition && rendition.perTitleSettings)
			) {
				issues.push({
					code: "LIVE_PER_TITLE_UNSUPPORTED",
					level: "error",
					message: `rendition "${rendition.key}" uses a per-title mode — per-title does not exist for live encodings`,
					path: `renditions[${index}].mode`,
				});
			}
			if ("bitrate" in rendition && rendition.bitrate === null) {
				// Null bitrate is the per-title-template idiom; a live encoder
				// (and the manifest uris) need a fixed ladder.
				issues.push({
					code: "LIVE_RENDITION_BITRATE_REQUIRED",
					level: "error",
					message: `rendition "${rendition.key}" has no bitrate — live ladders are fixed (null is the VOD per-title idiom)`,
					path: `renditions[${index}].bitrate`,
				});
			}
			// The shared schema defaults H264 presetConfiguration to the VOD
			// preset — silently encoding a channel with a VOD preset is the
			// trap this warning disarms (LIVE_STANDARD etc. exist).
			if (
				"presetConfiguration" in rendition &&
				typeof rendition.presetConfiguration === "string" &&
				rendition.presetConfiguration.startsWith("VOD_")
			) {
				issues.push({
					code: "LIVE_PRESET_VOD",
					level: "warning",
					message: `rendition "${rendition.key}" uses VOD preset ${rendition.presetConfiguration} — pick a LIVE_* presetConfiguration for live encodings`,
					path: `renditions[${index}].presetConfiguration`,
				});
			}
		}
		// VOD-only stream attachments the live compiler does not emit —
		// rejecting beats silently dropping plan data.
		const unsupported: [string, boolean][] = [
			["burnInSrt", rendition.burnInSrt !== undefined],
			[
				"encodingMode",
				"encodingMode" in rendition && rendition.encodingMode !== undefined,
			],
			[
				"motionCompensatedTemporalFiltering",
				"motionCompensatedTemporalFiltering" in rendition &&
					rendition.motionCompensatedTemporalFiltering !== undefined,
			],
			[
				"rateControlModeConfig",
				"rateControlModeConfig" in rendition &&
					rendition.rateControlModeConfig !== undefined,
			],
			[
				"filters",
				"filters" in rendition && (rendition.filters?.length ?? 0) > 0,
			],
			["nexguard", "nexguard" in rendition && rendition.nexguard !== undefined],
			[
				"encodingKey",
				"encodingKey" in rendition && rendition.encodingKey !== undefined,
			],
			[
				"dashSetKey",
				"dashSetKey" in rendition && rendition.dashSetKey !== undefined,
			],
			["hlsMedia", "hlsMedia" in rendition && rendition.hlsMedia !== undefined],
			[
				"hlsVariantLabel",
				"hlsVariantLabel" in rendition &&
					rendition.hlsVariantLabel !== undefined,
			],
			[
				"dolbyVisionMetadata",
				"dolbyVisionMetadata" in rendition &&
					rendition.dolbyVisionMetadata !== undefined,
			],
		];
		for (const [field, present] of unsupported) {
			if (present) {
				issues.push({
					code: "LIVE_RENDITION_FEATURE_UNSUPPORTED",
					level: "error",
					message:
						field === "encodingMode"
							? `rendition "${rendition.key}" sets codec encodingMode — configure start.liveEncodingMode for Live channels`
							: `rendition "${rendition.key}" sets ${field} — a VOD-only feature the live compiler does not emit`,
					path: `renditions[${index}].${field}`,
				});
			}
		}
	}

	if (explicitVideoSelection && videoSelections.size > 1) {
		issues.push({
			code: "LIVE_VIDEO_INPUT_SELECTION_MISMATCH",
			level: "error",
			path: "ingest",
			message:
				"Use the same input path, selection mode and track position for all video renditions",
		});
	}

	// Muxings: refs, direct or encrypted destinations,
	// container/codec matrix.
	const renditionByKey = new Map(plan.renditions.map((r) => [r.key, r]));
	const muxedRenditions = new Set<string>();
	for (const [index, muxing] of plan.muxings.entries()) {
		// Every stream the container packages — see plan/validate.ts for why
		// the unmuxed rail cannot read `streamKey` alone once a container can
		// hold two.
		const containerKeys = muxingStreamKeys(muxing);
		for (const [at, streamKey] of containerKeys.entries()) {
			const path =
				at === 0
					? `muxings[${index}].streamKey`
					: `muxings[${index}].additionalStreamKeys[${at - 1}]`;
			if (!renditionKeys.has(streamKey)) {
				issues.push({
					code: "LIVE_UNRESOLVED_REF",
					level: "error",
					message: `muxing "${muxing.key}" references unknown rendition "${streamKey}"`,
					path,
				});
			}
			muxedRenditions.add(streamKey);
		}
		if (
			muxing.streamConditionsMode &&
			(!containerKeys.some((key) => renditionByKey.get(key)?.conditions) ||
				(containerKeys.length < 2 &&
					!supportsSingleTrackMuxingConditionMode(muxing)))
		) {
			issues.push({
				code: "LIVE_MUXING_CONDITION_MODE_UNUSED",
				level: "error",
				message:
					"Choose a track omission policy only for a supported output with a conditional track.",
				path: `muxings[${index}].streamConditionsMode`,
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
				code: "LIVE_MUXING_PTS_CODEC",
				level: "error",
				message: "fMP4 timestamp alignment requires H.264 or H.265 video.",
				path: `muxings[${index}].ptsAlignMode`,
			});
		}
		const duplicated = containerKeys.filter(
			(key, at) => containerKeys.indexOf(key) !== at,
		);
		if (duplicated.length > 0) {
			issues.push({
				code: "LIVE_MUXING_DUPLICATE_STREAM",
				level: "error",
				message: `muxing "${muxing.key}" packages rendition "${duplicated[0]}" more than once`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		const videoInContainer = containerKeys.filter((key) => {
			const packaged = renditionByKey.get(key);
			return (
				packaged !== undefined &&
				packaged.codec !== "WEBVTT" &&
				!AUDIO_CODECS.has(packaged.codec)
			);
		});
		if (
			videoInContainer.length === 1 &&
			videoInContainer[0] !== muxing.streamKey
		) {
			issues.push({
				code: "LIVE_MUXING_VIDEO_NOT_PRIMARY",
				level: "error",
				message: `muxing "${muxing.key}" muxes video rendition "${videoInContainer[0]}" behind a non-video primary — the video belongs in streamKey, with the audio in additionalStreamKeys`,
				path: `muxings[${index}].streamKey`,
			});
		}
		if (videoInContainer.length > 1) {
			issues.push({
				code: "LIVE_MUXING_MULTIPLE_VIDEO",
				level: "error",
				message: `muxing "${muxing.key}" packages ${videoInContainer.length} video renditions (${videoInContainer.join(", ")}) — a container carries at most one picture, with audio muxed alongside it`,
				path: `muxings[${index}].additionalStreamKeys`,
			});
		}
		if (
			!muxing.destination &&
			!plan.drm?.some((d) => d.muxingKey === muxing.key)
		) {
			issues.push({
				code: "LIVE_MUXING_NO_DESTINATION",
				level: "error",
				message: `muxing "${muxing.key}" has no destination — a muxing or one of its DRM resources must carry an output`,
				path: `muxings[${index}]`,
			});
		} else if (
			muxing.destination &&
			!outputKeys.has(muxing.destination.outputKey)
		) {
			issues.push({
				code: "LIVE_UNRESOLVED_REF",
				level: "error",
				message: `muxing "${muxing.key}" references unknown output "${muxing.destination.outputKey}"`,
				path: `muxings[${index}].destination.outputKey`,
			});
		}
		if (muxing.kind === "MP4") {
			if (
				muxing.fragmentDuration !== undefined ||
				muxing.minimumFragmentDuration !== undefined ||
				muxing.manifestType !== undefined ||
				muxing.dolbyVisionConfiguration !== undefined
			) {
				issues.push({
					code: "LIVE_MP4_PROGRESSIVE_ONLY",
					level: "error",
					path: `muxings[${index}]`,
					message: `MP4 archive "${muxing.key}" supports plain progressive MP4 only; omit fragmentDuration, minimumFragmentDuration, manifestType and dolbyVisionConfiguration`,
				});
			}
			// Global mirrors retain their existing meaning; reject unsupported
			// targets rather than silently dropping a requested copy.
			const targets = [
				muxing.destination?.outputKey,
				...(plan.deliveryMirrors ?? []).map((mirror) => mirror.outputKey),
			];
			for (const outputKey of new Set(targets)) {
				const output = plan.outputs.find(
					(candidate) => candidate.key === outputKey,
				);
				if (
					output &&
					!["S3", "GENERIC_S3", "GCS", "GCS_SERVICE_ACCOUNT", "AZURE"].includes(
						output.kind,
					)
				) {
					issues.push({
						code: "LIVE_MP4_STORAGE_ONLY",
						level: "error",
						path: `muxings[${index}].destination`,
						message: `MP4 archive "${muxing.key}" reaches non-storage output "${outputKey}" (${output.kind}); use explicit storage and storage-only delivery mirrors`,
					});
				}
			}
		}
		// The matrix judges every packaged stream, not just the primary.
		for (const [at, streamKey] of containerKeys.entries()) {
			const packaged = renditionByKey.get(streamKey);
			if (
				packaged &&
				!(LIVE_MUXING_ALLOWED[muxing.kind] ?? []).includes(packaged.codec)
			) {
				issues.push({
					code: "LIVE_MUXING_CODEC_MISMATCH",
					level: "error",
					message: `muxing "${muxing.key}" (${muxing.kind}) cannot package the ${packaged.codec} rendition "${packaged.key}" — allowed: ${(LIVE_MUXING_ALLOWED[muxing.kind] ?? []).join("/")}`,
					path:
						at === 0
							? `muxings[${index}].streamKey`
							: `muxings[${index}].additionalStreamKeys[${at - 1}]`,
				});
			}
		}
	}
	for (const rendition of plan.renditions) {
		if (!muxedRenditions.has(rendition.key)) {
			// AUDIO is an error, the rest a warning — see plan/validate.ts for
			// why the asymmetry is principled. Live makes it worse: the channel
			// goes ON AIR silent, and every variant names an EXT-X-MEDIA group
			// that was never created, so the fault is invisible until a viewer
			// says so .
			const silentDrop =
				plan.muxings.length > 0 && AUDIO_CODECS.has(rendition.codec);
			issues.push({
				code: "LIVE_UNMUXED_RENDITION",
				level: silentDrop ? "error" : "warning",
				message: silentDrop
					? `audio rendition "${rendition.key}" is not referenced by any muxing — the channel would go on air silent`
					: `rendition "${rendition.key}" is not referenced by any muxing — it will be encoded but never packaged`,
				path: "renditions",
			});
		}
	}

	// Manifests: refs, non-empty DASH selection, segment-path stripping,
	// C8 budget, DVR-window consistency.
	const timeshiftValues = plan.liveManifests.map((m) => m.timeshift);
	const someTimeshift = timeshiftValues.some((t) => t !== undefined);
	for (const [index, manifest] of plan.liveManifests.entries()) {
		const unsupportedCmaf =
			manifest.kind === "HLS" &&
			plan.muxings.some((muxing) => {
				if (muxing.kind !== "CMAF") return false;
				const rendition = plan.renditions.find(
					(r) => r.key === muxing.streamKey,
				);
				if (!rendition) return false;
				const pin = LIVE_AUDIO_CODECS.has(rendition.codec)
					? manifest.audioMuxingKind
					: manifest.videoMuxingKind;
				return (
					pin === undefined &&
					!plan.muxings.some(
						(leg) =>
							leg.streamKey === muxing.streamKey &&
							["FMP4", "TS"].includes(leg.kind),
					)
				);
			});
		if (unsupportedCmaf) {
			issues.push({
				code: "LIVE_HLS_CMAF_UNSUPPORTED",
				level: "error",
				message:
					"CMAF muxings support DASH Template or Timeline; use fMP4 for HLS",
				path: `liveManifests[${index}]`,
			});
		}
		// Re-audit 2026-08-29 BLOCKER-5 : the Akamai MSL4 contract
		// — a manifest output path is EMPTY, or carries a leading AND a trailing
		// slash. The normal wizard used to send `output/<name>` and the edge
		// served 404 for every segment the master referenced; the compiler now
		// publishes MSL manifests at the event root and the segments keep their
		// own prefix under the muxing destinations.
		const mslPrimary = plan.outputs.find(
			(o) =>
				o.key === manifest.destination.outputKey && o.kind === "AKAMAI_MSL",
		);
		if (mslPrimary) {
			const p = manifest.destination.path;
			if (!(p === "" || /^\/.+\/$/.test(p))) {
				issues.push({
					code: "LIVE_MSL_MANIFEST_PATH",
					level: "error",
					message: `liveManifest "${manifest.key}" writes to Akamai MSL output "${mslPrimary.key}" with manifest path "${p}" — MSL4 requires an EMPTY manifest path (the event root) or one with a leading and a trailing slash; segments keep their own prefix under the muxing destinations`,
					path: `liveManifests[${index}].destination.path`,
				});
			}
		}
		if (!outputKeys.has(manifest.destination.outputKey)) {
			issues.push({
				code: "LIVE_UNRESOLVED_REF",
				level: "error",
				message: `liveManifest "${manifest.key}" references unknown output "${manifest.destination.outputKey}"`,
				path: `liveManifests[${index}].destination.outputKey`,
			});
		}
		const selected = selectLiveManifestMuxings(plan, manifest);
		if (outputKeys.has(manifest.destination.outputKey)) {
			const manifestTargets = outputStorageKeys(
				plan,
				manifest.destination.outputKey,
			);
			const missing = selected.filter(({ muxing }) => {
				const destination = liveMediaDestination(plan, muxing, manifest);
				if (!destination || !outputKeys.has(destination.outputKey))
					return false;
				const mediaTargets = outputStorageKeys(plan, destination.outputKey);
				return [...manifestTargets].some((target) => !mediaTargets.has(target));
			});
			if (missing.length)
				issues.push({
					code: "LIVE_MANIFEST_MEDIA_UNAVAILABLE",
					level: "error",
					path: `liveManifests[${index}].destination.outputKey`,
					message: `liveManifest "${manifest.key}" references muxing(s) ${missing.map(({ muxing }) => muxing.key).join(", ")} whose segments are not delivered to every manifest output. Choose a destination receiving those segments or add a delivery mirror.`,
				});
		}
		if (
			manifest.kind === "HLS" &&
			plan.renditions.some((r) => LIVE_VIDEO_CODECS.has(r.codec)) &&
			!selected.some(({ rendition }) => LIVE_VIDEO_CODECS.has(rendition.codec))
		) {
			issues.push({
				code: "LIVE_HLS_VIDEO_UNSELECTED",
				level: "error",
				message: `HLS liveManifest "${manifest.key}" selects no supported video muxing despite video renditions — add an fMP4 or TS video leg matching videoMuxingKind`,
				path: `liveManifests[${index}].videoMuxingKind`,
			});
		}
		if (selected.length === 0) {
			// Both kinds: an empty playback manifest reaching START is the
			// silent-failure mode this codebase bans (DASH: TS legs cannot
			// join an MPD; HLS: muxing-kind pins can deselect every leg).
			issues.push(
				manifest.kind === "DASH"
					? {
							code: "LIVE_DASH_NO_REPRESENTATIONS",
							level: "error",
							message: `DASH liveManifest "${manifest.key}" would contain no representations — it selects fMP4 muxings only and the plan has none for it`,
							path: `liveManifests[${index}]`,
						}
					: {
							code: "LIVE_HLS_NO_ENTRIES",
							level: "error",
							message: `HLS liveManifest "${manifest.key}" would contain no media or variant entries — its videoMuxingKind/audioMuxingKind pins select none of the plan's muxing legs`,
							path: `liveManifests[${index}]`,
						},
			);
		}
		// Derived playlist uris are bitrate-keyed and unique PER RENDITION
		// , so the one collision
		// left is a rendition selected twice — TS+FMP4 legs with no
		// videoMuxingKind/audioMuxingKind pin select BOTH — and two legs on
		// one uri overwrite each other at the origin (silently broken
		// playback). Live has no uri override escape hatch (hlsMedia is
		// VOD-only), so this is an error, not a warning.
		if (manifest.kind === "HLS") {
			const audioEntries = selected.filter(({ rendition }) =>
				AUDIO_CODECS.has(rendition.codec),
			);
			const byName = new Map<string, string>();
			for (const { rendition } of audioEntries) {
				const name = liveHlsAudioName(rendition, audioEntries.length);
				const previous = byName.get(name);
				if (previous && previous !== rendition.key)
					issues.push({
						code: "LIVE_HLS_AUDIO_NAME_COLLISION",
						level: "error",
						message: `Audio renditions "${previous}" and "${rendition.key}" both use the HLS label "${name}". Give each track a distinct display label.`,
						path: `liveManifests[${index}]`,
					});
				byName.set(name, rendition.key);
			}
			const entryUris = liveHlsEntryUris(plan);
			const byUri = new Map<string, string[]>();
			for (const { muxing, rendition } of selected) {
				const uri = entryUris.get(rendition.key) ?? liveHlsEntryUri(rendition);
				byUri.set(uri, [...(byUri.get(uri) ?? []), muxing.key]);
			}
			for (const [uri, muxingKeys] of byUri) {
				if (muxingKeys.length > 1) {
					issues.push({
						code: "LIVE_HLS_URI_COLLISION",
						level: "error",
						message: `HLS liveManifest "${manifest.key}" derives playlist uri "${uri}" for muxings ${muxingKeys.join(", ")} — they would overwrite each other; pin videoMuxingKind/audioMuxingKind so one leg is listed`,
						path: `liveManifests[${index}]`,
					});
				}
			}
		}
		// Flag references outside this manifest directory, matching the VOD rail.
		// The compiler resolves these through parent or absolute paths.
		const raw = manifest.destination.path;
		const base = raw === "" || raw.endsWith("/") ? raw : `${raw}/`;
		const outside = selected
			.filter(
				({ muxing }) =>
					muxing.destination && !muxing.destination.path.startsWith(base),
			)
			.map(({ muxing }) => muxing.key);
		if (outside.length > 0) {
			issues.push({
				code: "LIVE_SEGMENT_PATH_NOT_UNDER_MANIFEST",
				level: "warning",
				message: `muxing(s) ${outside.join(", ")} write outside liveManifest "${manifest.key}" base path — their segment references use parent or absolute paths`,
				path: `liveManifests[${index}].destination.path`,
			});
		}
		// Each distinct playlist/representation reserves its own full DVR sequence.
		const budget = liveManifestElementEstimate(plan, manifest);
		if (budget) {
			const count = liveManifestSegmentLists(plan, manifest).length;
			const math = `Σ ceil(${manifest.timeshift}s timeshift / segmentLength) over ${count} segment lists`;
			if (budget.level === "over")
				issues.push({
					code: "C8",
					level: "error",
					message: `liveManifest "${manifest.key}" needs ~${budget.totalElements} manifest elements (${math}) — over the ~${LIVE_MANIFEST_ELEMENT_BUDGET} budget. Shorten the timeshift, lengthen segments, or reduce segment lists`,
					path: `liveManifests[${index}].timeshift`,
				});
			else if (budget.level === "warning")
				issues.push({
					code: "C8",
					level: "warning",
					message: `liveManifest "${manifest.key}" needs ~${budget.totalElements} manifest elements (${math}) — ${Math.round(budget.utilization * 100)}% of the ~${LIVE_MANIFEST_ELEMENT_BUDGET} budget`,
					path: `liveManifests[${index}].timeshift`,
				});
		}

		if (someTimeshift && manifest.timeshift === undefined) {
			issues.push({
				code: "LIVE_TIMESHIFT_INCONSISTENT",
				level: "warning",
				message: `liveManifest "${manifest.key}" has no timeshift while other manifests define a DVR window — players on this manifest cannot seek back`,
				path: `liveManifests[${index}].timeshift`,
			});
		}
	}

	// Auto-restart timeouts: schema enforces ≥30 on parse; duplicated for
	// TS-constructed plans (the API rejects shorter values).
	const autoRestart = plan.start.autoRestart;
	if (autoRestart) {
		const timeouts: [string, number | undefined][] = [
			["segmentsWrittenTimeout", autoRestart.segmentsWrittenTimeout],
			["bytesWrittenTimeout", autoRestart.bytesWrittenTimeout],
			["framesWrittenTimeout", autoRestart.framesWrittenTimeout],
			["hlsManifestsUpdateTimeout", autoRestart.hlsManifestsUpdateTimeout],
			["dashManifestsUpdateTimeout", autoRestart.dashManifestsUpdateTimeout],
		];
		for (const [field, value] of timeouts) {
			if (value !== undefined && value < 30) {
				issues.push({
					code: "LIVE_AUTORESTART_TIMEOUT",
					level: "error",
					message: `start.autoRestart.${field} is ${value}s — the API minimum is 30s`,
					path: `start.autoRestart.${field}`,
				});
			}
		}
	}

	/**
	 * LIVE_MUXING_UNREFERENCED  — a muxing
	 * that NO manifest selects.
	 *
	 * `LIVE_HLS_NO_ENTRIES` above only fires when a manifest selects NOTHING,
	 * so a PARTIAL loss was silent: an HLS manifest pinned to TS beside a video
	 * rung that is fMP4 selects the audio leg, stays non-empty, and drops the
	 * rung. The encoding still produces it and still writes it to the origin —
	 * paid for, delivered nowhere, and in no playlist.
	 *
	 * Found by a reviewer walking the real UI path: choose Akamai MSL (which
	 * sets the format's container and, in the first cut, a matching pin), go
	 * back to the ladder step, add a rendition — the new rung carries the
	 * schema default container and vanishes from the playlist with only a
	 * warning. The pins are gone now; this is the rail that catches the class
	 * rather than the instance, including a hand-edited plan that never touched
	 * the wizard.
	 *
	 * An error, not a warning: there is no reading under which encoding a
	 * rendition nobody can play is intended.
	 */
	const referenced = new Set<string>();
	for (const manifest of plan.liveManifests) {
		const selected = selectLiveManifestMuxings(plan, manifest);
		for (const { muxing } of selected) {
			referenced.add(muxing.key);
		}
		if (
			manifest.kind === "HLS" &&
			selected.some(({ rendition }) => LIVE_VIDEO_CODECS.has(rendition.codec))
		) {
			// The compiler attaches this group to each emitted video variant.
			const videoGroup = manifest.detailed?.streams?.video;
			for (const media of manifest.detailed?.additionalMedia ?? []) {
				if (media.type === "VIDEO" && media.groupId === videoGroup)
					referenced.add(media.muxingKey);
			}
		}
	}
	for (const [index, muxing] of plan.muxings.entries()) {
		if (
			muxing.kind === "MP4" ||
			referenced.has(muxing.key) ||
			(isMoqMuxingKind(muxing.kind) &&
				plan.outputs.some(
					(output) =>
						output.kind === "MOQ" &&
						output.key === muxing.destination?.outputKey,
				)) ||
			((muxing.kind === "FMP4" || muxing.kind === "CMAF") &&
				[
					muxing.destination?.outputKey,
					...(plan.deliveryMirrors?.map((m) => m.outputKey) ?? []),
				].some((key) =>
					plan.outputs.some(
						(o) => o.key === key && o.kind === "LIVE_MEDIA_INGEST",
					),
				))
		) {
			continue;
		}
		issues.push({
			code: "LIVE_MUXING_UNREFERENCED",
			level: "error",
			message: `muxing "${muxing.key}" (${muxing.kind}) is selected by no playable manifest entry. Check the manifest families, videoMuxingKind/audioMuxingKind pins, and HLS variant video groups`,
			path: `muxings[${index}]`,
		});
	}

	for (const [i, muxing] of plan.muxings.entries()) {
		// CmafMuxing lacks Fmp4Muxing.signalScte35AsEmsg in the pinned SDK.
		if (muxing.kind === "CMAF" && plan.adMarkers?.scte35)
			issues.push({
				code: "LIVE_CMAF_SCTE35_UNSUPPORTED",
				level: "error",
				path: `muxings[${i}]`,
				message:
					"CMAF muxings cannot signal SCTE-35 emsg boxes; use fMP4 for ad markers",
			});
		const targets = [
			muxing.destination?.outputKey,
			...(plan.deliveryMirrors?.map((m) => m.outputKey) ?? []),
		];
		if (
			muxing.kind !== "FMP4" &&
			muxing.kind !== "CMAF" &&
			targets.some((key) =>
				plan.outputs.some(
					(o) => o.key === key && o.kind === "LIVE_MEDIA_INGEST",
				),
			)
		)
			issues.push({
				code: "LIVE_MEDIA_INGEST_FMP4_ONLY",
				level: "error",
				path: `muxings.${i}`,
				message:
					"Live Media Ingest requires fMP4 or CMAF muxings; use a storage destination for archives",
			});
	}
	for (const [i, manifest] of plan.liveManifests.entries()) {
		const targets = [
			manifest.destination.outputKey,
			...(plan.deliveryMirrors?.map((m) => m.outputKey) ?? []),
		];
		if (
			targets.some((key) =>
				plan.outputs.some(
					(o) => o.key === key && o.kind === "LIVE_MEDIA_INGEST",
				),
			)
		)
			issues.push({
				code: "LIVE_MEDIA_INGEST_ORIGIN_MANIFESTS",
				level: "error",
				path: `liveManifests.${i}`,
				message:
					"The receiving Origin generates manifests; use a storage destination for Bitmovin manifests",
			});
	}

	// C31  — the SAME checker the VOD validator runs.
	//
	// This is the path the constraint exists for, and the first cut did not
	// reach it (review-4 #1): `liveChannelPlanSchema` reuses `planOutputSchema`
	// verbatim, so an MSL output parses here exactly as it does for VOD, while
	// validateLiveChannel builds a completely separate issue list. At the time
	// a pasted live plan was the only way to reach MSL at all (the wizard
	// gained a destination selector on 2026-08-18), so the check ran nowhere it
	// mattered. Encrypted destinations and delivery mirrors participate in
	// the same provider constraints as direct muxing outputs.
	issues.push(
		...checkAkamaiMslConstraints({
			encodingKind: "LIVE",
			credentialHasPublishingAuth: options.credentialHasPublishingAuth,
			outputs: plan.outputs,
			muxings: plan.muxings,
			manifests: plan.liveManifests,
			deliveryMirrors: plan.deliveryMirrors,
			drm: plan.drm,
		}),
		...checkMslEncoderVersion(plan.outputs, plan.bitmovin.encoderVersion),
	);

	checkSecretEgressHosts(
		secretEgressSites(plan),
		options.secretEgressAllowedHosts,
		issues,
	);

	return issues;
}
