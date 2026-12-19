import { joinOutputName, liveOutputName } from "@/lib/output-path";
import type { LiveWizardState } from "./build-live-plan";
import { syncArchivePath } from "./live-output-model";

export const GENERAL_LIVE_PRESETS = [
	"ott-1080p-abr",
	"ott-1080p60-sports",
	"low-latency-fmp4",
] as const;
export const OPERATIONS_LIVE_PRESETS = [
	"srt-redundant",
	"redundant-rtmps-dvr",
	"scte35-ad-dvr",
	"live-archive-mp4",
] as const;
export const STORAGE_LIVE_PRESETS = [
	...GENERAL_LIVE_PRESETS,
	...OPERATIONS_LIVE_PRESETS,
] as const;
export const EVALUATION_PRESETS = [
	...STORAGE_LIVE_PRESETS,
	"cmaf-abr-30fps",
] as const;

type StorageLivePreset = (typeof STORAGE_LIVE_PRESETS)[number];
export type EvaluationPreset = (typeof EVALUATION_PRESETS)[number];

export function isStorageLivePreset(
	value?: string,
): value is StorageLivePreset {
	return STORAGE_LIVE_PRESETS.some((id) => id === value);
}
export function isEvaluationPreset(value?: string): value is EvaluationPreset {
	return value === "cmaf-abr-30fps" || isStorageLivePreset(value);
}

function fixedInput(
	backup: boolean,
): LiveWizardState["redundantRtmp"]["staticIngestPoints"] {
	return (backup ? ["primary", "backup"] : ["primary"]).map((name) => ({
		name,
		streamKeyType: "GENERATE",
		streamKeyId: "",
	}));
}

const WIDTH = { 1080: 1920, 720: 1280, 480: 854, 360: 640 };
type Ladder = readonly (readonly [keyof typeof WIDTH, number])[];

function ladder(preset: EvaluationPreset): Ladder {
	switch (preset) {
		case "ott-1080p-abr":
			return [
				[1080, 5000],
				[720, 2800],
				[480, 1400],
				[360, 800],
			];
		case "ott-1080p60-sports":
			return [
				[1080, 7500],
				[720, 4200],
				[480, 2000],
			];
		case "low-latency-fmp4":
			return [
				[1080, 4500],
				[720, 2500],
				[480, 1200],
			];
		case "cmaf-abr-30fps":
			return [
				[1080, 4500],
				[720, 2500],
				[360, 750],
			];
		default:
			return [
				[1080, 5000],
				[720, 2800],
				[480, 1400],
			];
	}
}

/** Fresh wizard state only. Never infer the input from the destination. */
export function evaluationWizardState(
	state: LiveWizardState,
	preset: EvaluationPreset,
	parent: string,
): LiveWizardState {
	const relay = preset === "cmaf-abr-30fps";
	const sports = preset === "ott-1080p60-sports";
	const short = preset === "low-latency-fmp4";
	const backup = preset === "redundant-rtmps-dvr";
	const scte = preset === "scte35-ad-dvr";
	const archive = preset === "live-archive-mp4";
	const segmentLength = relay ? 1.6 : sports || short ? 2 : 4;
	const rate = sports ? 60 : 30;
	const gop = segmentLength * rate;
	const container = relay ? "CMAF" : "FMP4";
	const cmaf = (track: string) =>
		relay
			? {
					cmaf: { initSegmentNameTemplate: `${track}-init.mp4` },
					muxing: {
						path: "/",
						segmentLength,
						segmentNaming: `${track}-%number%.m4s`,
					},
				}
			: {};
	state.name = preset;
	state.encoderVersion = "STABLE";
	state.segmentLength = segmentLength;
	state.videos = ladder(preset).map(([height, kbps]) => ({
		codec: "H264",
		height,
		width: WIDTH[height],
		bitrate: kbps * 1000,
		container,
		presetConfiguration: sports
			? "LIVE_HIGH_QUALITY"
			: short
				? "LIVE_VERYLOW_LATENCY"
				: "LIVE_STANDARD",
		h264: {
			...(relay && { profile: "MAIN" as const }),
			rate,
			minGop: gop,
			maxGop: gop,
			openGop: false,
			sceneCutThreshold: 0,
		},
		...cmaf(`v${height}`),
	}));
	state.audios = [
		{
			codec: "AAC",
			bitrate: sports ? 192000 : 128000,
			rate: 48000,
			channelLayout: "CL_STEREO",
			container,
			...cmaf("audio"),
		},
	];
	state.start.autoShutdown = {
		waitingForFirstConnectTimeoutMinutes: 15,
		bytesReadTimeoutSeconds: backup ? 600 : 300,
		streamTimeoutMinutes: 30,
	};
	if (preset === "srt-redundant") {
		state.inputKind = "SRT";
		state.srt.latency = 200;
		state.srt.backups = [
			{
				mode: "LISTENER",
				port: 2089,
				latency: 200,
				host: "",
				path: "",
				keyLength: 256,
				credentialId: "",
			},
		];
	} else {
		state.inputKind = "REDUNDANT_RTMP";
		state.redundantRtmp.staticIngestPoints = fixedInput(backup);
	}
	if (relay) {
		state.output.kind = "LIVE_MEDIA_INGEST";
		state.output.scte35Passthrough = false;
		state.manifests.hls.enabled = false;
		return state;
	}
	// A new storage preset must request private writes explicitly on AWS.
	// Keep the choice separate from imported ACLs so switching provider is reversible.
	state.output.privateOnS3 = true;
	state.output.basePath = joinOutputName(parent, liveOutputName(state.name));
	for (const manifest of [state.manifests.hls, state.manifests.dash]) {
		manifest.enabled = true;
		manifest.timeshift = backup
			? 600
			: scte || archive
				? 300
				: short
					? 60
					: 120;
		manifest.liveEdgeOffset = short ? 4 : sports ? 6 : 12;
	}
	// The provider resolves LIVE_VERYLOW_LATENCY to SINGLE_PASS on each
	// H.264 configuration. Sending it again at start is rejected (2025).
	if (backup) state.start.autoRestart.restartOnEncoderError = true;
	if (backup || scte) state.manifests.hls.insertProgramDateTime = true;
	if (scte) {
		state.scte35AdMarkers = true;
		state.adMarkerOptions = { hlsMarkerTypes: ["EXT_X_DATERANGE"] };
	}
	if (archive) {
		state.archive = {
			pathMode: "auto",
			privateOnS3: true,
			muxing: {
				key: "archive-mp4",
				kind: "MP4",
				streamKey: "v1080",
				additionalStreamKeys: ["a128"],
				filename: "archive.mp4",
				destination: { outputKey: "origin", path: "archive" },
			},
		};
	}
	return syncArchivePath(state);
}
