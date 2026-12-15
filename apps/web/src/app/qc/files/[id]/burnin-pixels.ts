import { previewLuma } from "./review-measures";

export type Box = { x: number; y: number; width: number; height: number };
export type Band = { start: number; end: number; vertical?: boolean };
export type Grid = {
	width: number;
	height: number;
	top: number;
	bottom: number;
	vertical?: boolean;
};
type Glyph = Box & {
	ink: number;
	id: number;
	shade: number;
	contrast: number;
	edge: number;
};
export type Line = Box & {
	glyphs: Glyph[];
	contrast: number;
	edge: number;
	shade: number;
	mask: Uint8Array;
	clipped: boolean;
	cropped: boolean;
};
export type Detection = { lines: Line[]; close: boolean };

const right = (b: Box) => b.x + b.width;
const bottom = (b: Box) => b.y + b.height;
function median(values: number[]) {
	return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}

// Local extrema in an expanding cross support both polarities and outlines.
// A constant patch is neither ink nor background evidence.
function classify(y: Uint8Array, w: number, h: number) {
	const labels = new Uint32Array(y.length);
	const reach = Math.max(4, Math.min(16, Math.ceil(h / 20)));
	for (let i = 0; i < y.length; i++) {
		const p = y[i] ?? 0;
		const x = i % w;
		let lo = p,
			hi = p;
		for (let n = 2; n <= reach; n *= 2) {
			const a = x >= n ? (y[i - n] ?? p) : p;
			const b = x + n < w ? (y[i + n] ?? p) : p;
			const c = y[i - n * w] ?? p,
				d = y[i + n * w] ?? p;
			lo = Math.min(lo, a, b, c, d);
			hi = Math.max(hi, a, b, c, d);
		}
		if (hi - lo >= 24) labels[i] = p * 2 >= lo + hi ? 1 : 2;
	}
	return labels;
}

// Components touching only on a diagonal are part of one slanted stroke.
// Process in raster order, keeping only plausible character-sized islands.
function components(y: Uint8Array, w: number, h: number, frameHeight: number) {
	const labels = classify(y, w, h);
	const stack = new Int32Array(y.length);
	const glyphs: Glyph[] = [];
	const lowH = Math.max(6, Math.floor(frameHeight * 0.009));
	const highH = Math.max(36, Math.ceil(frameHeight * 0.16));
	const neighbors = [-w - 1, -w, 1 - w, -1, 1, w - 1, w, w + 1];
	for (let i = 0; i < labels.length; i++) {
		const ink = labels[i];
		if (ink !== 1 && ink !== 2) continue;
		let x = w,
			u = 0,
			t = h,
			b = 0,
			n = 0,
			sum = 0,
			edge = 0,
			edges = 0,
			lo = 255,
			hi = 0;
		stack[0] = i;
		const id = i + 3;
		labels[i] = id;
		let count = 1;
		while (count) {
			const pos = stack[--count] ?? 0;
			const p = pos % w,
				q = Math.floor(pos / w),
				v = y[pos] ?? 0;
			x = Math.min(x, p);
			u = Math.max(u, p);
			t = Math.min(t, q);
			b = Math.max(b, q);
			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
			n++;
			sum += v;
			for (const offset of neighbors) {
				const next = pos + offset;
				if ((p === 0 && next % w === w - 1) || (p === w - 1 && next % w === 0))
					continue;
				if (labels[next] === ink) {
					stack[count++] = next;
					labels[next] = id;
				} else if (
					labels[next] !== id &&
					(Math.abs(offset) === 1 || Math.abs(offset) === w)
				) {
					const outside = y[next];
					if (outside === undefined) continue;
					const delta = Math.abs(v - outside);
					if (delta > 4) {
						edges++;
						edge += delta;
						// Include antialiasing shoulders, not a distant background patch.
						const wraps =
							(offset === 1 && p === w - 2) || (offset === -1 && p === 1);
						const far = wraps ? outside : (y[next + offset] ?? outside);
						lo = Math.min(lo, outside, far);
						hi = Math.max(hi, outside, far);
					}
				}
			}
		}
		const width = u - x + 1,
			height = b - t + 1,
			contrast = hi - lo;
		if (
			height < lowH ||
			height > highH ||
			width > height * 2 ||
			n < height ||
			n < width * height * 0.075 ||
			edges < height ||
			contrast < 24
		)
			continue;
		glyphs.push({
			x,
			y: t,
			width,
			height,
			ink,
			id,
			shade: Math.round(sum / n),
			contrast,
			edge: Math.min(100, Math.round((100 * edge) / (edges * contrast))),
		});
		if (glyphs.length > 4096) return null;
	}
	return { glyphs, labels };
}

function aligned(glyphs: Glyph[]) {
	const groups: Glyph[][] = [];
	for (const g of glyphs.sort((a, b) => a.x - b.x)) {
		const group = groups.find((row) => {
			const last = row.at(-1),
				first = row[0];
			if (!last || !first || last.ink !== g.ink) return false;
			const h = Math.max(first.height, g.height);
			const gap = g.x - right(last);
			return (
				gap >= -h * 0.2 &&
				gap <= h * 2 &&
				Math.abs(first.shade - g.shade) < 36 &&
				Math.min(first.height, g.height) >= h * 0.53 &&
				Math.abs(bottom(first) - bottom(g)) <= h * 0.32
			);
		});
		if (group) group.push(g);
		else groups.push([g]);
	}
	return groups.filter((row) => row.length >= 3);
}

/** A bounded mask permits a position-independent shape match. A score is a
 * pixel overlap coefficient, not a calibrated recognition probability. */
export function signature(
	mask: Uint8Array,
	w: number,
	h: number,
	nx = h > w ? 20 : 96,
	ny = h > w ? 96 : 20,
) {
	const cells = new Uint8Array(nx * ny);
	for (let j = 0; j < ny; j++) {
		const y = Math.floor(((j + 0.5) * h) / ny);
		for (let i = 0; i < nx; i++)
			cells[j * nx + i] = mask[y * w + Math.floor(((i + 0.5) * w) / nx)] ?? 0;
	}
	return cells;
}

export function similarity(a: Uint8Array, b: Uint8Array) {
	if (a.length !== b.length) return 0;
	let common = 0,
		total = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] ?? 0,
			y = b[i] ?? 0;
		common += Math.min(x, y);
		total += x + y;
	}
	return total ? (2 * common) / total : 0;
}

// When two rows touch, their strokes may merge into tall components.
// Require a distinct vertical repeat peak, not just tall narrow glyphs.
function mergedRows(line: Line) {
	const { width, height, glyphs } = line;
	if (height < 14 || median(glyphs.map((g) => g.width)) > 0.7 * height)
		return false;
	const w = Math.min(width, 256),
		h = Math.min(height, 64);
	const mask = signature(line.mask, width, height, w, h);
	let peak = 0,
		low = 1;
	for (let d = Math.ceil(h * 0.3); d <= Math.floor(h * 0.6); d++) {
		let total = 0,
			common = 0;
		for (let i = 0; i < w * (h - d); i++) {
			const a = mask[i] ?? 0,
				b = mask[i + w * d] ?? 0;
			total += a + b;
			common += a * b;
		}
		const score = total ? (2 * common) / total : 0;
		if (d <= h * 0.52) peak = Math.max(peak, score);
		low = Math.min(low, score);
	}
	return peak > 0.81 && peak - low > 0.11;
}

export function closeRows(a: Box, b: Box) {
	const gap = Math.max(a.y, b.y) - Math.min(bottom(a), bottom(b));
	const shared = Math.min(right(a), right(b)) - Math.max(a.x, b.x);
	return shared > 0 && gap < Math.min(a.height, b.height) * 0.16;
}

export function detectLines(
	rgba: Uint8ClampedArray,
	grid: Grid,
): Detection | null {
	const { width: w, height, top, bottom: end } = grid;
	const h = end - top;
	if (
		![w, height, top, end].every(Number.isInteger) ||
		w < 8 ||
		height < 8 ||
		top < 0 ||
		end > height ||
		h < 1 ||
		w > 1920 ||
		height > 1080 ||
		rgba.length !== 4 * w * h
	)
		return null;
	const y = new Uint8Array(w * h);
	for (let i = 0; i < y.length; i++) {
		const j = 4 * i;
		if (rgba[j + 3] !== 255) return null;
		const pos = grid.vertical ? (i % w) * h + Math.floor(i / w) : i;
		y[pos] = previewLuma(rgba[j] ?? 0, rgba[j + 1] ?? 0, rgba[j + 2] ?? 0) ?? 0;
	}
	const result = axisLines(
		y,
		grid.vertical ? h : w,
		grid.vertical ? w : h,
		height,
	);
	if (!result) return null;
	for (const line of result.lines) {
		// Transpose the coordinates and glyph masks back before OCR, cropping,
		// and comparing widths. Japanese glyphs themselves remain upright.
		if (grid.vertical) {
			const m = line.mask;
			const flipped = new Uint8Array(m.length);
			for (let i = 0; i < m.length; i++)
				flipped[(i % line.width) * line.height + Math.floor(i / line.width)] =
					m[i] ?? 0;
			line.mask = flipped;
			for (const box of [line, ...line.glyphs]) {
				[box.x, box.y] = [box.y, box.x];
				[box.width, box.height] = [box.height, box.width];
			}
		}
		line.y += top;
		for (const glyph of line.glyphs) glyph.y += top;
		// A sliver of a clipped outer character may not survive grouping.
		const pad = Math.max(
			2,
			Math.round(Math.min(line.width, line.height) * 0.12),
		);
		line.clipped =
			line.x <= pad ||
			right(line) >= w - pad ||
			line.y <= pad ||
			bottom(line) >= height - pad;
		line.cropped =
			(line.y <= top + 1 && top > 0) ||
			(bottom(line) >= end - 1 && end < height);
	}
	result.lines.sort((a, b) => (grid.vertical ? b.x - a.x : a.y - b.y));
	return result;
}

// Disks and filled rectangles stay contiguous along both axes. Ink
// density alone would also reject real, tightly spaced CJK strokes.
function hasStrokes(
	g: Glyph,
	labels: Uint32Array,
	w: number,
	luma: Uint8Array,
) {
	const split = (start: number, length: number, stride: number) => {
		let seen = false,
			gap = false;
		for (let i = 0; i < length; i++) {
			if (labels[start + i * stride] === g.id) {
				if (gap) return true;
				seen = true;
			} else if (seen) {
				const delta = g.shade - (luma[start + i * stride] ?? g.shade);
				if (g.ink === 1 ? delta >= 20 : delta <= -20) gap = true;
			}
		}
		return false;
	};
	for (let j = g.y; j < bottom(g); j++)
		if (split(j * w + g.x, g.width, 1)) return true;
	for (let i = g.x; i < right(g); i++)
		if (split(g.y * w + i, g.height, w)) return true;
	return false;
}

function axisLines(y: Uint8Array, w: number, h: number, height: number) {
	const data = components(y, w, h, height);
	if (!data) return null;
	const lines: Line[] = [];
	for (const glyphs of aligned(data.glyphs)) {
		const x = Math.min(...glyphs.map((g) => g.x)),
			t = Math.min(...glyphs.map((g) => g.y));
		const u = Math.max(...glyphs.map(right)),
			b = Math.max(...glyphs.map(bottom));
		const width = u - x;
		if (width < b - t || glyphs.length > 160) continue;
		// Filled badges and repeated solid bars have no internal strokes.
		if (!glyphs.some((g) => hasStrokes(g, data.labels, w, y))) continue;
		const mask = new Uint8Array(width * (b - t));
		// Isolate selected components from the surrounding scene.
		for (const g of glyphs) {
			for (let j = g.y; j < bottom(g); j++) {
				for (let i = g.x; i < right(g); i++)
					if (data.labels[j * w + i] === g.id)
						mask[(j - t) * width + i - x] = 1;
			}
		}
		lines.push({
			x,
			y: t,
			width,
			height: b - t,
			glyphs,
			mask,
			clipped: false,
			cropped: false,
			contrast: median(glyphs.map((g) => g.contrast)),
			edge: median(glyphs.map((g) => g.edge)),
			shade: median(glyphs.map((g) => g.shade)),
		});
	}
	// More than 16 groups is ambiguous scene texture, not a clean result.
	if (lines.length > 16) return null;
	const rank = (line: Line) => line.glyphs.length * line.height;
	lines.sort((a, b) => rank(b) - rank(a));
	// Enclosed counters (e.g. the holes in repeated O's or clipped H's)
	// can form a second, inverted line inside the actual ink.
	const distinct = lines.filter(
		(line, i) =>
			!lines
				.slice(0, i)
				.some(
					(other) =>
						other.glyphs[0]?.ink !== line.glyphs[0]?.ink &&
						line.x >= other.x &&
						right(line) <= right(other) &&
						line.y >= other.y &&
						bottom(line) <= bottom(other),
				),
	);
	return {
		lines: distinct,
		close:
			distinct.some(mergedRows) ||
			distinct.some((line, i) =>
				distinct.slice(i + 1).some((other) => closeRows(line, other)),
			),
	};
}
