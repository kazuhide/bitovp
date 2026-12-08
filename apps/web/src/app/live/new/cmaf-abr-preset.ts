import type { LiveVideoRendition, LiveWizardState } from "./build-live-plan";

export const CMAF_ABR_PRESET = "cmaf-abr";

export function cmafAbrWizardState(initial: LiveWizardState): LiveWizardState {
	// At 25 fps, 48 frames occupy the same 1.92 s as 90 AAC frames at 48 kHz.
	const segmentLength = 1.92;
	const video = (
		width: number,
		height: number,
		bitrate: number,
	): LiveVideoRendition => ({
		codec: "H264",
		container: "CMAF",
		width,
		height,
		bitrate,
		presetConfiguration: "LIVE_STANDARD",
		h264: {
			profile: "MAIN",
			rate: 25,
			minGop: 48,
			maxGop: 48,
			openGop: false,
			sceneCutThreshold: 0,
		},
		cmaf: { initSegmentNameTemplate: `v${height}-init.mp4` },
		muxing: {
			path: "/",
			segmentLength,
			segmentNaming: `v${height}-%number%.m4s`,
		},
	});
	return {
		...initial,
		name: "CMAF ABR",
		inputKind: "RTMP",
		output: {
			...initial.output,
			kind: "LIVE_MEDIA_INGEST",
			scte35Passthrough: false,
		},
		videos: [video(1280, 720, 2_500_000), video(640, 360, 750_000)],
		audios: [
			{
				codec: "AAC",
				bitrate: 96_000,
				rate: 48_000,
				channelLayout: "CL_STEREO",
				container: "CMAF",
				cmaf: { initSegmentNameTemplate: "audio-init.mp4" },
				muxing: {
					path: "/",
					segmentLength,
					segmentNaming: "audio-%number%.m4s",
				},
			},
		],
		segmentLength,
		manifests: {
			...initial.manifests,
			hls: { ...initial.manifests.hls, enabled: false },
			dash: { ...initial.manifests.dash, enabled: false },
		},
	};
}
