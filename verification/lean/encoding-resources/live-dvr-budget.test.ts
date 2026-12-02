import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { manifestElementEstimate } from "../../../packages/core/src/live/dvr.ts";
import { liveManifestElementEstimate } from "../../../packages/core/src/live/manifest-segment-lists.ts";
import { liveChannelPlanSchema } from "../../../packages/core/src/live/schema.ts";
import { validateLiveChannel } from "../../../packages/core/src/live/validate.ts";

type Case = {
	timeshiftMs: number;
	segmentLengthsMs: number[];
	perList: number[];
	longestList: number;
	total: number;
	level: "ok" | "warning" | "over";
};

const basePlan = liveChannelPlanSchema.parse(
	JSON.parse(
		readFileSync(
			new URL(
				"../../../packages/core/src/live/__fixtures__/live-srt-caller.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);
const baseManifest = basePlan.liveManifests[0];
assert.equal(baseManifest?.kind, "HLS");
assert.equal(basePlan.muxings.length, 2);

/** The first two lengths select real media muxings. An optional third is DVB. */
function planForCase(fixture: Case) {
	const [video, audio, subtitle] = fixture.segmentLengthsMs;
	assert.ok(video);
	const mediaLengths = audio === undefined ? [video] : [video, audio];
	const muxings = mediaLengths.map((length, index) => {
		const muxing = basePlan.muxings[index];
		assert.ok(muxing);
		return { ...muxing, segmentLength: length / 1000 };
	});
	const manifest = {
		...baseManifest,
		timeshift: fixture.timeshiftMs / 1000,
	};
	return liveChannelPlanSchema.parse({
		...basePlan,
		muxings,
		renditions: basePlan.renditions.filter((row) =>
			muxings.some((muxing) => muxing.streamKey === row.key),
		),
		liveManifests: [manifest],
		dvbSubtitles:
			subtitle === undefined
				? []
				: [
						{
							key: "ja",
							position: 2,
							inputPath: "/",
							language: "ja",
							label: "Japanese",
							packaging: "CHUNKED_TEXT",
							segmentLength: subtitle / 1000,
							destination: {
								outputKey: "origin",
								path: "output/live-srt-caller/text/ja",
							},
						},
					],
	});
}

test("DVR estimates and blocking decisions agree with the checked Lean model", (t) => {
	const cases: Case[] = JSON.parse(
		execFileSync("lean", ["-DwarningAsError=true", "--run", "LiveDvrBudget.lean"], {
			cwd: new URL(".", import.meta.url),
			encoding: "utf8",
			timeout: 30_000,
		}),
	);
	assert.ok(cases.length > 0, "Lean must emit conformance cases");

	let manifestCases = 0;
	for (const fixture of cases) {
		const timeshiftSec = fixture.timeshiftMs / 1000;
		const description = `${fixture.timeshiftMs}ms / [${fixture.segmentLengthsMs}]`;
		assert.deepEqual(
			fixture.segmentLengthsMs.map(
				(length) =>
					manifestElementEstimate({
						timeshiftSec,
						segmentLengthSec: length / 1000,
						renditionCount: 1,
					}).segmentsPerRendition,
			),
			fixture.perList,
			description,
		);
		// A configured manifest window is positive in the API schema.
		if (timeshiftSec === 0) continue;
		const plan = planForCase(fixture);
		const manifest = plan.liveManifests[0];
		assert.ok(manifest);
		const result = liveManifestElementEstimate(plan, manifest);
		assert.ok(result, description);
		assert.equal(result.segmentsPerRendition, fixture.longestList, description);
		assert.equal(result.totalElements, fixture.total, description);
		assert.equal(result.level, fixture.level, description);
		assert.deepEqual(
			validateLiveChannel(plan)
				.filter((issue) => issue.code === "C8")
				.map((issue) => issue.level),
			fixture.level === "ok" ? [] : [fixture.level === "over" ? "error" : "warning"],
			description,
		);
		manifestCases++;
	}
	t.diagnostic(
		`${cases.length} Lean-generated cases, ${manifestCases} parsed manifest and validator checks`,
	);
});
