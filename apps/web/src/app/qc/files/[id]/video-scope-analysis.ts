import { previewLuma } from "./review-measures";

const maxWidth = 256;
const maxHeight = 144;
const dimension = (n: number) => Number.isSafeInteger(n) && n > 0;

// Compare corresponding positions on a common grid, without distorting
// a crop or upscaling either side.
export function scopeSize(aw: number, ah: number, bw: number, bh: number) {
	if (![aw, ah, bw, bh].every(dimension) || aw * bh !== bw * ah) return null;
	const scale = Math.min(1, bw / aw, maxWidth / aw, maxHeight / ah);
	const width = Math.round(aw * scale),
		height = Math.round(ah * scale);
	return width && height ? { width, height } : null;
}

function distribution(bytes: Uint8ClampedArray, width: number, count: number) {
	const histogram = [
		new Uint16Array(256),
		new Uint16Array(256),
		new Uint16Array(256),
	] as const;
	const waveform = new Uint8Array(width * 256);
	let min = 255,
		max = 0,
		red = 0,
		green = 0,
		blue = 0;
	for (let i = 0; i < count; i++) {
		const p = i * 4;
		const r = bytes[p] ?? -1,
			g = bytes[p + 1] ?? -1,
			b = bytes[p + 2] ?? -1;
		const y = previewLuma(r, g, b);
		// Canvas may return transparent black if no frame was drawn.
		if (y === null || bytes[p + 3] !== 255) return null;
		const slot = (i % width) * 256 + y;
		waveform[slot] = (waveform[slot] ?? 0) + 1;
		histogram[0][r] = (histogram[0][r] ?? 0) + 1;
		histogram[1][g] = (histogram[1][g] ?? 0) + 1;
		histogram[2][b] = (histogram[2][b] ?? 0) + 1;
		min = Math.min(min, y);
		max = Math.max(max, y);
		red += r;
		green += g;
		blue += b;
	}
	return {
		min,
		max,
		waveform,
		histogram,
		means: [red / count, green / count, blue / count],
	};
}

export function analyzeScopes(
	a: Uint8ClampedArray,
	b: Uint8ClampedArray,
	width: number,
	height: number,
) {
	const count = width * height;
	if (
		!dimension(width) ||
		!dimension(height) ||
		width > maxWidth ||
		height > maxHeight ||
		a.length !== count * 4 ||
		b.length !== count * 4
	)
		return null;
	const input = distribution(a, width, count);
	const output = distribution(b, width, count);
	if (!input || !output) return null;
	const heat = new Uint8Array(count);
	let total = 0,
		peak = 0;
	for (let i = 0; i < count; i++) {
		let largest = 0;
		for (let channel = 0; channel < 3; channel++) {
			const index = i * 4 + channel;
			const delta = Math.abs(Number(a[index]) - Number(b[index]));
			total += delta;
			largest = Math.max(largest, delta);
		}
		heat[i] = largest;
		peak = Math.max(peak, largest);
	}
	return {
		input,
		output,
		width,
		height,
		heat,
		peak,
		mean: total / (count * 3),
	};
}

export type ScopeAnalysis = NonNullable<ReturnType<typeof analyzeScopes>>;
export type ScopeSide = "input" | "output";
