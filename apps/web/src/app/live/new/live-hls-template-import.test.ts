import { liveChannelPlanSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import { buildLiveChannelPlan } from "./build-live-plan";
import {
	planToLiveWizardState,
	tryImportLiveChannelIntoWizard,
} from "./live-plan-to-wizard";

it("edits a stored three-video, two-audio HLS template without altering its other settings", () => {
	const videos = [
		[1080, 4_500_000],
		[720, 3_000_000],
		[360, 800_000],
	].map(([height, bitrate]) => ({
		key: `v${height}`,
		codec: "H264",
		height,
		bitrate,
		name: `H.264 ${height}p`,
		ingestKey: "video",
		level: null,
		mode: "STANDARD",
		presetConfiguration: "LIVE_STANDARD",
	}));
	const audios = [128_000, 64_000].map((bitrate) => ({
		key: `a${bitrate / 1000}`,
		codec: "AAC",
		bitrate,
		rate: 48_000,
		channelLayout: "CL_STEREO",
		name: `AAC ${bitrate / 1000}k`,
		ingestKey: "audio",
	}));
	const base = "test/live/abr";
	const plan = liveChannelPlanSchema.parse({
		planVersion: 1,
		name: "Live HLS template",
		bitmovin: {
			accountId: "00000000-0000-4000-8000-000000000001",
			cloudRegion: "AWS_AP_NORTHEAST_1",
			encoderVersion: "STABLE",
		},
		liveInput: { key: "main", kind: "RTMP" },
		ingest: ["video", "audio"].map((key, position) => ({
			key,
			position,
			inputPath: "live",
		})),
		outputs: [
			{
				key: "origin",
				name: "HLS output",
				kind: "S3",
				bucket: "test-output",
				credentialId: "00000000-0000-4000-8000-000000000002",
			},
		],
		renditions: [...videos, ...audios],
		muxings: [
			...videos.map(({ key, height }) => ({
				key,
				path: `${base}/video/${height}p`,
			})),
			...audios.map(({ key, bitrate }) => ({
				key,
				path: `${base}/audio/${bitrate}`,
			})),
		].map(({ key, path }) => ({
			key,
			kind: "FMP4",
			streamKey: key,
			segmentLength: 6,
			segmentNaming: "segment_%number%.m4s",
			initSegmentName: "init.mp4",
			destination: { outputKey: "origin", path },
		})),
		liveManifests: [
			{
				key: "hls",
				name: "Live HLS Manifest",
				kind: "HLS",
				manifestName: "stream.m3u8",
				audioGroupId: "audio",
				audioLanguage: "und",
				closedCaptions: "NONE",
				timeshift: 300,
				liveEdgeOffset: 18,
				insertProgramDateTime: true,
				destination: { outputKey: "origin", path: base },
			},
		],
		start: {
			streamKey: "fixtureStream",
			autoShutdown: {
				streamTimeoutMinutes: 30,
				waitingForFirstConnectTimeoutMinutes: 30,
			},
		},
	});
	const rebuild = (state: ReturnType<typeof planToLiveWizardState>) =>
		liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(rebuild(planToLiveWizardState(plan))).toEqual(plan);
	const imported = tryImportLiveChannelIntoWizard(plan);
	if (!imported.ok) throw new Error(imported.reasonKey);
	const state = imported.state;
	state.start.encodingOption = "HD";
	for (const video of state.videos) video.h264 = { ...video.h264, rate: 30 };
	const expected = structuredClone(plan);
	expected.start.encodingOption = "HD";
	for (const rendition of expected.renditions)
		if (rendition.codec === "H264") rendition.rate = 30;
	expect(rebuild(state)).toEqual(expected);
});
