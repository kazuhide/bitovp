import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isAisaAdCandidate } from "../../../packages/core/src/content-library/aisa-markers";
import {
	aisaBoxRect,
	aisaRectContains,
	aisaSceneShotWindow,
	aisaSubjectSampleTime,
	aisaSubjectSampleTimeUs,
} from "../../../packages/core/src/content-library/aisa-observation";

type Box = { top: number; left: number; bottom: number; right: number };
const box = ({ top, left, bottom, right }: Box) =>
	aisaBoxRect([top, left, bottom, right]);

test("Lean and production AISA metadata rules agree at timeline and box boundaries", () => {
	const base = {
		shot: { start: 250_000, end: 2_000_000 },
		scene: { start: 400_000, end: 2_500_000 },
		offset: 150_000,
		outer: { top: 0, left: 25, bottom: 1000, right: 800 },
		inner: { top: 10, left: 150, bottom: 1000, right: 800 },
		assetDuration: 2_500_000,
		scoreThousandths: 700,
	};
	const probes = [
		base,
		{ ...base, offset: -1 },
		{ ...base, shot: { start: 700_000, end: 800_000 }, offset: 100_000 },
		{ ...base, shot: { start: 300_000, end: 900_000 }, offset: 600_000 },
		{ ...base, shot: { start: 700_000, end: 800_000 }, offset: 99_999 },
		{ ...base, shot: { start: 200_000, end: 2_000_002 }, offset: 1_800_001 },
		{ ...base, offset: 0 },
		{ ...base, offset: 1_750_000 },
		{ ...base, offset: 1_749_999 },
		{ ...base, scene: { start: 300_000, end: 450_000 }, scoreThousandths: 500 },
		{ ...base, scene: { start: 300_000, end: 450_000 }, scoreThousandths: 501 },
		{ ...base, scene: { start: 300_000, end: 450_000 }, scoreThousandths: 1001 },
		{ ...base, scene: { start: 2_000_000, end: 2_500_000 } },
		{ ...base, outer: { ...base.outer, right: 799 } },
		{ ...base, outer: { ...base.outer, top: 11 } },
		{ ...base, outer: { ...base.outer, bottom: 999 } },
		{ ...base, outer: { ...base.outer, left: 151 } },
	];
	const checker = fileURLToPath(new URL(".lake/build/bin/bitovp-aisa-check", import.meta.url));
	const oracle = JSON.parse(execFileSync(checker, [], { input: JSON.stringify(probes), encoding: "utf8" }));
	const seconds = (ticks: number) => ticks / 1_000_000;
	const ticks = (time: number) => Math.round(time * 1_000_000);
	assert.deepStrictEqual(
		oracle.map((result: { sampleTime: number | null }) => result.sampleTime),
		probes.map(({ shot, offset }) => aisaSubjectSampleTimeUs(seconds(shot.start), seconds(shot.end), seconds(offset))),
	);
	assert.deepStrictEqual(oracle, probes.map(({ shot, scene, offset, outer, inner, assetDuration, scoreThousandths }) => {
		const sample = aisaSubjectSampleTime(seconds(shot.start), seconds(shot.end), seconds(offset));
		const range = aisaSceneShotWindow(seconds(scene.start), seconds(scene.end), seconds(shot.start), seconds(shot.end));
		return {
			sampleTime: sample === null ? null : ticks(sample),
			sharedRange: range && { start: ticks(range.start), end: ticks(range.end) },
			contains: aisaRectContains(box(outer), box(inner)),
			adCandidate: isAisaAdCandidate(seconds(scene.end), seconds(assetDuration), scoreThousandths / 1000),
		};
	}));
});
