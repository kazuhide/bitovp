import assert from "node:assert/strict";
import test from "node:test";
import {
	assertVodDraftSlots,
	assertVodPlanPreview,
} from "./vod-draft-browser-pbt.mjs";

const shared = {
	name: "Draft trial",
	accountId: "account",
	sourcePath: "bunny.mp4",
};
const streaming = { bitrate: 1_270_000, folder: "streaming-fixture" };
const file = {
	bitrate: 5_380_000,
	folder: "file-fixture",
	kind: "PROGRESSIVE_TS",
	filename: "trial.ts",
};

const draft = (config) => ({
	kind: "vod",
	value: {
		name: shared.name,
		accountId: shared.accountId,
		inputFiles: [{ path: shared.sourcePath }],
		videos: [
			{
				bitrate: config.bitrate,
				muxing: { kind: config.kind, filename: config.filename },
			},
		],
		output: { basePath: config.folder },
	},
});
const slots = { streaming: draft(streaming), file: draft(file) };

test("draft oracle accepts isolated saves and rejects swapped or overwritten siblings", () => {
	const expected = { streaming, file };
	assertVodDraftSlots(slots, expected, shared);
	assert.throws(
		() =>
			assertVodDraftSlots(
				{ streaming: slots.file, file: slots.streaming },
				expected,
				shared,
			),
		/streaming draft/,
	);
	const overwritten = structuredClone(slots);
	overwritten.file.value.output.basePath = streaming.folder;
	assert.throws(
		() => assertVodDraftSlots(overwritten, expected, shared),
		/file draft/,
	);
});

const plan = {
	name: shared.name,
	bitmovin: { accountId: shared.accountId },
	ingest: [{ key: "original-video", inputPath: shared.sourcePath }],
	renditions: [
		{
			key: "video-rendition",
			ingestKey: "original-video",
			codec: "H264",
			bitrate: file.bitrate,
		},
	],
	muxings: [
		{
			kind: file.kind,
			streamKey: "video-rendition",
			filename: file.filename,
			destination: { path: `${file.folder}/` },
		},
	],
	manifests: [],
};

test("plan oracle follows the video reference and rejects stale but parseable JSON", () => {
	assertVodPlanPreview(plan, "file", file, shared);
	const stale = structuredClone(plan);
	stale.renditions[0].bitrate = streaming.bitrate;
	assert.throws(
		() => assertVodPlanPreview(stale, "file", file, shared),
		/video bitrate/,
	);
	const wrongReference = structuredClone(plan);
	wrongReference.muxings[0].streamKey = "other-rendition";
	assert.throws(
		() => assertVodPlanPreview(wrongReference, "file", file, shared),
		/video muxings/,
	);
	const leakedManifest = { ...plan, manifests: [{ kind: "HLS" }] };
	assert.throws(
		() => assertVodPlanPreview(leakedManifest, "file", file, shared),
		/manifest kinds/,
	);
});
