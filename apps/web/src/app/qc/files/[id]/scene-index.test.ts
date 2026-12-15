import fc from "fast-check";
import { expect, it } from "vitest";
import type { FileQcFindingItem } from "../file-qc-shared";
import { differentRanges, reviewScenes } from "./scene-index";

it("partitions duplicated, touching and nested ranges by the exact set of covered timestamps", () => {
	const ranges = fc.array(
		fc
			.tuple(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 1, max: 15 }))
			.map(([startMs, length]) => ({ startMs, endMs: startMs + length })),
		{ maxLength: 40 },
	);
	fc.assert(
		fc.property(ranges, ranges, (a, b) => {
			const out = differentRanges(a, b);
			const covering = (arr: typeof a, t: number) =>
				arr.some((r) => r.startMs <= t && r.endMs > t);
			for (let t = 0; t < 66; t++) {
				const x = covering(a, t),
					y = covering(b, t);
				const actual = out.filter((r) => r.startMs <= t && r.endMs > t);
				if (
					actual.length !== (x === y ? 0 : 1) ||
					(actual.length && actual[0]?.side !== (x ? "A" : "B"))
				)
					return false;
			}
			return true;
		}),
		{ numRuns: 1000, seed: 412 },
	);
});
function issue(
	id: string,
	ruleId: string,
	startSec: number,
	endSec: number,
	streamIndex = 0,
) {
	return {
		id,
		ruleId,
		category: ruleId === "AUDIO_SILENCE" ? "AUDIO_DEFECT" : "VIDEO_DEFECT",
		startSec,
		endSec,
		streamIndex,
		ignoredByRegion: false,
	} as FileQcFindingItem;
}
it("retains protruding, ambiguous and different-track freezes; never groups an ignored detection", () => {
	const rows = [
		issue("a", "VIDEO_BLACK", 1, 4),
		issue("b", "VIDEO_FREEZE", 1, 4),
		issue("c", "VIDEO_FREEZE", 1, 4.001),
		issue("d", "VIDEO_FREEZE", 1, 4, 3),
		issue("e", "AUDIO_SILENCE", 4, 8, 1),
		issue("f", "VIDEO_BLACK", 7, 8),
		issue("g", "VIDEO_BLACK", 7, 9),
		issue("h", "VIDEO_FREEZE", 7, 8),
		{ ...issue("i", "VIDEO_FREEZE", 2, 3), ignoredByRegion: true },
	];
	const result = reviewScenes(rows);
	expect(result[0]?.silent).toBe(true);
	const black = result.find((r) => r.item.id === "a");
	expect(black?.related.map((f) => f.item.id)).toEqual(["b"]);
	expect(black?.silent).toBe(false);
	expect(result.map((r) => r.item.id).sort()).toEqual([
		"a",
		"c",
		"d",
		"f",
		"g",
		"h",
	]);
});
it("every eligible detection appears exactly once after grouping in any order", () => {
	fc.assert(
		fc.property(
			fc.array(
				fc.record({
					black: fc.boolean(),
					start: fc.nat(10),
					duration: fc.integer({ min: 1, max: 7 }),
					track: fc.nat(3),
				}),
			),
			(data) => {
				const items = data.map((item, i) =>
					issue(
						String(i),
						item.black ? "VIDEO_BLACK" : "VIDEO_FREEZE",
						item.start,
						item.start + item.duration,
						item.track,
					),
				);
				const out = reviewScenes(items).flatMap((row) => [
					row.item,
					...row.related.map((x) => x.item),
				]);
				expect(out.map((i) => i.id).sort()).toEqual(
					items.map((i) => i.id).sort(),
				);
			},
		),
	);
});
