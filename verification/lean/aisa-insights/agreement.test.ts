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
	assert.deepStrictEqual(oracle, probes.map(({ shot, scene, offset, outer, inner, assetDuration, scoreThousandths }) => ({
		sampleTime: aisaSubjectSampleTime(shot.start, shot.end, offset),
		sharedRange: aisaSceneShotWindow(scene.start, scene.end, shot.start, shot.end),
		contains: aisaRectContains(box(outer), box(inner)),
		adCandidate: isAisaAdCandidate(scene.end, assetDuration, scoreThousandths / 1000),
	})));
});
