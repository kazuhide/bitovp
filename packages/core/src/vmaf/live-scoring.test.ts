import { describe, expect, it } from "vitest";
import {
	liveFrameReason,
	liveScoringOf,
	scoreLiveFrames,
} from "./live-scoring";

const frames = [96, 0, 94].map((vmaf, frameNum) => ({ frameNum, vmaf }));
const base = {
	frames,
	stride: 1,
	masked: [false, false, false],
	aligned: [true, true, true],
	window: {
		comparable: true,
		disjoint: false,
		include: [true, true, true],
		commonSeconds: 0.1,
		reasons: [],
	},
};
const persisted = (scoring: unknown) => ({ live: { scoring } });
describe("Live VMAF scoring evidence", () => {
	it("distinguishes a measured zero from an excluded zero", () => {
		const a = scoreLiveFrames(base);
		expect(a.pooled?.min).toBe(0);
		expect(a.scoring.status).toBe("comparable");
		const b = scoreLiveFrames({ ...base, aligned: [true, false, true] });
		expect(b.pooled).toMatchObject({
			mean: 95,
			min: 94,
			worstFrame: frames[2],
		});
		expect(b.scoring).toMatchObject({
			status: "reference",
			total: 3,
			scored: 3,
			included: 2,
			counts: { unaligned: 1 },
		});
		const restored = liveScoringOf(persisted(b.scoring));
		expect(restored).toEqual(b.scoring);
		expect(frames.map((f) => liveFrameReason(restored, f.frameNum))).toEqual([
			"included",
			"unaligned",
			"included",
		]);
	});
	it("does not create pooled metrics on a best guess when alignment failed", () => {
		const r = scoreLiveFrames({ ...base, aligned: [false, false, false] });
		expect(r.pooled).toBeUndefined();
		expect(r.scoring).toMatchObject({
			included: 0,
			status: "unavailable",
			counts: { unaligned: 3 },
		});
		expect(liveScoringOf(persisted(r.scoring))).toEqual(r.scoring);
	});
	it("does not count overlaps twice and never includes a frame outside the common window", () => {
		const r = scoreLiveFrames({
			...base,
			masked: [true, true, false],
			aligned: [false, false, true],
			window: { ...base.window, include: [false, true, true] },
		});
		expect(r.scoring).toMatchObject({
			included: 1,
			counts: { "outside-window": 1, "reference-hole": 1, unaligned: 0 },
		});
		expect(r.pooled?.mean).toEqual(94);
	});
	it("uses actual frame numbers across stride, missing interior and missing tail", () => {
		const r = scoreLiveFrames({
			...base,
			stride: 2,
			frames: [
				{ frameNum: 0, vmaf: 88 },
				{ frameNum: 4, vmaf: 0 },
			],
			masked: Array(8).fill(false),
			aligned: Array(8).fill(true),
			window: { ...base.window, include: Array(8).fill(true) },
		});
		expect(r.scoring).toMatchObject({
			included: 2,
			status: "reference",
			sampledOut: 4,
			missing: 2,
			total: 8,
		});
		expect(r.scoring.runs).toHaveLength(2);
		expect(liveFrameReason(r.scoring, 2)).toBe("unknown");
		expect(liveScoringOf(persisted(r.scoring))).toEqual(r.scoring);
	});
	it("keeps full-window estimates diagnostic when the window is unverified and never pools disjoint captures", () => {
		const window = {
			...base.window,
			comparable: false,
			commonSeconds: null,
			include: [false, false, false],
			reasons: ["no-pts"],
		};
		const r = scoreLiveFrames({ ...base, window });
		expect(r.scoring.status).toBe("reference");
		expect(r.scoring.included).toBe(3);
		const d = scoreLiveFrames({
			...base,
			window: { ...window, disjoint: true },
		});
		expect(d.scoring.status).toBe("unavailable");
		expect(d.pooled).toBeUndefined();
	});
	it.each([
		{ inferredFrameNumbers: true },
		{ stride: 2 },
	])("withholds positions it cannot prove %o", (delta) => {
		const r = scoreLiveFrames({ ...base, ...delta });
		expect(r.scoring).toMatchObject({
			status: "unavailable",
			counts: { "unknown-position": 3 },
		});
		expect(liveScoringOf(persisted(r.scoring))).toEqual(r.scoring);
		expect(r.pooled).toBeUndefined();
	});
	it.each([
		[1, 1],
		[0, 3],
		[0, -1],
		[0, 0.1],
		[2, 0],
	])("rejects invalid sample positions %i, %i", (a, b) => {
		expect(() =>
			scoreLiveFrames({
				...base,
				frames: [a, b].map((frameNum) => ({ frameNum, vmaf: 90 })),
			}),
		).toThrow();
	});
	it("treats old or contradictory evidence as unknown", () => {
		const { scoring } = scoreLiveFrames(base);
		expect(liveScoringOf({ live: { includedFrames: 3 } })).toBeNull();
		expect(liveFrameReason(null, 0)).toBe("unknown");
		for (const delta of [
			{ missing: 1 },
			{ included: 2 },
			{ runs: [...scoring.runs, ...scoring.runs] },
			{ runs: [] },
			{ status: "unavailable" },
			{ commonSeconds: null },
			{ issues: ["no-clock"] },
			{ stride: 0 },
		]) {
			expect(liveScoringOf(persisted({ ...scoring, ...delta }))).toBeNull();
		}
	});
});
