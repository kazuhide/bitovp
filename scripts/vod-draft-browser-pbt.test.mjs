import assert from "node:assert/strict";
import test from "node:test";
import {
	assertVodDraftSlots,
	assertVodPlanPreview,
	checkVodDraftScenarios,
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

test("file output must write directly in the authored folder", () => {
	const inFolder = structuredClone(plan);
	inFolder.muxings[0].destination.path = file.folder;
	assertVodPlanPreview(inFolder, "file", file, shared);
	for (const suffix of ["/unexpected/", "//"]) {
		const invalid = structuredClone(plan);
		invalid.muxings[0].destination.path = file.folder + suffix;
		assert.throws(
			() => assertVodPlanPreview(invalid, "file", file, shared),
			/output folder/,
		);
	}
});

test("replays exactly the minimized scenario from a nonzero case and shrink path", async () => {
	const seed = 749041;
	let attempts = 0;
	const original = await checkVodDraftScenarios(async () => ++attempts === 1, {
		seed,
	});
	assert(original.failed);
	assert.match(original.counterexamplePath, /^1:/);
	assert(original.numShrinks > 0);

	const replayed = [];
	const result = await checkVodDraftScenarios(
		async (spec) => {
			replayed.push(spec);
		},
		{ seed, path: original.counterexamplePath },
	);
	assert.equal(result.failed, false);
	assert.equal(result.numRuns, 1);
	assert.deepEqual(replayed, original.counterexample);
});

test("rejects malformed or excessive replay paths before executing a scenario", async () => {
	for (const path of [
		"",
		"Infinity",
		"0:Infinity",
		"0::1",
		"0:1e6",
		"10000",
		"0".repeat(513),
	]) {
		await assert.rejects(
			() =>
				checkVodDraftScenarios(() => assert.fail("Unexpected scenario"), {
					seed: 749041,
					path,
				}),
			/Invalid VOD draft replay path/,
		);
	}
	await assert.rejects(
		() =>
			checkVodDraftScenarios(() => assert.fail("Unexpected scenario"), {
				seed: 749041,
				path: "0:9999",
			}),
		/replay path did not select a scenario/,
	);
});
