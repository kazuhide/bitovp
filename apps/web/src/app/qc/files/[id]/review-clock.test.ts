import { expect, it } from "vitest";
import {
	clock,
	intervalOf,
	observedAt,
	playbackCursor,
	plot,
	reviewMetadata,
	timeWindow,
} from "./review-clock";

it("preserves each gap and both pixel extrema on a four-hour timeline", () => {
	const samples = Array.from({ length: 14400 }, (_, i) => ({
		atMs: i * 1000 + 900,
		value: i === 4 ? 10 : i === 9 ? -10 : 0,
	}));
	const d = { from: 0, to: 14400000 };
	const line = plot(samples, d, -10, 10);
	expect(line.match(/M/g)).toHaveLength(1);
	expect(line).toMatch(/0\.34 0\.00.*0\.69 100\.00/);
	const gaps = samples
		.filter((_, i) => i !== 6000)
		.map((row, i) => (i === 2 ? { ...row, value: null } : row));
	expect(plot(gaps, d, -10, 10).match(/M/g)).toHaveLength(3);
	expect(observedAt(gaps, 6000100)).toBeUndefined();
	expect(observedAt(gaps, 0)).toEqual(samples[0]);
	expect(observedAt(gaps, d.to)).toBeUndefined();
	expect(plot(gaps, { from: 1, to: 200 }, -10, 10)).toBe("");
});

it("uses measured millisecond intervals and clamps zoom to the file", () => {
	expect(clock(3599999.9)).toBe("01:00:00.000");
	expect(clock(360000000)).toBe("100:00:00.000");
	expect(intervalOf({ startSec: 1.001, endSec: 2.002 }, 3000)).toEqual({
		from: 1001,
		to: 2002,
	});
	expect(intervalOf({ startSec: 1.001, endSec: 1.00101 }, 3000)).toBeNull();
	expect(intervalOf({ startSec: 1, endSec: 3.01 }, 3000)).toBeNull();
	expect(timeWindow({ from: 1001, to: 2002 }, 9000, true)).toEqual({
		from: 0,
		to: 4002,
	});
	expect(timeWindow({ from: 10000, to: 11000 }, 20000, true, true)).toEqual({
		from: 5000,
		to: 16000,
	});
	expect(timeWindow({ from: 1001, to: 2002 }, 9000, false)).toEqual({
		from: 0,
		to: 9000,
	});
});

it("keeps audio ordinals across excluded tracks and only steps known CFR", () => {
	const signalSummary = {
		durationMs: 10000,
		audio: [
			{
				track: { stream: 1, isDolbyE: true },
				loudnessSampleCount: 7,
				phaseSampleCount: 9,
			},
			{
				track: { stream: 4, isDolbyE: false },
				loudnessSampleCount: 0,
				phaseSampleCount: 9,
			},
		],
	};
	const metadata = (frameRateMode: string) =>
		reviewMetadata({
			signalSummary,
			structuralProbe: {
				container: { durationMs: 10200 },
				video: [
					{
						attachedPicture: false,
						frameRateMode,
						frameRate: { num: 30000, den: 1001 },
					},
				],
			},
		});
	expect(metadata("CFR").interval).toBeCloseTo(1001 / 30000, 9);
	expect(metadata("VFR").interval).toBeUndefined();
	expect(metadata("CFR").tracks).toEqual([{ ordinal: 1, stream: 4 }]);
	expect(metadata("CFR").durationMs).toBe(10000);
});

it("keeps phase evidence when the duration is zero or unavailable", () => {
	const audio = [
		{
			track: { stream: 3, isDolbyE: false },
			loudnessSampleCount: 0,
			phaseSampleCount: 3,
		},
	];
	for (const durationMs of [0, null, -1, "unknown"]) {
		const report = reviewMetadata({
			signalSummary: { durationMs, audio },
			structuralProbe: { container: { durationMs: 0 } },
		});
		expect(report.tracks).toEqual([{ ordinal: 0, stream: 3 }]);
		expect(report.durationMs).toBeNull();
	}
	expect(
		reviewMetadata({
			signalSummary: { durationMs: 0, audio },
			structuralProbe: { container: { durationMs: 2400 } },
		}).durationMs,
	).toBe(2400);
});

it("keeps the stopped frame in the last eligible bucket", () => {
	expect(playbackCursor(2, 2)).toBe(1999);
	expect(playbackCursor(1.999999, 2)).toBe(1999);
	expect(playbackCursor(1.001, 2)).toBe(1001);
	expect(playbackCursor(2.003, 2.003)).toBe(2002);
	expect(playbackCursor(2.0045, 2.0045)).toBe(2004);
});
