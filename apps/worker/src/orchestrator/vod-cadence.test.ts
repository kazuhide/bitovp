import fc from "fast-check";
import { expect, it } from "vitest";
import { vodCadenceMs } from "./vod-cadence";

it.each([
	[0, 0, 1_000, 5_000, 30_000],
	[500, 0, 5_000, 1_000, 29_500],
	[0, 500, 5_001, 1_000, 19_500],
	[0, 0, 5_000, 15_000, 20_000],
	[0, 0, 15_001, 5_000, 10_000],
	[0, 0, 5_000, 999, 10_000],
	[0, 0, 203, 1_500, 10_000],
	[-1, 0, 5_000, 5_000, 10_000],
	[0, -1, 5_000, 5_000, 10_000],
	[1, 20_000, 5_000, 5_000, 10_000],
	[10_000, 10, 5_000, 5_001, 10_000],
	[Number.NaN, 0, 1_500, 1_500, 10_000],
	[0, 1.5, 1_500, 1_500, 10_000],
	[0, 0, Number.POSITIVE_INFINITY, 1_500, 10_000],
])("uses trigger/receipt ages %i/%i and gaps %i/%i", (a, b, c, d, target) => {
	expect(vodCadenceMs(10_000, a, b, c, d)).toBe(target);
});

it("never slows polling for bursts, reordered samples or silence on either clock", () => {
	const age = fc.integer({ min: -2_000, max: 34_000 });
	const gap = fc.integer({ min: -2_000, max: 18_000 });
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 35_000 }),
			age,
			age,
			gap,
			gap,
			(base, a, b, c, d) => {
				const wait = vodCadenceMs(base, a, b, c, d);
				expect(wait).toBeGreaterThanOrEqual(base);
				expect(wait).toBe(vodCadenceMs(base, b, a, d, c));
				if (wait > base) {
					expect(Math.min(c, d)).toBeGreaterThanOrEqual(1_000);
					expect(Math.max(c, d)).toBeLessThanOrEqual(15_000);
					expect(Math.min(a, b)).toBeGreaterThanOrEqual(0);
					expect(wait + Math.max(a, b)).toBeLessThanOrEqual(30_000);
					expect(vodCadenceMs(base, a + 1, b + 1, c, d)).toBe(wait - 1);
				}
			},
		),
		{ seed: 93317, numRuns: 2500 },
	);
});
