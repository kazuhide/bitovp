import fc from "fast-check";
import { expect, it } from "vitest";
import { compareLine, sampleCue } from "./burnin-analysis";
import { difference, inspect, type Sample } from "./burnin-inspect";
import { closeRows, detectLines, similarity } from "./burnin-pixels";
import { grids } from "./burnin-sampler";

const grid = { width: 240, height: 128, top: 48, bottom: 128 };
const height = grid.bottom - grid.top;
type Fixture = {
	left?: number;
	rows?: number[];
	stretch?: number;
	fg?: number;
	bg?: number;
	blur?: number;
};
function render({
	left = 36,
	rows = [32],
	stretch = 1,
	fg = 230,
	bg = 20,
	blur = 0,
}: Fixture = {}) {
	const y = new Uint8Array(grid.width * height).fill(bg);
	// Five capital H shapes. Separate repeated strokes force real component
	// grouping rather than measuring the outside of a white rectangle.
	for (const top of rows)
		for (let n = 0; n < 5; n++) {
			const x0 = left + Math.round(n * 18 * stretch);
			for (let i = 0; i < Math.round(12 * stretch); i++)
				for (let j = 0; j < 20; j++) {
					if (
						i >= Math.round(3 * stretch) &&
						i < Math.round(9 * stretch) &&
						(j < 8 || j > 11)
					)
						continue;
					if (
						x0 + i >= 0 &&
						x0 + i < grid.width &&
						top + j >= 0 &&
						top + j < height
					)
						y[(top + j) * grid.width + x0 + i] = fg;
				}
		}
	const data = new Uint8ClampedArray(y.length * 4);
	for (let i = 0; i < y.length; i++) {
		let sum = 0;
		for (let dy = -blur; dy <= blur; dy++)
			for (let dx = -blur; dx <= blur; dx++)
				sum += y[i + dy * grid.width + dx] ?? bg;
		const v = Math.round(sum / (2 * blur + 1) ** 2);
		data.set([v, v, v, 255], i * 4);
	}
	return data;
}
function frame(options: Fixture = {}, ptsMs = 1000): Sample {
	return { ptsMs, detection: detectLines(render(options), grid) };
}

it("keeps all cue seeks within the half-open range including the highest safe integer", () => {
	const max = Number.MAX_SAFE_INTEGER;
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: max - 1 }),
			fc.integer({ min: 1, max: 10000 }),
			(from, length) => {
				const to = Math.min(from + length, max);
				const samples = sampleCue({ from, to, endMs: max });
				expect(samples).not.toBeNull();
				if (!samples) return;
				const { before, at, after } = samples;
				expect(before).toBeGreaterThanOrEqual(from);
				expect(at).toBeGreaterThanOrEqual(before);
				expect(after).toBeLessThan(to);
				expect(after - at).toBe(at - before);
				expect(after - at).toBeLessThanOrEqual(125);
				expect(at - before > 0).toBe(to - from >= 5);
				expect(sampleCue({ from, to, endMs: to - 1 })).toBeNull();
			},
		),
		{ numRuns: 400 },
	);
	for (const bad of [0, -1, 1.1, Number.NaN, Infinity, max + 1])
		expect(sampleCue({ from: 0, to: bad, endMs: max })).toBeNull();
});

it("preserves geometry under uniform scaling and refuses missing evidence", () => {
	const length = fc.integer({ min: 1, max: 512 });
	fc.assert(
		fc.property(
			length,
			length,
			fc.integer({ min: 1, max: 8 }),
			(widthA, heightA, scale) => {
				const pair = {
					widthA,
					heightA,
					widthB: widthA * scale,
					heightB: heightA * scale,
					aligned: true,
					matched: true,
					cropped: false,
				};
				expect(compareLine(pair)).toEqual({ wider: false, narrower: false });
				for (const invalid of [
					{ matched: false },
					{ aligned: false },
					{ cropped: true },
					{ widthA: 0 },
					{ heightA: NaN },
					{ heightB: 4097 },
				])
					expect(compareLine({ ...pair, ...invalid })).toBeNull();
			},
		),
	);
});

it("preserves dimensions for light and dark glyphs translated within the crop", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 16, max: 132 }),
			fc.integer({ min: 12, max: 45 }),
			fc.integer({ min: 0, max: 115 }),
			fc.boolean(),
			(left, row, low, invert) => {
				const sample = frame({
					left,
					rows: [row],
					fg: invert ? low : low + 100,
					bg: invert ? low + 100 : low,
				});
				const line = sample.detection?.lines[0];
				expect(line).toMatchObject({
					x: left,
					y: row + grid.top,
					width: 84,
					height: 20,
					contrast: 100,
					clipped: false,
					cropped: false,
				});
				expect(difference(sample, sample, true)).toMatchObject({
					score: 100,
					aspect: 0,
					height: 0,
					edge: 0,
					contrast: 0,
					flags: [],
				});
			},
		),
		{ numRuns: 40 },
	);
});

it("distinguishes actual frame clipping from a search boundary and unrelated rows", () => {
	const atEdge = frame({ rows: [60] });
	const cropped = frame({ rows: [0] });
	expect(inspect({ center: atEdge }, grid).flags).toContain("edge");
	expect(inspect({ center: cropped }, grid).flags).toEqual(["crop"]);
	expect(difference(atEdge, atEdge, true)).toBeNull();
	expect(difference(cropped, cropped, true)).toBeNull();
	expect(inspect({ center: frame({ rows: [10, 32] }) }, grid).flags).toContain(
		"crowded",
	);
	expect(
		inspect({ center: frame({ rows: [10, 40] }) }, grid).flags,
	).not.toContain("crowded");
	const box = { x: 1, y: 2, width: 3, height: 10 };
	expect(closeRows(box, { ...box, x: 4 })).toBe(false);
});

it("distinguishes blank, unsupported and corrupt images without inventing a match", () => {
	const blank = frame({ rows: [] });
	expect(inspect({ center: blank }, grid)).toMatchObject({
		count: 0,
		line: null,
		reading: null,
	});
	expect(difference(blank, blank, true)).toBeNull();
	const corrupt = render();
	corrupt[3] = 0;
	expect(detectLines(corrupt, grid)).toBeNull();
	expect(detectLines(render().subarray(4), grid)).toBeNull();
	expect(detectLines(render(), { ...grid, width: 4096 })).toBeNull();
	expect(
		inspect({ center: { ptsMs: 10, detection: null } }, grid),
	).toMatchObject({ count: null, line: null });
});

it("compares contrast, blur and deformation only for aligned corresponding text", () => {
	const a = frame();
	const faint = frame({ fg: 70 });
	expect(inspect({ center: faint }, grid).flags).toContain("flat");
	expect(difference(a, faint, true)?.flags).toContain("faded");
	expect(difference(a, frame({ stretch: 1.33 }), true)?.flags).toContain(
		"wider",
	);
	expect(difference(a, frame({ stretch: 0.75 }), true)?.flags).toContain(
		"narrower",
	);
	expect(difference(a, frame({ blur: 1 }), true)?.flags).toContain("blurred");
	expect(difference(a, frame({ fg: 90 }, 1002.01), true)).toBeNull();
	expect(difference(a, faint, false)).toBeNull();
	expect(difference(a, frame({ rows: [] }), true)).toBeNull();
});

it("requires three distinct frames and matching flanks for a temporal change", () => {
	const before = frame({}, 875),
		after = frame({}, 1125);
	const center = frame({ fg: 110 });
	expect(inspect({ before, after, center }, grid).flags).toContain("flicker");
	expect(
		inspect({ before, after, center: frame({ rows: [] }) }, grid).flags,
	).toContain("gap");
	expect(inspect({ before, after, center: frame() }, grid).flags).toEqual([]);
	expect(
		inspect({ before, after: { ...after, ptsMs: 1000 }, center }, grid)
			.temporal,
	).toBeNull();
	expect(
		inspect({ before, after: frame({ left: 80 }, 1125), center }, grid)
			.temporal,
	).toBeNull();
	expect(
		inspect({ before, after, center: { ptsMs: 1000, detection: null } }, grid)
			.temporal,
	).toBeNull();
});

it("bounds mask overlap and keeps it symmetric", () => {
	fc.assert(
		fc.property(fc.uint8Array({ minLength: 1, maxLength: 1024 }), (a) => {
			const b = Uint8Array.from(a, (n) => 255 - n);
			const score = similarity(a, b);
			expect(score).toBeGreaterThanOrEqual(0);
			expect(score).toBeLessThanOrEqual(1);
			expect(score).toBe(similarity(b, a));
			expect(similarity(a, a)).toBe(a.some(Boolean) ? 1 : 0);
		}),
	);
});

it("normalizes common display width without stretching or sampling outside the canvas", () => {
	const dimension = fc.integer({ min: 160, max: 4096 });
	fc.assert(
		fc.property(
			fc.array(fc.record({ videoWidth: dimension, videoHeight: dimension }), {
				minLength: 2,
				maxLength: 2,
			}),
			(sizes) => {
				const mapped = grids(sizes, { start: 0.6, end: 1 });
				if (!mapped) return;
				expect(mapped[0]?.width).toEqual(mapped[1]?.width);
				for (const [i, g] of mapped.entries()) {
					const raw = sizes[i];
					expect(g.width).toBeLessThanOrEqual(1920);
					expect(g.height).toBeLessThanOrEqual(1080);
					expect(g.top).toBeLessThan(g.bottom);
					if (raw)
						expect(
							Math.abs(g.height - (g.width * raw.videoHeight) / raw.videoWidth),
						).toBeLessThanOrEqual(0.5);
				}
			},
		),
	);
	expect(
		grids(
			[
				{ videoWidth: 1920, videoHeight: 818 },
				{ videoWidth: 1280, videoHeight: 720 },
			],
			{ start: 0, end: 1 },
		),
	).toEqual([
		{ width: 1280, height: 545, top: 0, bottom: 545 },
		{ width: 1280, height: 720, top: 0, bottom: 720 },
	]);
});
it("maps vertical glyphs, masks, clipping and column order back to display coordinates", () => {
	const vertical = {
		width: height,
		height: grid.width + 32,
		top: 32,
		bottom: grid.width + 32,
		vertical: true,
	};
	function transpose(data: Uint8ClampedArray) {
		const target = new Uint8ClampedArray(data.length);
		for (let i = 0; i < data.length; i += 4) {
			const index =
				((i / 4) % grid.width) * height + Math.floor(i / 4 / grid.width);
			target.set(data.subarray(i, i + 4), index * 4);
		}
		return target;
	}
	const image = transpose(render({ rows: [10, 40] }));
	const d = detectLines(image, vertical);
	expect(d?.lines).toHaveLength(2);
	const first = d?.lines[0];
	expect(first).toMatchObject({
		x: 40,
		y: 68,
		width: 20,
		height: 84,
		clipped: false,
		cropped: false,
	});
	expect(d?.lines[1]?.x).toBe(10);
	expect(first?.glyphs.map((g) => g.y)).toEqual([68, 86, 104, 122, 140]);
	if (first) {
		expect(first.mask.length).toBe(20 * 84);
		expect(first.mask[0]).toBe(1);
		expect(first.mask[6 * 20]).toBe(0);
		expect(first.mask[6 * 20 + 10]).toBe(1);
	}
	const sample = { ptsMs: 100, detection: d };
	expect(difference(sample, sample, true, 1)).toMatchObject({
		score: 100,
		flags: [],
	});
	expect(inspect({ center: sample }, vertical, 1).line?.x).toBe(10);
	const clipped = detectLines(transpose(render({ rows: [60] })), vertical);
	expect(clipped?.lines[0]?.clipped).toBe(true);
	expect(
		detectLines(transpose(render({ rows: [10, 32] })), vertical)?.close,
	).toBe(true);
});

it("rejects smooth backgrounds, repeated solid badges and partial glyphs outside the frame", () => {
	const data = render({ rows: [] });
	for (let y = 0; y < height; y++)
		for (let x = 0; x < grid.width; x++) {
			data.fill(x, 4 * (y * grid.width + x), 4 * (y * grid.width + x) + 3);
		}
	expect(detectLines(data, grid)?.lines).toHaveLength(0);
	for (let y = 10; y < 30; y++)
		for (let x = 16; x < 96; x++)
			if (x % 16 < 10) {
				data.fill(235, 4 * (y * grid.width + x), 4 * (y * grid.width + x) + 3);
			}
	expect(detectLines(data, grid)?.lines).toHaveLength(0);
	expect(frame({ left: -1 }).detection?.lines[0]?.clipped).toBe(true);
	expect(frame({ left: 158 }).detection?.lines[0]?.clipped).toBe(true);
	expect(frame({ left: 80 }).detection?.lines[0]?.clipped).toBe(false);
});
