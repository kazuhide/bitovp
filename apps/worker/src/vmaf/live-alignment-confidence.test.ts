import { describe, expect, it } from "vitest";
import { alignWithFallback, LOW_CONFIDENCE_THRESHOLD } from "./live-processor";
import type { FrameStats } from "./signatures";

// Known ground truth, independent of codecs and input media. Three full
// wraps ensure that the last piece of one play cannot bias the next.
const rates = [24, 25, 30000 / 1001, 30, 50, 60000 / 1001];
function pattern(frames: number): FrameStats[] {
	let seed = 871;
	return Array.from({ length: frames }, () => {
		seed = (seed * 16807) % 2147483647;
		return { yavg: 16 + (seed % 220) };
	});
}
function align(src: FrameStats[], dist: FrameStats[], segmentFrames: number) {
	return alignWithFallback(src, dist, {
		segmentFrames,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	}).alignment;
}
it("does not let an isolated luma retry overrule a complete motion match", () => {
	const n = 30;
	const correct = Array.from({ length: n }, (_, i) => ({
		yavg: 500,
		ydif:
			i === 12 ? 218 : i === 13 ? 436 : Math.round(20 + 15 * Math.sin(i * i)),
	}));
	const decoy = correct.map((_, i) => ({
		yavg: 500 + Math.sin(i * i + 2 * i) / 10,
		ydif: 1,
	}));
	const observed = decoy.map(({ yavg }, i) => ({
		yavg: i === 12 ? 64 : yavg,
		ydif: i === 12 ? 436 : Number(correct[i]?.ydif),
	}));
	const src = [...correct, ...decoy];
	const {
		alignment: r,
		signatureMode,
		signatureConflict,
	} = alignWithFallback(src, observed, {
		segmentFrames: n,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(signatureConflict).toBe(true);
	expect(signatureMode).toBe("luma");
	expect(r.segments[0]).toMatchObject({ included: false });
	expect(r.includedFrames).toBe(0);
	expect(r.segments[0]?.isolatedFrame).toBeUndefined();
});

it("withholds a checkerboard phase conflict without losing independently aligned neighbours", () => {
	function checkerboard(brighter: number[], black: boolean) {
		let inverted = false;
		const pictures = Array.from({ length: 30 }, (_, i) => {
			if ([2, 9, 14, 15, 22, 27].includes(i)) inverted = !inverted;
			const lift = Number(brighter.includes(i));
			const a = 72 + lift,
				b = 184 + lift;
			return black && i === 14
				? ([16, 16] as const)
				: inverted
					? ([b, a] as const)
					: ([a, b] as const);
		});
		return pictures.map(([a, b], i) => {
			const [x, y] = pictures[i - 1] ?? [a, b];
			return {
				yavg: 2 * (a + b),
				ydif: 2 * (Math.abs(a - x) + Math.abs(b - y)),
			};
		});
	}
	const src = checkerboard([3, 7, 20, 26], false);
	const observed = checkerboard([1, 5, 18, 24], true);
	const single = alignWithFallback(src, observed, {
		segmentFrames: 30,
		mask: src.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(single.signatureConflict).toBe(true);
	expect(single.alignment.includedFrames).toBe(0);
	const r = align(src, [...src, ...observed, ...src], 30);
	expect(r.segments.map((s) => s.included)).toEqual([true, false, true]);
	expect(r.includedFrames).toBe(60);
	expect(r.offset).toBe(0);
});

describe("independent motion evidence for a recovered luma segment", () => {
	const checkerboard = (bright: number[], black: boolean) =>
		Array.from({ length: 30 }, (_, i) => ({
			yavg: black && i === 14 ? 64 : bright.includes(i) ? 516 : 512,
			ydif: i === 10 || i === 11 ? 496 : 448,
		}));
	const source = checkerboard([3, 7, 20, 26], false);
	const observed = checkerboard([1, 5, 18, 24], true);
	const options = {
		segmentFrames: 30,
		mask: source.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	};

	it("rejects a +2 fit when only YDIF can identify the true zero offset", () => {
		const single = alignWithFallback(source, observed, options);
		expect(single.alignment.includedFrames).toBe(0);
		expect(single.signatureConflict).toBe(true);
		const r = align(source, [...source, ...observed, ...source], 30);
		expect(r.segments.map((s) => s.included)).toEqual([true, false, true]);
		expect(r.includedFrames).toBe(60);
		expect(r.offset).toBe(0);
		expect(r.drift.detected).toBe(false);
	});

	it("keeps the black first frame when adjacent motion ramps have the same correlation", () => {
		// After omitting the first difference, ring positions 0 and 1 differ
		// only by a DC level across the remaining 29 readings.
		const ring = [
			...source.map((frame, i) => ({ ...frame, ydif: 447 + i })),
			{ yavg: 512, ydif: 468 },
			{ yavg: 512, ydif: 453 },
		];
		const capture = ring.slice(0, 30).with(0, { yavg: 64, ydif: 0 });
		const r = alignWithFallback(ring, capture, {
			...options,
			mask: ring.map(() => false),
		});
		expect(r.alignment.includedFrames).toBe(30);
		expect(r.signatureConflict).toBeUndefined();
		expect(r.alignment.segments[0]).toMatchObject({
			offset: 0,
			isolatedFrame: 0,
			included: true,
		});
	});

	// Compression reduces the motion peak from 48 to 16 above baseline.
	// Flat readings are closer by absolute distance, but carry no phase.
	const extended = [
		...source,
		...Array.from({ length: 30 }, () => ({ yavg: 512, ydif: 448 })),
	];
	const extendedOptions = { ...options, mask: extended.map(() => false) };
	it("rejects a midpoint change in motion level that conceals two contrary motion matches", () => {
		const a = source.map((_, i) => ({
			yavg: 512,
			ydif: i === 5 || i === 6 ? 448 : [2, 9, 18, 21].includes(i) ? 401 : 400,
		}));
		const b = source.map(({ yavg }, i) => ({ yavg, ydif: i < 15 ? 396 : 404 }));
		const capture = b.map(({ yavg }, i) => ({
			yavg: i === 5 ? 64 : yavg,
			ydif:
				i === 0
					? 0
					: i === 5 || i === 6
						? 448
						: (a[i]?.ydif ?? 0) + (i < 15 ? -4 : 4),
		}));
		// Luma and the whole clean motion series resemble B. Each half
		// independently matches A after centering its own motion level.
		const r = alignWithFallback([...a, ...b], capture, extendedOptions);
		expect(r.alignment.includedFrames).toBe(0);
		expect(r.signatureConflict).toBe(true);
		const adjacent = align([...a, ...b], [...b, ...capture, ...b], 30);
		expect(adjacent.segments.map((segment) => segment.included)).toEqual([
			true,
			false,
			true,
		]);
		expect(adjacent.includedFrames).toBe(60);
		// With a flat second half there is no independent confirmation
		// of the first half's alternative. The unique full fit still holds.
		const single = capture.map((row, i) =>
			i < 15 ? row : { ...row, ydif: 404 },
		);
		expect(align([...a, ...b], single, 30).segments[0]).toMatchObject({
			offset: 30,
			isolatedFrame: 5,
			included: true,
		});
	});
	it.each([
		0, 2,
	])("ignores false motion peaks at an isolated defect while checking luma offset %i", (offset) => {
		const capture = extended.slice(offset, offset + 30).map((row, i) => ({
			yavg: i === 14 ? 64 : row.yavg,
			// The true YDIF signal is attenuated. The larger pair of
			// transitions *caused* by the defect alone suggests offset -4.
			ydif:
				i === 0
					? 0
					: i === 14 || i === 15
						? 448
						: i === 10 || i === 11
							? 436
							: 432,
		}));
		const result = alignWithFallback(extended, capture, extendedOptions);
		if (offset === 0) {
			expect(result.alignment.includedFrames).toBe(30);
			expect(result.alignment.segments[0]).toMatchObject({
				offset,
				isolatedFrame: 14,
			});
			expect(result.signatureConflict).toBeUndefined();
		} else {
			expect(result.alignment.includedFrames).toBe(0);
			expect(result.signatureConflict).toBe(true);
		}
	});
	const attenuated = (offset: number) =>
		observed.map((row, i) => ({
			...row,
			ydif: extended[i + offset]?.ydif === 496 ? 464 : 448,
		}));

	it("withholds a +2 fit when attenuated motion uniquely identifies offset zero", () => {
		const r = alignWithFallback(extended, attenuated(0), extendedOptions);
		expect(r.alignment.includedFrames).toBe(0);
		expect(r.signatureConflict).toBe(true);
		expect(r.alignment.segments[0]?.included).toBe(false);
	});

	it("keeps the same +2 fit when attenuated motion confirms that offset", () => {
		const r = alignWithFallback(extended, attenuated(2), extendedOptions);
		expect(r.signatureConflict).toBeUndefined();
		expect(r.alignment.includedFrames).toBe(30);
		expect(r.alignment.segments[0]).toMatchObject({
			offset: 2,
			isolatedFrame: 14,
			included: true,
		});
	});

	it("keeps the isolated picture when motion agrees or is flat", () => {
		const shifted = observed.map((row, i) => ({
			...row,
			ydif: source[(i + 2) % source.length]?.ydif,
		}));
		for (const output of [
			shifted,
			observed.map((row) => ({ ...row, ydif: 448 })),
		]) {
			const r = alignWithFallback(source, output, options);
			expect(r.signatureConflict).toBeUndefined();
			expect(r.alignment.segments[0]).toMatchObject({
				offset: 2,
				isolatedFrame: 14,
				included: true,
			});
		}
	});

	it("ignores motion across a clipped start and preserves absolute offsets", () => {
		const prefix = source.slice(0, 7);
		const output = observed.map((row, i) => ({
			...row,
			ydif: i === 0 ? 960 : row.ydif,
		}));
		const clipped = {
			...options,
			activeRange: { start: 7, end: 37 },
			boundaries: [],
		};
		const r = alignWithFallback(source, [...prefix, ...output], clipped);
		expect(r.signatureConflict).toBe(true);
		expect(r.alignment.includedFrames).toBe(0);
		const shifted = output.map((row, i) => ({
			...row,
			ydif: i ? source[(i + 2) % source.length]?.ydif : row.ydif,
		}));
		const consistent = alignWithFallback(
			source,
			[...prefix, ...shifted],
			clipped,
		);
		expect(consistent.signatureConflict).toBeUndefined();
		expect(consistent.alignment.segments[1]).toMatchObject({
			offset: 25,
			isolatedFrame: 21,
			included: true,
		});
	});

	it("does not reject a fit on a repeating motion pattern with no unique phase", () => {
		const repeatMotion = (frames: FrameStats[]) =>
			frames.map((frame, i) => ({
				...frame,
				ydif: frames[i % 15]?.ydif,
			}));
		const r = alignWithFallback(
			repeatMotion(source),
			repeatMotion(observed),
			options,
		);
		expect(r.signatureConflict).toBeUndefined();
		expect(r.alignment.includedFrames).toBe(30);
	});
});

describe.each(rates)("Live signature controls at %d fps", (fps) => {
	const n = Math.round(fps);
	const src = pattern(4 * n);
	function capture(offset: number) {
		return Array.from(
			{ length: src.length * 3 },
			(_, i) => src[(i + offset) % src.length] as FrameStats,
		);
	}
	it("recovers an injected one-frame shift on every segment across three plays", () => {
		for (const offset of [0, 1]) {
			const result = align(src, capture(offset), n);
			expect(result.includedSegments).toBe(12);
			expect(result.segments.every((s) => s.offset === offset)).toBe(true);
			expect(result.drift.detected).toBe(false);
		}
	});
	it("abstains for solid black, a frozen segment, and indistinguishable source phases", () => {
		const black = src.map(() => ({ yavg: 16 }));
		expect(align(black, black, n).includedSegments).toBe(0);
		const freeze = capture(0).fill({ yavg: 60 }, n, 2 * n);
		const result = align(src, freeze, n);
		expect(result.includedSegments).toBe(11);
		expect(result.segments[1]?.included).toBe(false);
		expect(align([...src, ...src], capture(0), n).includedSegments).toBe(0);
	});
	it("does not assert a majority when the source shifts halfway through", () => {
		const mid = (src.length * 3) / 2;
		const switched = [...capture(0).slice(0, mid), ...capture(n).slice(mid)];
		const result = align(src, switched, n);
		expect(result.agreeingSegments * 2).toBeLessThanOrEqual(
			result.includedSegments,
		);
		expect(result.drift.detected).toBe(true);
	});
});

describe("direct evidence next to a recovered first picture", () => {
	function fit(second: "conflict" | "flat" | "drift") {
		// The edge=0 case from align.isolated.test.ts. Offsets 60 and 120
		// each resemble the damaged half on only one of the two signals.
		let seed = 7753;
		const samples = Array.from({ length: 360 }, () => {
			seed = (seed * 16807) % 2147483647;
			return 82 + (seed % 1500) / 1000;
		});
		const luma = samples.slice(0, 180);
		const motion = samples.slice(180);
		const first = luma.slice(0, 60);
		for (let i = 0; i < 30; i++) {
			const noise = i % 2 === 0 ? 0.075 : -0.075;
			first[i] = (luma[i] as number) + noise;
			luma[i + 60] = (luma[i] as number) - noise / 5;
			motion[i + 120] = (motion[i] as number) - noise / 5;
		}
		first[0] = 16;
		const source = luma.map((yavg, i) => ({
			yavg,
			ydif: 100 - (motion[i] as number) / 2,
		}));
		const capture = source.slice(0, 120).map((_, i) => {
			const yavg =
				i < 60
					? (first[i] as number)
					: second === "flat"
						? 82.75
						: (luma[i + 2] as number);
			// YAVG + 2 * YDIF is exactly the chosen reference sample even
			// when the second segment's luma is flat or matches another phase.
			const offset = i >= 60 && second === "drift" ? 2 : 0;
			const reference = source[i + offset] as (typeof source)[number];
			return {
				yavg,
				ydif: reference.ydif + (reference.yavg - yavg) / 2,
			};
		});
		return alignWithFallback(source, capture, {
			segmentFrames: 60,
			mask: source.map(() => false),
			includeThreshold: LOW_CONFIDENCE_THRESHOLD,
		});
	}

	it("withholds only the second segment when luma matches +2 and enriched matches zero", () => {
		const { alignment, signatureConflict } = fit("conflict");
		expect(signatureConflict).toBe(true);
		expect(alignment.includedFrames).toBe(60);
		expect(alignment.segments).toMatchObject([
			{ included: true, offset: 0, isolatedFrame: 0 },
			{ included: false },
		]);
		expect(alignment.drift.detected).toBe(false);
	});

	it("keeps the second segment when flat luma leaves an exact enriched match at zero", () => {
		const { alignment, signatureConflict } = fit("flat");
		expect(signatureConflict).toBeUndefined();
		expect(alignment.includedFrames).toBe(120);
		expect(alignment.segments).toMatchObject([
			{ included: true, offset: 0, isolatedFrame: 0 },
			{ included: true, offset: 0 },
		]);
		expect(alignment.drift.detected).toBe(false);
	});

	it("retains the recovered first picture and the two-frame drift when both signals agree on +2", () => {
		const { alignment, signatureConflict } = fit("drift");
		expect(signatureConflict).toBeUndefined();
		expect(alignment.includedFrames).toBe(120);
		expect(alignment.segments).toMatchObject([
			{ included: true, offset: 0, isolatedFrame: 0 },
			{ included: true, offset: 2 },
		]);
		expect(alignment.drift).toMatchObject({
			detected: true,
			maxDriftFrames: 2,
		});
	});
});

it("does not let the transition out of a damaged last picture align its neighbour", () => {
	let seed = 7753;
	function sample() {
		seed = (seed * 16807) % 2147483647;
		return 82 + (seed % 1500) / 1000;
	}
	const scene = () =>
		Array.from({ length: 60 }, () => ({ yavg: sample(), ydif: sample() - 79 }));
	const first = scene();
	const next = scene();
	// The first difference after the black picture could make either a
	// freeze or the genuine next scene appear to match this decoy.
	const flat = Array.from({ length: 60 }, (_, i) => ({
		yavg: 82,
		ydif: i ? 0 : 66,
	}));
	const flatMotion = scene().map((s) => ({ ...s, yavg: 82 }));
	const source = [...first, ...next, ...flat, ...flatMotion];
	const fit = (following: FrameStats[]) =>
		align(
			source,
			[...first.with(59, { yavg: 16, ydif: 66 }), ...following],
			60,
		);
	const frozen = fit(flat);
	expect(frozen.includedFrames).toBe(60);
	expect(frozen.segments[0]).toMatchObject({ isolatedFrame: 59, offset: 0 });
	expect(frozen.segments[1]?.included).toBe(false);
	// A short intervening segment is too small to diagnose on its own.
	// Its last picture must not supply a phase to the freeze either.
	const short = alignWithFallback(
		source,
		[...first.with(0, { yavg: 16, ydif: 0 }), { yavg: 16, ydif: 66 }, ...flat],
		{
			segmentFrames: 60,
			boundaries: [60, 61],
			mask: source.map(() => false),
			includeThreshold: LOW_CONFIDENCE_THRESHOLD,
		},
	);
	expect(short.alignment.segments.map((s) => s.included)).toEqual([
		true,
		false,
		false,
	]);
	expect(short.alignment.segments[0]?.isolatedFrame).toBe(0);
	const moving = fit(next.map((s, i) => (i ? s : { ...s, ydif: 66 })));
	expect(moving.includedFrames).toBe(120);
	expect(moving.drift.detected).toBe(false);
	const independent = fit(
		flatMotion.map((s, i) => (i ? s : { ...s, ydif: 66 })),
	);
	expect(independent.includedFrames).toBe(120);
	expect(independent.segments[1]).toMatchObject({
		included: true,
		offset: 120,
		comparableFrames: 60,
	});
});

it.each([
	0, 5,
])("ignores an unknown initial difference at retained frame %i", (start) => {
	const flat = Array.from({ length: 30 }, () => ({ yavg: 512, ydif: 224 }));
	const scene = flat.map((_, i) => ({
		yavg: [3, 8, 18, 26].includes(i) ? 516 : 512,
		ydif: i === 15 ? 448 : 224,
	}));
	const decoy = flat.with(0, { yavg: 512, ydif: 0 });
	const source = [...flat, ...scene, ...decoy];
	const observed = scene.with(14, { yavg: 64, ydif: 448 });
	// The first decoded difference is zero. After clipping, the previous
	// picture is outside the epoch and that difference may be anything.
	const leading = start ? flat.with(0, { yavg: 512, ydif: 901 }) : decoy;
	const prefix = scene.slice(0, start);
	const opts = {
		segmentFrames: 30,
		mask: source.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	};
	const { alignment } = alignWithFallback(
		source,
		[...prefix, ...leading, ...observed],
		{
			...opts,
			activeRange: { start, end: start + 60 },
			boundaries: [start + 30],
		},
	);
	expect(alignment.includedFrames).toBe(30);
	expect(alignment.segments.at(-2)?.included).toBe(false);
	expect(alignment.segments.at(-1)).toMatchObject({
		isolatedFrame: start + 44,
		offset: (90 - start) % 90,
		included: true,
	});
	expect(alignment.drift.detected).toBe(false);
	const alone = alignWithFallback(source, [...prefix, ...leading], {
		...opts,
		activeRange: { start, end: start + 30 },
	});
	expect(alone.alignment.includedFrames).toBe(0);
});

it("does not place a freeze using only the transition out of a black first picture", () => {
	const source = Array.from({ length: 60 }, (_, i) => ({
		yavg: 120,
		ydif: i === 10 || i === 11 ? 104 : 0,
	}));
	const capture = source
		.slice(20, 50)
		.with(0, { yavg: 16, ydif: 0 })
		.with(1, { yavg: 120, ydif: 104 });
	expect(align(source, capture, 30).includedFrames).toBe(0);
	const end = source.slice(20, 50).with(29, { yavg: 16, ydif: 104 });
	expect(align(source, end, 30).includedFrames).toBe(0);
});

it("keeps the original sample floor when the first difference is excluded", () => {
	const source = Array.from({ length: 50 }, (_, i) => ({
		yavg: 120,
		ydif: [19, 20, 44, 45].includes(i) ? 104 : 0,
	}));
	const capture = source
		.slice(25)
		.map((s, i) => (i === 17 || i === 18 ? { ...s, ydif: 1 } : s));
	const result = alignWithFallback(source, capture, {
		segmentFrames: 25,
		mask: source.map((_, i) => i < 19),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(result.alignment.segments[0]).toMatchObject({
		offset: 25,
		included: true,
		comparableFrames: 25,
	});
});

it("preserves a direct luma match and drift when a weak window needs no isolated retry", () => {
	const y = new Map([
		[10, 130],
		[15, 110],
		[29, 16],
		[45, 150],
	]);
	const motion = new Map([
		[10, 35],
		[15, 45],
		[29, 104],
		[30, 104],
	]);
	const source = Array.from({ length: 60 }, (_, i) => ({
		yavg: y.get(i) ?? 120,
		ydif: motion.get(i) ?? 40,
	}));
	const capture = [
		...source.slice(0, 30),
		...source.slice(32),
		...source.slice(0, 2),
	].map((frame, i) => ({
		yavg: i === 31 ? 121 : frame.yavg,
		ydif: motion.get(i) ?? 40,
	}));
	// Both fits identify zero for the first segment. Its enriched
	// signature would be flat without the final transition.
	const result = align(source, capture, 30);
	expect(result.includedFrames).toBe(60);
	expect(result.segments.map((s) => s.offset)).toEqual([0, 2]);
	expect(result.segments.every((s) => s.isolatedFrame === undefined)).toBe(
		true,
	);
	expect(result.confidence).toBeLessThan(LOW_CONFIDENCE_THRESHOLD);
	expect(result.agreeingSegments).toBe(1);
	expect(result.drift.maxDriftFrames).toBe(2);
	// A single shifted spike now favours -1 in the enriched fit.
	// No interior sample corroborates it, so it cannot veto luma.
	const shifted = source.with(28, { yavg: 120, ydif: 52 });
	const oneSpike = align(shifted, capture, 30);
	expect(oneSpike.includedFrames).toBe(60);
	expect(oneSpike.segments.map((s) => s.offset)).toEqual([0, 2]);
	expect(oneSpike.drift.maxDriftFrames).toBe(2);
	// If both contradictory phases rely entirely on the last picture,
	// the direct luma fit does not have independent support either.
	const flatInterior = (rows: FrameStats[]) =>
		rows.map((s, i) => (i === 10 || i === 15 ? { yavg: 120, ydif: 40 } : s));
	const undecidable = align(flatInterior(shifted), flatInterior(capture), 30);
	expect(undecidable.segments.map((s) => s.included)).toEqual([false, true]);
	// Independent changes within the segment really do contradict
	// luma. Removing the last transition still gives offset -1.
	const recorded = capture.slice();
	for (const i of [4, 8, 20, 24]) {
		shifted[i - 1] = { yavg: 120, ydif: 44 };
		recorded[i] = { yavg: 120, ydif: 44 };
	}
	const conflict = alignWithFallback(shifted, recorded, {
		segmentFrames: 30,
		mask: shifted.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(conflict.signatureConflict).toBe(true);
	expect(conflict.alignment.segments.map((s) => s.included)).toEqual([
		false,
		true,
	]);
});

it("withholds a boundary conflict when the interior fits exchange their winning offsets", () => {
	const source = Array.from({ length: 60 }, () => ({ yavg: 120, ydif: 40 }));
	source[5] = { yavg: 120, ydif: 41 };
	source[8] = { yavg: 120, ydif: 39 };
	source[29] = { yavg: 80, ydif: 60 };
	source[40] = { yavg: 122, ydif: 39 };
	source[45] = { yavg: 118, ydif: 41 };
	source[59] = { yavg: 120, ydif: 64 };
	const capture = [...source.slice(30), ...source.slice(0, 30)];
	capture[5] = { yavg: 120, ydif: 41 };
	capture[8] = { yavg: 120, ydif: 39 };
	capture[29] = { yavg: 80, ydif: 84 };
	// The final picture favours luma 0 and enriched 30. Without it,
	// interior luma selects 30 and interior motion favours 0.
	const { alignment, signatureConflict } = alignWithFallback(source, capture, {
		segmentFrames: 30,
		mask: source.map(() => false),
		includeThreshold: LOW_CONFIDENCE_THRESHOLD,
	});
	expect(signatureConflict).toBe(true);
	expect(alignment.includedFrames).toBe(30);
	expect(alignment.segments).toMatchObject([
		{ included: false },
		{ included: true, offset: 30 },
	]);
	expect(alignment.drift.detected).toBe(false);
});
