import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { incomingRateMbps, timelineLanes } from "./live-signals";

describe("Live observations", () => {
	it("represents zero, fractional byte rates and gaps independently", () => {
		expect(incomingRateMbps(0)).toBe(0);
		for (const invalid of [-1, undefined, null, "5000", NaN, Infinity]) {
			expect(incomingRateMbps(invalid)).toBeNull();
		}
		fc.assert(
			fc.property(fc.double({ min: 0, max: 1e12, noNaN: true }), (bytes) => {
				const mbps = incomingRateMbps(bytes);
				expect(mbps).toBe((bytes * 8) / 1e6);
			}),
		);
	});
	it("never presents an unmeasurable output as an outage", () => {
		fc.assert(
			fc.property(fc.boolean(), (visible) => {
				expect([...timelineLanes(visible)].includes("output")).toBe(visible);
			}),
		);
	});
});
