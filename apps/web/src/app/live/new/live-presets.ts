import { manifestElementEstimate } from "@bitovp/core";
import {
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
	withMslStreamFormat,
} from "./build-live-plan";
import { CMAF_ABR_PRESET, cmafAbrWizardState } from "./cmaf-abr-preset";

import {
	EVALUATION_PRESETS,
	evaluationWizardState,
	isEvaluationPreset,
} from "./evaluation-presets";

export const PLATFORM_LIVE_PRESETS = [
	"mediapackage-v1",
	CMAF_ABR_PRESET,
	"msl5",
	"moq",
] as const;
export const LIVE_PRESETS = [
	...PLATFORM_LIVE_PRESETS,
	...EVALUATION_PRESETS,
] as const;
export type LivePreset = (typeof LIVE_PRESETS)[number];

export function parseLivePreset(value: unknown): LivePreset | undefined {
	return LIVE_PRESETS.find((preset) => preset === value);
}

type FixedOutput = "GENERIC_S3" | "LIVE_MEDIA_INGEST" | "AKAMAI_MSL" | "MOQ";
export const PRESET_PROVIDER: Partial<Record<LivePreset, FixedOutput>> = {
	"mediapackage-v1": "GENERIC_S3",
	[CMAF_ABR_PRESET]: "LIVE_MEDIA_INGEST",
	msl5: "AKAMAI_MSL",
	moq: "MOQ",
	"cmaf-abr-30fps": "LIVE_MEDIA_INGEST",
};

export function isCmafMediaPackagePreset(preset?: LivePreset) {
	return preset === CMAF_ABR_PRESET || preset === "cmaf-abr-30fps";
}

/** Always start fresh. Imported plans and draft restoration have separate paths. */
export function newLiveState(
	preset?: LivePreset,
	prefix = "",
): LiveWizardState {
	const state = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	if (!preset) return state;
	if (preset === CMAF_ABR_PRESET) return cmafAbrWizardState(state);
	if (isEvaluationPreset(preset))
		return evaluationWizardState(state, preset, prefix);
	const required = PRESET_PROVIDER[preset];
	if (required) state.output.kind = required;
	switch (preset) {
		case "mediapackage-v1": {
			state.name = "MediaPackage v1";
			state.output.basePath = prefix;
			state.videos = [
				{
					codec: "H264",
					width: 1280,
					height: 720,
					bitrate: 3_000_000,
					presetConfiguration: "LIVE_STANDARD",
					h264: { rate: 30 },
					extras: { hlsVariantUri: "video.m3u8" },
					container: "TS",
					muxedAudioKeys: ["a128"],
					muxing: {
						path: `${state.output.basePath}/`,
						segmentNaming: "video-%number%.ts",
					},
				},
			];
			state.audios = [
				{
					codec: "AAC",
					rate: 48_000,
					bitrate: 128_000,
					channelLayout: "CL_STEREO",
					extras: { key: "a128" },
					container: "TS",
					ownContainer: false,
				},
			];
			state.manifests.hls.manifestName = "channel.m3u8";
			// Keep the emitted playlist well inside the relay's 256-segment window.
			state.manifests.hls.timeshift = 60;
			state.manifests.hls.liveEdgeOffset = 6;
			return state;
		}
		case "msl5":
			state.name = "MSL5";
			state.output.mslVersion = "MSL5";
			state.output.basePath = "live/MSL5";
			return withMslStreamFormat(state, "CMAF");
		case "moq":
			state.name = "MoQ";
			state.inputKind = "RTMP";
			state.output.moq = {
				key: "origin",
				draftVersion: "DRAFT_16",
				trackNamespace: ["live"],
			};
			state.videos = [
				{
					codec: "H264",
					width: 1280,
					height: 720,
					bitrate: 2_500_000,
					container: "FMP4",
					presetConfiguration: "LIVE_VERYLOW_LATENCY",
					h264: {
						profile: "BASELINE",
						rate: 30,
						minGop: 6,
						maxGop: 6,
						openGop: false,
						bframes: 0,
						rcLookahead: 1,
						sceneCutThreshold: 0,
					},
				},
			];
			state.audios = [
				{
					codec: "AAC",
					bitrate: 128_000,
					rate: 48_000,
					channelLayout: "CL_STEREO",
					container: "FMP4",
				},
			];
			state.segmentLength = 0.2;
			state.manifests.hls.enabled = false;
			state.start.liveEncodingMode = "SINGLE_PASS";
			return state;
	}
}

// Leave room for /runs/<10-digit sequence>-<8-digit ID> within the relay's 800-character limit.
export const MAX_RELAY_BASE = 775;

export function validRelayBucket(value: string): boolean {
	return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value);
}

export function validRelayPrefix(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= MAX_RELAY_BASE &&
		value.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part))
	);
}

export function relayPrefixState(
	state: LiveWizardState,
	basePath: string,
): LiveWizardState {
	const { hls } = state.manifests;
	const destination = hls.destination;
	return {
		...state,
		output: { ...state.output, basePath },
		// A matching explicit destination still follows the same source prefix.
		// Retain any unrelated manual override so it can be corrected in Manifests.
		...(destination?.outputKey === "origin" &&
		destination.path === state.output.basePath
			? {
					manifests: {
						...state.manifests,
						hls: { ...hls, destination: { ...destination, path: basePath } },
					},
				}
			: {}),
		videos: state.videos.map((video, index) =>
			index !== 0
				? video
				: {
						...video,
						muxing: { ...video.muxing, path: `${basePath}/` },
					},
		),
	};
}

export function hasRelayLayout(state: LiveWizardState): boolean {
	const video = state.videos[0];
	return (
		state.output.kind === "GENERIC_S3" &&
		state.manifests.hls.enabled &&
		state.manifests.hls.manifestName === "channel.m3u8" &&
		video?.extras?.hlsVariantUri === "video.m3u8" &&
		video.muxing?.segmentNaming === "video-%number%.ts" &&
		(video.muxing.path === `${state.output.basePath}/` ||
			video.muxing.path === state.output.basePath)
	);
}

export function atCmafIngestRoot(state: LiveWizardState): boolean {
	return (
		state.output.kind === "LIVE_MEDIA_INGEST" &&
		state.videos.length > 0 &&
		[...state.videos, ...state.audios].every(
			(row) => row.container === "CMAF" && row.muxing?.path === "/",
		)
	);
}

/** A single muxed TS playlist. Use the decimal arithmetic used by the core DVR gauge. */
export function relayWindowSupported(state: LiveWizardState): boolean {
	const timeshiftSec = state.manifests.hls.timeshift;
	const segmentLengthSec =
		state.videos[0]?.muxing?.segmentLength ?? state.segmentLength;
	return (
		timeshiftSec !== undefined &&
		Number.isFinite(timeshiftSec) &&
		timeshiftSec > 0 &&
		Number.isFinite(segmentLengthSec) &&
		segmentLengthSec > 0 &&
		manifestElementEstimate({
			timeshiftSec,
			segmentLengthSec,
			renditionCount: 1,
		}).segmentsPerRendition <= 256
	);
}

export function relayTagsSupported(state: LiveWizardState): boolean {
	const { closedCaptions, detailed } = state.manifests.hls;
	return (
		(!closedCaptions || closedCaptions === "NONE") &&
		!state.dvbSubtitles?.length &&
		!state.scte35AdMarkers &&
		!detailed?.additionalMedia?.length &&
		!detailed?.mediaCustomTags?.length &&
		!detailed?.streamCustomTags?.length &&
		!detailed?.streams?.audioGroups &&
		!detailed?.streams?.video
	);
}

/** Only the dedicated v1 profile opts into this stricter contract. */
export function relayLayoutSupported(state: LiveWizardState): boolean {
	const [video] = state.videos;
	const [audio] = state.audios;
	const { destination, videoMuxingKind, drmKind } = state.manifests.hls;
	return (
		hasRelayLayout(state) &&
		relayWindowSupported(state) &&
		relayTagsSupported(state) &&
		videoMuxingKind !== "FMP4" &&
		!drmKind &&
		video?.muxing?.segmentNamingTemplate === undefined &&
		!state.output.publicRead &&
		state.videos.length === 1 &&
		state.audios.length === 1 &&
		video?.codec === "H264" &&
		video.container === "TS" &&
		audio?.codec === "AAC" &&
		audio.ownContainer === false &&
		video.muxedAudioKeys?.length === 1 &&
		video.muxedAudioKeys[0] === audio.extras?.key &&
		(!destination ||
			(destination.outputKey === "origin" &&
				destination.path === state.output.basePath &&
				(destination.acl === undefined || destination.acl === "PRIVATE"))) &&
		!state.manifests.dash.enabled &&
		!state.manifests.additionalHls?.some((row) => row.enabled) &&
		!state.manifests.additionalDash?.some((row) => row.enabled) &&
		!state.drm?.length
	);
}
