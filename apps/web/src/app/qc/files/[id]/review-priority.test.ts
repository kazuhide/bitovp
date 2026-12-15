import fc from "fast-check";
import { expect, it } from "vitest";
import type { FileQcFindingItem } from "../file-qc-shared";
import {
	deviation,
	pending,
	priorityGroups,
	reviewQueue,
} from "./review-priority";

function item(
	id: number,
	start: number,
	length: number,
	kind = "VIDEO_BLACK",
): FileQcFindingItem {
	return {
		id: String(id),
		category: kind === "AUDIO_SILENCE" ? "AUDIO_DEFECT" : "VIDEO_DEFECT",
		ruleId: kind,
		severity: "ERROR",
		ignoredByRegion: false,
		streamIndex: 0,
		startSec: start / 1000,
		endSec: (start + length) / 1000,
		durationSec: length / 1000,
		startFrame: null,
		endFrame: null,
		timecodeStart: null,
		timecodeEnd: null,
		message: "",
		measured: null,
		expected: null,
		reviewStatus: "OPEN",
		reviewNote: null,
		hasEvidenceThumbnail: false,
		reviewedAt: null,
	};
}
const profile = {
	rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
};
it("queues overlapping silence and picture first while preserving the individual reviews", () => {
	const a = item(1, 0, 542),
		b = item(2, 458102, 3942, "AUDIO_SILENCE"),
		c = item(3, 460833, 1167);
	const info = { ...item(4, 500000, 751), severity: "INFO" as const };
	const fatal = { ...item(5, 550000, 200), severity: "FATAL" as const };
	expect(reviewQueue([info, a, b, c, fatal])).toEqual([fatal, c, b, a, info]);
	expect(pending(info)).toBe(false);
	const natural = { ...c, severity: "INFO" as const };
	const peak = {
		...a,
		id: "peak",
		category: "AUDIO_LOUDNESS" as const,
		ruleId: "AUDIO_TRUE_PEAK",
	};
	expect(reviewQueue([peak, natural, b])).toEqual([b, natural, peak]);
	expect(priorityGroups([a, b, c]).groups.get(b)).toEqual({
		from: 458102,
		to: 462044,
		rows: [b, c],
	});
	expect(deviation(c, profile)).toMatchObject({
		actual: 1.167,
		delta: 0.667,
		bound: "≥ 0.5",
	});
	expect(deviation(c, null)).toBeNull();
});
it("reports units and exact configured limits", () => {
	const peak = {
		...item(1, 0, 100, "AUDIO_TRUE_PEAK"),
		category: "AUDIO_LOUDNESS" as const,
		measured: { truePeakCentiDbTp: 60 },
	};
	expect(deviation(peak, profile)).toMatchObject({
		actual: 0.6,
		unit: "dBTP",
		delta: 2.6,
		deltaUnit: "dB",
	});
	expect(
		deviation(
			{
				...peak,
				ruleId: "AUDIO_LOUDNESS_TARGET",
				measured: { integratedCentiLufs: -1850 },
			},
			profile,
		),
	).toMatchObject({ delta: 5.5, deltaUnit: "LU" });
	expect(
		deviation(peak, {
			rules: {
				...profile.rules,
				rules: [
					{ id: "AUDIO_TRUE_PEAK", thresholds: { maximumCentiDbTp: -100 } },
				],
			},
		}),
	).toMatchObject({ delta: 1.6 });
});
it("never loses or combines decisions and never merges touching intervals", () => {
	fc.assert(
		fc.property(
			fc.array(
				fc.tuple(
					fc.integer({ min: 0, max: 60000 }),
					fc.integer({ min: 1, max: 1500 }),
				),
				{ maxLength: 70 },
			),
			(pairs) => {
				const rows = pairs.map(([start, length], i) =>
					item(i, start, length, i % 2 ? "VIDEO_BLACK" : "AUDIO_SILENCE"),
				);
				const { spans } = priorityGroups(rows);
				expect(new Set(reviewQueue(rows))).toEqual(new Set(rows));
				expect(spans.flatMap((s) => s.rows)).toHaveLength(rows.length);
				for (const [index, span] of spans.entries()) {
					if (index)
						expect(spans[index - 1]?.to).toBeLessThanOrEqual(span.from);
					let right = span.from;
					for (const [i, row] of span.rows.entries()) {
						if (i)
							expect(Math.round(Number(row.startSec) * 1000)).toBeLessThan(
								right,
							);
						right = Math.max(right, Math.round(Number(row.endSec) * 1000));
					}
					expect(span.to).toBe(right);
				}
			},
		),
	);
	expect(
		priorityGroups([item(1, 0, 1000), item(2, 1000, 1000)]).spans,
	).toHaveLength(2);
});
