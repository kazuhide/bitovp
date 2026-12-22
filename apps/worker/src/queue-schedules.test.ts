import { defaultRepeatStrategy, getNextMillis } from "bullmq";
import { expect, it } from "vitest";

it.each([
	defaultRepeatStrategy,
	getNextMillis,
])("preserves scheduler and repeat timezone, UTC, and cutoff semantics", (next) => {
	const at = Date.parse("2026-12-20T23:15:00Z");
	const pattern = { pattern: "0 9 * * *", tz: "Asia/Tokyo" };
	expect(next(at, pattern)).toBe(Date.parse("2026-12-21T00:00:00Z"));
	expect(next(at, { ...pattern, utc: true })).toBe(
		Date.parse("2026-12-21T09:00:00Z"),
	);
	expect(next(at, { ...pattern, endDate: at + 60_000 })).toBeUndefined();
});

it("preserves the fixed intervals used by system sweeps", () => {
	expect(getNextMillis(29_000, { every: 15_000 })).toBe(30_000);
});
