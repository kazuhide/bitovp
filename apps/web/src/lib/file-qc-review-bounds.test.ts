import fc from "fast-check";
import { expect, it } from "vitest";
import {
	boundedReviewSlice,
	channelWindow,
	MAX_PROXY_BYTES,
	previewSlice,
} from "./file-qc-review-bounds";

it("caps every satisfiable range at both its inclusive bound and the verified bytes", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: MAX_PROXY_BYTES + 1 }),
			fc.integer({ min: 0, max: MAX_PROXY_BYTES }),
			fc.integer({ min: 0, max: MAX_PROXY_BYTES }),
			(size, start, limit) => {
				const slice = boundedReviewSlice(size, start, limit);
				expect(previewSlice(`bytes=${start}-${limit}`, size)).toEqual(slice);
				if (!slice) {
					expect(start >= size || limit < start || size > MAX_PROXY_BYTES).toBe(
						true,
					);
					return;
				}
				expect(slice.start).toBe(start);
				expect(slice.end).toBeLessThanOrEqual(limit);
				expect(slice.end).toBeLessThan(size);
				const length = slice.end - start + 1;
				expect(length).toBeGreaterThan(0);
				expect(length).toBeLessThanOrEqual(4 * 1024 ** 2);
				expect(
					length === 4 * 1024 ** 2 ||
						slice.end === size - 1 ||
						slice.end === limit,
				).toBe(true);
			},
		),
		{ numRuns: 1000 },
	);
});

it("never broadens an invalid or multi-part request to the complete review file", () => {
	for (const header of [
		"bytes=-",
		"bytes=-0",
		"bytes=9-8",
		"bytes=9-",
		"bytes=0-7,9-",
		"bytes=0-3.5",
		"bytes=-9007199254740993",
		"bytes=0-1\n",
	]) {
		expect(previewSlice(header, 9)).toBeNull();
	}
	expect(previewSlice(null, 4 * 1024 ** 2 + 1)).toBeNull();
	expect(previewSlice("bytes=-2", 9)).toEqual({ start: 7, end: 8 });
	expect(previewSlice("bytes=2-200", 9)).toEqual({ start: 2, end: 8 });
	expect(previewSlice("bytes=0-", MAX_PROXY_BYTES)).toEqual({
		start: 0,
		end: 4194303,
	});
	expect(previewSlice("bytes=0-", MAX_PROXY_BYTES + 1)).toBeNull();
});

it("includes the requested instant and at most five seconds on either side", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 86_400_000 }),
			fc.integer({ min: 0, max: 86_400_000 }),
			(duration, at) => {
				const window = channelWindow(duration, at);
				if (!window) {
					expect(at).toBeGreaterThanOrEqual(duration);
					return;
				}
				expect(window.start).toBeGreaterThanOrEqual(0);
				expect(at - window.start).toBe(Math.min(at, 5000));
				expect(window.end - at).toBe(Math.min(duration - at, 5000));
				expect(window.end - window.start).toBeLessThanOrEqual(10_000);
			},
		),
		{ numRuns: 1000 },
	);
	for (const n of [
		-1,
		0.5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		expect(channelWindow(20_000, n)).toBeNull();
		expect(channelWindow(n, 0)).toBeNull();
		expect(boundedReviewSlice(100, n, 1)).toBeNull();
	}
});
