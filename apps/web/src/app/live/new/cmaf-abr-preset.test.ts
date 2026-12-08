import {
	compileLiveChannel,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import { expect, it } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./build-live-plan";
import { cmafAbrWizardState } from "./cmaf-abr-preset";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";

it("binds the operator's destination and compiles aligned AVC/AVC/AAC tracks", () => {
	const state = cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE));
	expect(state.accountId).toBe("");
	expect(state.output.credentialId).toBe("");
	expect(state.start.streamKey).toBe("");
	state.accountId = "00000000-0000-4000-8000-000000000002";
	state.output.credentialId = "00000000-0000-4000-8000-000000000001";
	state.start.streamKey = "demo";
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(validateLiveChannel(plan)).toEqual([]);
	expect(tryImportLiveChannelIntoWizard(plan).ok).toBe(true);
	expect(plan.liveManifests).toEqual([]);
	const ops = compileLiveChannel(plan);
	expect(
		ops
			.filter((op) => op.kind === "CREATE_OUTPUT_LIVE_MEDIA_INGEST")
			.map((op) => op.payload.credentialId),
	).toEqual([state.output.credentialId]);
	const videos = ops.filter((op) => op.kind === "CREATE_CODEC_H264");
	expect(
		videos.map((op) => [
			op.payload.width,
			op.payload.height,
			op.payload.bitrate,
		]),
	).toEqual([
		[1280, 720, 2_500_000],
		[640, 360, 750_000],
	]);
	for (const { payload } of videos) {
		expect(payload).toMatchObject({
			profile: "MAIN",
			rate: 25,
			minGop: 48,
			maxGop: 48,
			openGop: false,
			sceneCutThreshold: 0,
		});
	}
	expect(
		ops.filter((op) => op.kind === "CREATE_CODEC_AAC").map((op) => op.payload),
	).toEqual([{ rate: 48_000, bitrate: 96_000, channelLayout: "CL_STEREO" }]);
	const muxings = ops.filter((op) => op.kind === "CREATE_MUXING_CMAF");
	expect(
		muxings.map((op) => [
			op.refs.streamId,
			op.payload.initSegmentNameTemplate,
			op.payload.segmentNaming,
		]),
	).toEqual([
		["stream:v720", "v720-init.mp4", "v720-%number%.m4s"],
		["stream:v360", "v360-init.mp4", "v360-%number%.m4s"],
		["stream:a96", "audio-init.mp4", "audio-%number%.m4s"],
	]);
	for (const { payload, refs } of muxings) {
		expect(payload).toMatchObject({ segmentLength: 1.92, outputPath: "/" });
		expect(refs.outputId).toBe("output:origin");
	}
});
