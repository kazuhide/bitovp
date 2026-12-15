import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	compileLiveChannel,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import { buildLiveChannelPlan } from "../src/app/live/new/build-live-plan";
import { LIVE_PRESETS, newLiveState } from "../src/app/live/new/live-presets";

const model = fileURLToPath(
	new URL("../../../verification/lean/LivePreset.lean", import.meta.url),
);
const expected = JSON.parse(
	execFileSync("lean", ["--run", model], { encoding: "utf8" }),
);
const actual = [undefined, ...LIVE_PRESETS].map((preset) => {
	const state = newLiveState(preset, "live/sample");
	if (!preset) state.name = "standard";
	state.accountId = "00000000-0000-4000-8000-000000000001";
	state.output.credentialId = "00000000-0000-4000-8000-000000000002";
	state.output.bucket = "test-bucket";
	if (state.inputKind === "RTMP") state.start.streamKey = "demo";
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	assert.deepEqual(
		validateLiveChannel(plan).filter((issue) => issue.level === "error"),
		[],
	);
	const ops = compileLiveChannel(plan);
	const outputs = ops.filter((op) => op.kind.startsWith("CREATE_OUTPUT_"));
	assert.equal(outputs.length, 1);
	const videos = ops.filter((op) => op.kind === "CREATE_CODEC_H264");
	const audio = ops.filter((op) => op.kind === "CREATE_CODEC_AAC");
	assert.equal(audio.length, 1);
	const muxings = ops.filter((op) => op.kind.startsWith("CREATE_MUXING_"));
	const manifests = ops.filter((op) => op.kind.startsWith("CREATE_MANIFEST_"));
	const segmentMs = Number(muxings[0]?.payload.segmentLength) * 1000;
	const window = plan.liveManifests.find(
		(manifest) => manifest.kind === "HLS",
	)?.timeshift;
	const frameRate = videos[0]?.payload.rate;
	const fixedGop = videos[0]?.payload.minGop ?? 0;
	for (const { payload } of videos) {
		assert.equal(payload.rate, frameRate);
		assert.equal(payload.minGop ?? 0, fixedGop);
		assert.equal(payload.maxGop ?? 0, fixedGop);
	}
	for (const { payload, refs } of muxings) {
		assert.equal(Number(payload.segmentLength) * 1000, segmentMs);
		assert.equal(refs.outputId, outputs[0]?.step);
	}
	if (preset === "cmaf-abr") {
		assert.equal(audio[0]?.payload.rate, 48000);
		assert.ok(muxings.every((mux) => mux.payload.outputPath === "/"));
	}
	if (preset === "msl5") assert.equal(outputs[0]?.payload.mslVersion, "MSL5");
	if (preset === "moq")
		assert.equal(outputs[0]?.payload.draftVersion, "DRAFT_16");
	if (preset === "mediapackage-v1") {
		assert.equal(manifests[0]?.payload.manifestName, "channel.m3u8");
		assert.equal(manifests[0]?.payload.outputPath, "live/sample");
		assert.equal(muxings[0]?.payload.outputPath, "live/sample/");
		assert.deepEqual(muxings[0]?.refs.additionalStreamIds, ["stream:a128"]);
		assert.equal(
			ops.find((op) => op.kind === "CREATE_HLS_STREAM_INFO")?.payload
				.segmentPath,
			"",
		);
	}
	return {
		id: preset ?? "standard",
		output: outputs[0]?.kind.slice("CREATE_OUTPUT_".length),
		containers: muxings.map((op) => op.kind.slice("CREATE_MUXING_".length)),
		manifests: manifests.map((op) => op.kind.slice("CREATE_MANIFEST_".length)),
		videoCount: videos.length,
		muxedAudio: muxings.some(
			(op) =>
				Array.isArray(op.refs.additionalStreamIds) &&
				op.refs.additionalStreamIds.length > 0,
		),
		segmentMs,
		frameRate,
		fixedGop,
		hlsWindowMs: window === undefined ? null : window * 1000,
	};
});
assert.deepStrictEqual(actual, expected);
console.log(
	`Live presets: ${actual.length} compiled delivery profiles match Lean`,
);
