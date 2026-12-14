import { expect, it } from "vitest";
import { evidenceDurationMs } from "./review-coverage";

it("counts no milliseconds for an empty list and excludes intervening gaps", () => {
	expect(evidenceDurationMs([])).toBe(0);
	expect(
		evidenceDurationMs([
			{ from: 1, to: 5 },
			{ from: 5, to: 6 },
			{ from: 10, to: 12 },
		]),
	).toBe(7);
});

it("counts the union through nested intervals, duplicates and overlapping tails", () => {
	const intervals = [
		{ from: 5, to: 10 },
		{ from: 5, to: 20 },
		{ from: 5, to: 20 },
		{ from: 7, to: 8 },
		{ from: 8, to: 12 },
		{ from: 19, to: 24 },
		{ from: 22, to: 28 },
	] as const;
	expect(evidenceDurationMs(intervals)).toBe(23);
});

it("keeps one-millisecond differences even at the safe integer limit", () => {
	const max = Number.MAX_SAFE_INTEGER;
	expect(
		evidenceDurationMs([
			{ from: 0, to: max - 1 },
			{ from: 1, to: max },
			{ from: 2, to: max },
		]),
	).toBe(max);
	expect(
		evidenceDurationMs([
			{ from: 0, to: max - 2 },
			{ from: max - 1, to: max },
		]),
	).toBe(max - 1);
});

it("rejects decreasing starts even when all later intervals are nested", () => {
	expect(
		evidenceDurationMs([
			{ from: 0, to: 100 },
			{ from: 40, to: 80 },
			{ from: 30, to: 40 },
		]),
	).toBeNull();
});

it("rejects malformed intervals without reporting partial duration", () => {
	for (const bad of [
		{ from: -1, to: 2 },
		{ from: 2, to: 2 },
		{ from: 3, to: 2 },
		{ from: 1.5, to: 2 },
		{ from: 1, to: 2.5 },
		{ from: NaN, to: 2 },
		{ from: 1, to: Infinity },
		{ from: 1, to: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		expect(evidenceDurationMs([{ from: 0, to: 4 }, bad])).toBeNull();
	}
	for (const bad of [null, {}, [null], [{}], [{ from: 1 }]]) {
		expect(
			evidenceDurationMs(bad as Parameters<typeof evidenceDurationMs>[0]),
		).toBeNull();
	}
});
