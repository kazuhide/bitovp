import fc from "fast-check";
import { expect, it } from "vitest";
import { compareLine, sampleCue } from "./burnin-analysis";
import { difference, inspect, lineSlots, type Sample } from "./burnin-inspect";
import { closeRows, detectLines, similarity } from "./burnin-pixels";
import { grids, measureLines } from "./burnin-sampler";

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

it.each([
	10, 40,
])("retains a missing row alongside a surviving center row at y=%i", (row) => {
	const before = frame({ rows: [10, 40] }, 875);
	const after = frame({ rows: [10, 40] }, 1125);
	const center = frame({ rows: [row] });
	const moment = { before, center, after };
	const slots = lineSlots(moment, grid);
	expect(slots).toHaveLength(2);
	const survivor = row === 10 ? 0 : 1;
	expect(slots[survivor]?.index).toBe(0);
	expect(inspect(moment, grid, survivor, slots)).toMatchObject({
		count: 1,
		flags: [],
		line: { y: row + grid.top },
		temporal: { before: 210, center: 210, after: 210 },
	});
	expect(inspect(moment, grid, 1 - survivor, slots)).toMatchObject({
		count: 1,
		flags: ["gap"],
		line: null,
		reading: null,
		temporal: { before: 210, center: null, after: 210 },
	});
	expect(
		difference({ ...before, ptsMs: center.ptsMs }, center, true, survivor, 0)
			?.score,
	).toBe(100);
});

it("matches each visible row once under dropped and reordered horizontal or vertical candidates", () => {
	const line = frame().detection?.lines[0];
	if (!line) throw new Error("Expected sample line");
	const rows = [0, 1, 2, 3];
	const order = fc.shuffledSubarray(rows, { minLength: 4 });
	fc.assert(
		fc.property(
			order,
			order,
			fc.shuffledSubarray(rows),
			fc.boolean(),
			(left, right, middle, vertical) => {
				const view = { width: 240, height: 240, top: 0, bottom: 240, vertical };
				function sample(ids: number[], ptsMs: number): Sample {
					if (!line) throw new Error("Expected sample line");
					const lines = ids.map((i) => ({
						...line,
						...(vertical
							? {
									x: 160 - 32 * i,
									y: 12,
									width: line.height,
									height: line.width,
								}
							: { x: 12, y: 12 + i * 32 }),
					}));
					return { ptsMs, detection: { lines, close: false } };
				}
				const moment = {
					before: sample(left, 875),
					center: sample(middle, 1000),
					after: sample(right, 1125),
				};
				const slots = lineSlots(moment, view);
				expect(slots).toHaveLength(rows.length);
				for (const i of rows) {
					const observed = inspect(moment, view, i, slots);
					const visible = middle.includes(i);
					expect(slots[i]?.index).toBe(visible ? middle.indexOf(i) : undefined);
					expect(observed.flags).toEqual(visible ? [] : ["gap"]);
					expect(observed.line !== null).toBe(visible);
					expect(observed.count).toBe(middle.length);
				}
			},
		),
		{ numRuns: 150, seed: 6102 },
	);
});

it("retains a blurred survivor when only the input has a preceding gap", () => {
	const input = {
		grid,
		crop: null,
		moment: {
			before: frame({ rows: [10, 40] }, 875),
			center: frame({ rows: [40] }),
			after: frame({ rows: [10, 40] }, 1125),
		},
	};
	const output = {
		grid,
		crop: null,
		moment: {
			before: frame({ rows: [40], blur: 1 }, 875),
			center: frame({ rows: [40], blur: 1 }),
			after: frame({ rows: [40], blur: 1 }, 1125),
		},
	};
	const result = measureLines([input, output], true);
	expect(result.comparison).toBeNull();
	expect(result.observations[0]?.metrics.flags).toEqual(["gap"]);
	expect(result.observations[1]?.metrics.line).toBeNull();
	expect(result.observations[1]?.metrics.flags).toEqual([]);
	expect(result.otherLines).toHaveLength(1);
	expect(result.otherLines[0]?.comparison?.flags).toContain("blurred");
	expect(
		measureLines([input, output], false).otherLines[0]?.comparison,
	).toBeNull();
});

it("leaves repeated masks unmatched at unrelated or ambiguous positions", () => {
	const line = frame().detection?.lines[0];
	if (!line) throw new Error("Expected sample line");
	const capture = (...rows: number[]) => ({
		grid: { ...grid, top: 0 },
		crop: null,
		moment: {
			center: {
				ptsMs: 1000,
				detection: { lines: rows.map((y) => ({ ...line, y })), close: false },
			},
		},
	});
	const result = measureLines([capture(10, 40), capture(40, 70)], true);
	expect(
		[result, ...result.otherLines].map((row) => row.comparison?.score ?? null),
	).toEqual([null, 100, null]);
	const one = capture(40),
		two = capture(40, 41);
	for (const sides of [
		[one, two],
		[two, one],
	]) {
		const ambiguous = measureLines(sides, true);
		const rows = [ambiguous, ...ambiguous.otherLines];
		expect(rows).toHaveLength(3);
		for (const row of rows) {
			expect(row.comparison).toBeNull();
			expect(row.observations.filter((o) => o?.metrics.line)).toHaveLength(1);
		}
	}
	const missing = measureLines([null, one], true);
	expect(missing.observations[0]).toBeNull();
	expect(missing.observations[1]?.metrics.line?.y).toBe(40);
	expect(missing.comparison).toBeNull();
});

it("compares only common center rows across independent gaps, permutations and display sizes", () => {
	const line = frame().detection?.lines[0];
	if (!line) throw new Error("Expected sample line");
	const ids = [0, 1, 2, 3];
	const side = fc.record({
		flanks: fc.shuffledSubarray(ids),
		center: fc.shuffledSubarray(ids),
		scale: fc.integer({ min: 1, max: 3 }),
	});
	fc.assert(
		fc.property(side, side, fc.boolean(), (input, output, vertical) => {
			const sides = [input, output];
			const captures = sides.map(({ flanks, center, scale }, sideIndex) => {
				const sample = (rows: number[], ptsMs: number) => {
					const lines = rows.map((i) => ({
						...line,
						...(vertical
							? { x: 160 - i * 32, y: 64 * scale - 42, width: 20, height: 84 }
							: { x: 12, y: (20 + i * 32) * scale - 10 }),
						edge: 100 - sideIndex * 30,
						shade: i,
					}));
					return { ptsMs, detection: { lines, close: false } };
				};
				return {
					grid: {
						width: 240,
						height: 160 * scale,
						top: 0,
						bottom: 160 * scale,
						vertical,
					},
					crop: null,
					moment: {
						before: sample(flanks, 875),
						center: sample(center, 1000),
						after: sample(flanks, 1125),
					},
				};
			});
			const result = measureLines(captures, true, (l) => ({
				text: String(l.shade),
				score: 100,
				cueScore: null,
				assisted: false,
			}));
			const rows = [result, ...result.otherLines];
			const expected = ids.filter((i) =>
				sides.some((s) => s.center.includes(i) || s.flanks.includes(i)),
			);
			expect(rows).toHaveLength(Math.max(1, expected.length));
			for (const [index, id] of expected.entries()) {
				const row = rows[index];
				for (const [j, s] of sides.entries()) {
					const metrics = row?.observations[j]?.metrics;
					const present = s.center.includes(id);
					expect(metrics?.reading?.text ?? null).toBe(
						present ? String(id) : null,
					);
					expect(metrics?.line?.shade ?? null).toBe(present ? id : null);
					expect(metrics?.flags).toEqual(
						!present && s.flanks.includes(id) ? ["gap"] : [],
					);
				}
				expect(row?.comparison?.flags ?? null).toEqual(
					sides.every((s) => s.center.includes(id)) ? ["blurred"] : null,
				);
			}
		}),
		{ numRuns: 160, seed: 721 },
	);
});

it("does not infer missing lines from unavailable, ambiguous or replaced center evidence", () => {
	const before = frame({ rows: [10, 40] }, 875),
		after = frame({ rows: [10, 40] }, 1125);
	const center = frame({ rows: [40] });
	const missing = { ptsMs: 1000, detection: null };
	expect(lineSlots({ before, center: missing, after }, grid)).toHaveLength(0);
	expect(inspect({ before, center: missing, after }, grid).flags).toEqual([]);
	expect(
		lineSlots({ before, center, after: { ...after, ptsMs: 1000 } }, grid),
	).toHaveLength(1);
	expect(
		lineSlots({ before, center, after: frame({ rows: [40] }, 1125) }, grid),
	).toHaveLength(1);
	const changed = frame({ rows: [10, 40], stretch: 1.4 });
	expect(lineSlots({ before, center: changed, after }, grid)).toHaveLength(2);
	expect(inspect({ before, center: changed, after }, grid).temporal).toBeNull();
	const first = after.detection?.lines[0];
	if (!first || !after.detection) throw new Error("Expected two rows");
	after.detection.lines.push({ ...first });
	expect(lineSlots({ before, center, after }, grid)).toHaveLength(1);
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
