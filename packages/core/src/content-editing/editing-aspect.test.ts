import fc from "fast-check";
import { expect, it } from "vitest";
import { editingSquarePixelDimensions } from "./normalization-evidence";

it.each([
	[1920, 1080, 540, 409, 1920, 818],
	[1280, 720, 540, 409, 1280, 546],
	[960, 540, 540, 409, 960, 410],
	[540, 960, 409, 540, 410, 960],
	[400, 400, 401, 400, 400, 400],
	[400, 400, 399, 398, 400, 398],
	[8192, 8192, 65535, 65534, 8192, 8192],
])("normalizes %dx%d at %d:%d to %dx%d", (width, height, num, den, w, h) => {
	expect(
		editingSquarePixelDimensions({
			width,
			height,
			sampleAspectRatio: { num, den },
		}),
	).toEqual({ width: w, height: h });
});

it("rejects ambiguous ratios, invalid raster sizes and excessive rounding", () => {
	const source = { width: 400, height: 400 };
	for (const num of [0, -1, NaN, Infinity, 1.5, 65536]) {
		for (const sampleAspectRatio of [
			{ num, den: 1 },
			{ num: 1, den: num },
		])
			expect(
				editingSquarePixelDimensions({ ...source, sampleAspectRatio }),
			).toBeNull();
	}
	for (const size of [0, -2, NaN, Infinity, 4.5, 401, 8194]) {
		expect(editingSquarePixelDimensions({ ...source, width: size })).toBeNull();
		expect(
			editingSquarePixelDimensions({ ...source, height: size }),
		).toBeNull();
	}
	for (const sampleAspectRatio of [
		{ num: 1, den: 1 },
		{ num: 4, den: 2 },
		{ num: 400, den: 399 },
		{ num: 1, den: 65535 },
	]) {
		expect(
			editingSquarePixelDimensions({ ...source, sampleAspectRatio }),
		).toBeNull();
	}
});

const axis = fc.integer({ min: 1, max: 4096 }).map((n) => 2 * n);
const part = fc.integer({ min: 1, max: 65535 });
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

it("agrees with exhaustive even-size search on both axes and preserves square inputs", () => {
	fc.assert(
		fc.property(axis, axis, part, part, (width, height, a, b) => {
			fc.pre(a !== b && gcd(a, b) === 1);
			const num = Math.max(a, b);
			const den = Math.min(a, b);
			// Enumerate in descending order so ties retain the larger dimension.
			const target = height * den;
			let best = height;
			for (let h = height - 2; h >= 0; h -= 2) {
				if (Math.abs(h * num - target) < Math.abs(best * num - target))
					best = h;
			}
			const scaled = 400 * best * num;
			const ok = best > 0 && 399 * target <= scaled && scaled <= 401 * target;
			expect(editingSquarePixelDimensions({ width, height })).toEqual({
				width,
				height,
			});
			expect(
				editingSquarePixelDimensions({
					width,
					height,
					sampleAspectRatio: { num, den },
				}),
			).toEqual(ok ? { width, height: best } : null);
			expect(
				editingSquarePixelDimensions({
					width: height,
					height: width,
					sampleAspectRatio: { num: den, den: num },
				}),
			).toEqual(ok ? { width: best, height: width } : null);
		}),
		{ numRuns: 2000, seed: 6241 },
	);
});
