import { expect, it, vi } from "vitest";
import { analyzeScopes, scopeSize } from "./video-scope-analysis";
import { heatColor, paintScopes } from "./video-scope-draw";

const frame = (...pixels: number[][]) =>
	new Uint8ClampedArray(pixels.flatMap((rgb) => [...rgb, 255]));
const black = frame([0, 0, 0]);
const white = frame([255, 255, 255]);

it("bins luma at its horizontal position and tracks the three channels independently", () => {
	const a = frame([255, 0, 0], [0, 255, 0], [255, 0, 0], [0, 0, 255]);
	const result = analyzeScopes(a, a, 2, 2);
	expect(result?.input.waveform[54]).toBe(2);
	expect(result?.input.waveform[256 + 182]).toBe(1);
	expect(result?.input.waveform[256 + 18]).toBe(1);
	expect(result?.input.histogram.map((h) => h[255])).toEqual([2, 1, 1]);
	expect(result?.input.means).toEqual([127.5, 63.75, 63.75]);
	expect(result?.input).toMatchObject({ min: 18, max: 182 });
	expect(result?.peak).toBe(0);
	expect(result?.mean).toBe(0);
});

it("compares matched pixels using per-pixel peak and mean absolute error across every channel", () => {
	const a = frame([1, 10, 3], [20, 10, 30]);
	const b = frame([4, 2, 3], [0, 11, 30]);
	const result = analyzeScopes(a, b, 2, 1);
	expect(result?.heat).toEqual(new Uint8Array([8, 20]));
	expect(result?.peak).toBe(20);
	expect(result?.mean).toBe(32 / 6);
	expect(analyzeScopes(black, white, 1, 1)).toMatchObject({
		peak: 255,
		mean: 255,
		input: { min: 0, max: 0 },
		output: { min: 255, max: 255 },
	});
});

it("never invents black for missing, partly transparent, malformed or oversized samples", () => {
	for (const bytes of [
		new Uint8ClampedArray(),
		new Uint8ClampedArray([1, 2, 3, 254]),
		new Uint8ClampedArray(8),
	]) {
		expect(analyzeScopes(black, bytes, 1, 1)).toBeNull();
		expect(analyzeScopes(bytes, black, 1, 1)).toBeNull();
	}
	expect(analyzeScopes(black, black, 0, 0)).toBeNull();
	expect(analyzeScopes(black, black, 257, 145)).toBeNull();
	expect(analyzeScopes(black, black, 0.5, 2)).toBeNull();
});

it("bounds the common grid without enlarging a small input or stretching different aspect ratios", () => {
	expect(scopeSize(3840, 2160, 1920, 1080)).toEqual({
		width: 256,
		height: 144,
	});
	expect(scopeSize(720, 1280, 1080, 1920)).toEqual({ width: 81, height: 144 });
	expect(scopeSize(160, 90, 1920, 1080)).toEqual({ width: 160, height: 90 });
	expect(scopeSize(640, 480, 640, 360)).toBeNull();
	expect(scopeSize(0, 0, 0, 0)).toBeNull();
	expect(scopeSize(Number.NaN, 1, 1, 1)).toBeNull();
});

it("draws a calibrated heat map and refuses unavailable drawing surfaces", () => {
	const sample = analyzeScopes(black, white, 1, 1);
	if (!sample) throw Error();
	const ctx = {
		fillRect: vi.fn(),
		createImageData: () => ({ data: new Uint8ClampedArray(4) }),
		putImageData: vi.fn(),
	};
	const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
	expect(paintScopes(sample, "output", canvas, canvas, canvas)).toBe(true);
	expect(ctx.putImageData.mock.calls.at(-1)?.[0].data).toEqual(
		new Uint8ClampedArray([...heatColor(255), 255]),
	);
	expect(heatColor(0)).not.toEqual(heatColor(1));
	expect(heatColor(1)).not.toEqual(heatColor(4));
	expect(paintScopes(sample, "input", null, canvas, canvas)).toBe(false);
});
