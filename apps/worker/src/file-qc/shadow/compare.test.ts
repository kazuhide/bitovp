import fc from "fast-check";
import { expect, it } from "vitest";
import { BoundaryClock, reconcile } from "./compare";
import { centiLufs, ms, ShortTerm, ticks } from "./math";

const span = (id: number, left: number, right: number) => ({
	id,
	start: ms(left),
	end: ms(right),
});
it("looks up the actual adjacent tick in the direction of the discrepancy", () => {
	for (const [frames, expected] of [
		[[0, 400, 480, 520, 560, 600, 640, 680, 760], "boundaryShift"],
		[[0, 400, 480, 520, 560, 640, 680, 720, 760], "matched"],
		[
			[0, 400, 480, 520, 600, 640, 680, 720, 760],
			"boundaryToleranceUndetermined",
		],
	] as const) {
		const clock = new BoundaryClock();
		clock.request(ms(560));
		for (const at of frames) clock.frame(at, 1, 1000);
		const result = reconcile(
			[span(0, 0, 560)],
			[span(1, 0, 640)],
			500,
			0,
			clock.finish(ms(800), null),
		);
		expect(result?.componentCounts[expected]).toBe(1);
	}
	const clock = new BoundaryClock();
	for (const at of [-40, 0, 40, 80]) clock.frame(at, 1, 1000);
	clock.request(ms(-40));
	clock.request(ms(120));
	const width = clock.finish(ms(120), 40);
	expect(width(ms(-40), false)).toBeNull();
	expect(width(ms(120), true)).toBeNull();
	expect(width(ms(-40), true)).toEqual(ms(40));
	expect(width(ms(-80), true)).toBeNull();
});

it("preserves both sides under permutation, minimum duration, signed clocks and split/merge", () => {
	const runs = fc
		.array(fc.tuple(fc.nat(4), fc.integer({ min: 1, max: 12 }), fc.integer()), {
			maxLength: 40,
		})
		.map((xs) => {
			let start = -3000;
			const values = xs.map(([gap, duration, key], i) => {
				const left = start + gap * 500;
				start = left + duration * 500;
				return { range: span(i, left, start), key };
			});
			return {
				a: values.map((x) => x.range),
				b: values.sort((x, y) => x.key - y.key).map((x) => x.range),
			};
		});
	fc.assert(
		fc.property(
			runs,
			runs,
			fc.constantFrom(1000, 2000, 3000),
			fc.constantFrom(0, 2000),
			(left, right, min, collect) => {
				const compare = (a: typeof left.a, b: typeof left.a) =>
					reconcile(a, b, min, collect, () => null);
				const r = compare(left.a, right.a);
				if (!r) throw Error("disjoint ledger rejected");
				expect(r).toEqual(compare(left.b, right.b));
				const c = r.componentCounts,
					i = r.intervalCounts,
					n = c.matched + c.boundaryShift + c.boundaryToleranceUndetermined;
				expect(
					c.v2Only + n + i.splitLeft + i.v2ExcludedByMinDurationCount,
				).toBe(left.a.length);
				expect(
					c.shadowOnly + n + i.splitRight + i.shadowExcludedByMinDurationCount,
				).toBe(right.a.length);
				expect(r.reconcileMinMs).toBe(Math.max(min, collect));
			},
		),
		{ numRuns: 300 },
	);
	expect(
		reconcile(
			[span(0, 0, 2), span(1, 3, 5)],
			[span(2, 0, 4), span(3, 4, 6)],
			0,
			0,
			() => null,
		),
	).toMatchObject({
		componentCounts: { splitOrMerged: 1 },
		intervalCounts: { splitLeft: 2, splitRight: 2 },
	});
	expect(
		reconcile([span(0, 0, 2)], [span(1, 2, 4)], 0, 0, () => null)
			?.componentCounts,
	).toMatchObject({ v2Only: 1, shadowOnly: 1 });
	expect(
		reconcile(
			[{ id: 0, start: ticks(-1, 1, 100001), end: ticks(100000, 1, 100001) }],
			[span(1, 0, 1000)],
			1000,
			0,
			() => null,
		)?.details,
	).toEqual([
		{
			kind: "boundaryToleranceUndetermined",
			leftId: 0,
			rightId: 1,
			startDelta: "1/100001",
			endDelta: "1/100001",
		},
	]);
});
it.each([
	[48000, 143999, "INSUFFICIENT_DURATION"],
	[48000, 144000, "MEASURED"],
	[11025, 33074, "INSUFFICIENT_DURATION"],
	[11025, 33075, "NO_FULL_WINDOW"],
	[11025, 34161, "NO_FULL_WINDOW"],
	[11025, 34162, "MEASURED"],
] as const)("accounts for complete 3s windows at %iHz after %i samples", (sr, samples, status) => {
	const m = new ShortTerm(sr);
	const step = Math.floor(sr / 10),
		rows = Math.floor(samples / step);
	for (let i = 1; i <= rows; i++) m.observe(i, centiLufs("-172.275"));
	expect(m.finish(samples, rows - 1).status).toBe("LOG_INCOMPLETE");
	expect(m.finish(samples, rows).status).toBe(status);
	if (status === "MEASURED")
		expect(m.finish(samples, rows)).toMatchObject({
			firstMaxWindowIndex: rows,
			maxShortTermCentiLufs: -17228,
			windowEndSample: samples,
		});
});
it("selects the earliest tied maximum, never a startup window", () => {
	const m = new ShortTerm(48000);
	for (let i = 1; i <= 31; i++) m.observe(i, i < 30 ? 0 : centiLufs("-13.125"));
	expect(m.finish(31 * 4800, 31)).toMatchObject({
		firstMaxWindowIndex: 30,
		maxShortTermCentiLufs: -1312,
	});
	expect(centiLufs("-inf")).toBeNull();
});
