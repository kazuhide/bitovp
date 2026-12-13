import { expect, it } from "vitest";
import type { FileQcAudioSeries } from "../file-qc-series";
import { compareMeasurements } from "./review-comparison";

function sample(...values: [number, number | null][]): FileQcAudioSeries {
	return {
		durationMs: 6000,
		track: 0,
		streamIndex: 1,
		partial: false,
		phase: [],
		loudness: values.map(([atMs, value]) => ({
			atMs,
			momentaryCentiLufs: value,
			shortTermCentiLufs: null,
			integratedCentiLufs: null,
		})),
	};
}
it("compares only simultaneous points, keeps gaps and clips the peak search to the visible interval", () => {
	const a = sample(
		[100, -8012],
		[1100, -900],
		[2100, null],
		[4100, -3000],
		[5100, -500],
	);
	const b = sample(
		[100, -400],
		[1150, -5900],
		[2100, -6000],
		[4100, -2500],
		[5100, -1000],
	);
	const view = compareMeasurements(a, b, "momentary", { from: 1000, to: 6000 });
	expect(view.peak).toEqual({ atMs: 4100, delta: 500 });
	expect(view.inputPath.match(/M/g)).toHaveLength(2);
	expect(view.low).toBe(-6000);
	const all = compareMeasurements(a, b, "momentary", { from: 0, to: 6000 });
	expect(all.low).toBe(-9000);
	expect(all.peak).toEqual({ atMs: 100, delta: 7612 });
	expect(
		compareMeasurements(a, b, "shortTerm", { from: 0, to: 6000 }).peak,
	).toBeUndefined();
});
it("keeps measured zero distinct from missing correlation and never stretches reference time", () => {
	const a = {
		...sample(),
		durationMs: 1000,
		phase: [{ atMs: 0, correlationMilli: 0 }],
	};
	const b = {
		...sample(),
		phase: [
			{ atMs: 0, correlationMilli: 0 },
			{ atMs: 1000, correlationMilli: 999 },
		],
	};
	const origin = compareMeasurements(a, b, "phase", { from: 0, to: 0 });
	expect(origin.peak).toEqual({ atMs: 0, delta: 0 });
	expect(origin.inputPath).toBe("");
	const later = compareMeasurements(a, b, "phase", { from: 1000, to: 6000 });
	expect(later.inputPath).toBe("");
	expect(later.peak).toBeUndefined();
	expect(later.outputPath).not.toBe("");
});
