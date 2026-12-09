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
import { evaluateLiveWizardState } from "./live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";

function bindDestination(state: ReturnType<typeof cmafAbrWizardState>) {
	state.accountId = "00000000-0000-4000-8000-000000000002";
	state.output.credentialId = "00000000-0000-4000-8000-000000000001";
	state.start.streamKey = "demo";
	return state;
}

it("binds the operator's destination and compiles aligned AVC/AVC/AAC tracks", () => {
	const state = cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE));
	expect(state.accountId).toBe("");
	expect(state.output.credentialId).toBe("");
	expect(state.start.streamKey).toBe("");
	bindDestination(state);
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(validateLiveChannel(plan)).toEqual([]);
	const imported = tryImportLiveChannelIntoWizard(plan);
	if (!imported.ok) throw new Error(imported.detailKey ?? imported.reasonKey);
	expect(plan.liveManifests).toEqual([]);
	const ops = compileLiveChannel(plan);
	for (const wizard of [state, imported.state]) {
		const preview = evaluateLiveWizardState(wizard);
		if (!preview.ok) throw new Error(preview.zodMessage);
		expect(preview.issues).toEqual([]);
		expect(preview.plan).toEqual(plan);
		expect(preview.ops).toEqual(ops);
	}
	const editedVideo = imported.state.videos[0];
	if (!editedVideo) throw new Error("Missing preset video");
	editedVideo.bitrate = 2_250_000;
	const edited = evaluateLiveWizardState(imported.state);
	if (!edited.ok) throw new Error(edited.zodMessage);
	expect(edited.issues).toEqual([]);
	expect(edited.plan.muxings).toEqual(plan.muxings);
	expect(
		edited.ops.find((op) => op.kind === "CREATE_CODEC_H264")?.payload,
	).toMatchObject({ bitrate: 2_250_000 });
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

it.each([
	"segment",
	"init",
] as const)("blocks overlapping %s filenames at a shared CMAF ingest root", (kind) => {
	const state = bindDestination(
		cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE)),
	);
	const video = state.videos[0];
	if (!video?.muxing || !video.cmaf) throw new Error("Missing preset video");
	if (kind === "segment") video.muxing.segmentNaming = "audio-%number%.m4s";
	else video.cmaf.initSegmentNameTemplate = "audio-init.mp4";
	const result = evaluateLiveWizardState(state);
	if (!result.ok) throw new Error(result.zodMessage);
	expect(result.issues).toContainEqual(
		expect.objectContaining({
			level: "error",
			code: "LIVE_DRM_OUTPUT_COLLISION",
		}),
	);
	expect(result.ops).toEqual([]);
});

it("continues to reject unsafe init filenames on CMAF ingest", () => {
	const state = bindDestination(
		cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE)),
	);
	const audio = state.audios[0];
	if (!audio?.cmaf) throw new Error("Missing preset audio");
	audio.cmaf.initSegmentNameTemplate = "../audio-init.mp4";
	expect(evaluateLiveWizardState(state)).toMatchObject({
		ok: false,
		zodMessage: expect.stringMatching(/flat init filename/i),
	});
});

it.each([
	["v720-%number%.m4s", "v720-1.m4s", true],
	["v720-%number%.m4s", "v720-{rand_chars:1}.m4s", true],
	["v720-%number%.m4s", "v720-x{rand_chars:1}.m4s", false],
	["v720-%number%-%number%.m4s", "v720-1-2.m4s", false],
] as const)("checks the first CMAF track's %s against its own %s", (segment, init, overlaps) => {
	const state = bindDestination(
		cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE)),
	);
	const video = state.videos[0];
	if (!video?.muxing || !video.cmaf) throw new Error("Missing preset video");
	video.muxing.segmentNaming = segment;
	video.cmaf.initSegmentNameTemplate = init;
	const preview = evaluateLiveWizardState(state);
	if (!preview.ok) throw new Error(preview.zodMessage);
	if (overlaps) {
		expect(preview.issues).toContainEqual(
			expect.objectContaining({
				code: "LIVE_OUTPUT_NAMESPACE_COLLISION",
				path: "muxings[0].initSegmentNameTemplate",
				level: "error",
			}),
		);
		expect(preview.ops).toEqual([]);
	} else {
		expect(preview.issues).toEqual([]);
		expect(preview.ops.length).toBeGreaterThan(0);
	}
});

it("keeps custom subdirectories restricted to storage outputs", () => {
	const state = bindDestination(
		cmafAbrWizardState(structuredClone(DEFAULT_LIVE_WIZARD_STATE)),
	);
	const audio = state.audios[0];
	if (!audio?.muxing) throw new Error("Missing preset audio container");
	audio.muxing.path = "subfolder";
	expect(evaluateLiveWizardState(state)).toMatchObject({
		ok: false,
		zodMessage: expect.stringMatching(/require storage outputs/i),
	});
});
