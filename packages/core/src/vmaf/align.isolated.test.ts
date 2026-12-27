import { describe, expect, it } from "vitest";
import { alignLoopedSegments } from "./align";

const signal = (n: number) => {
	let seed = 7753;
	return Array.from({ length: n }, () => {
		seed = (seed * 16807) % 2147483647;
		return 82 + (seed % 1500) / 1000;
	});
};
function match(src: number[], out: number[], mask?: boolean[]) {
	return alignLoopedSegments(src, out, {
		segmentFrames: out.length,
		mask,
		recoverIsolatedFrame: true,
	});
}

describe("Live alignment under isolated corruption", () => {
	it.each([
		24, 25, 30, 50, 60, 120,
	])("rejects a constant %i-frame decimal plateau even when it occurs only once", (n) => {
		const frozen = Array(n).fill(83.117);
		const src = [...signal(n), ...frozen, ...signal(n)];
		for (const mask of [undefined, src.map(() => false)]) {
			expect(match(src, frozen, mask).includedSegments).toBe(0);
		}
	});
	it("does not mistake a single damaged picture for a phase change, even at a segment edge", () => {
		for (const n of [24, 25, 30, 50, 60, 120]) {
			const src = signal(3 * n);
			const offset = src.length - 7;
			for (const at of [0, 1, Math.floor(n / 2), n - 1]) {
				const out = Array.from({ length: n }, (_, i) =>
					i === at
						? at % 2
							? 235
							: 16
						: (src[(i + offset) % src.length] as number) +
							0.042 +
							(i % 3) * 0.001,
				);
				const before = out.slice();
				const result = match(
					src,
					out,
					src.map(() => false),
				);
				expect(result.segments[0]).toMatchObject({
					offset,
					included: true,
					isolatedFrame: at,
					comparableFrames: n,
				});
				expect(result.includedFrames).toBe(n);
				expect(out).toEqual(before);
			}
		}
	});
	it("rejects ambiguous signals, repeated bursts and a switch across the damaged picture", () => {
		const src = signal(240);
		const out = src.slice(0, 60);
		out[30] = 16;
		expect(match([...src, ...src], out).includedSegments).toBe(0);
		const burst = out.slice();
		burst[31] = 16;
		expect(match(src, burst).includedSegments).toBe(0);
		const switched = out.slice(0, 31).concat(src.slice(180, 209));
		expect(match(src, switched).includedSegments).toBe(0);
		const plateau = Array(60).fill(83.117);
		expect(
			match([...src, ...plateau], plateau.with(0, 16)).includedSegments,
		).toBe(0);
		expect(
			match(
				src,
				out,
				src.map((_, i) => i === 5),
			).includedSegments,
		).toBe(0);
		expect(match(src, out.slice(20, 39)).includedSegments).toBe(0);
	});
	it("requires the offset to be unique even one frame away in each half", () => {
		const ramp = Array.from({ length: 62 }, (_, i) => 128 + i / 64);
		const src = ramp.concat(signal(120));
		expect(match(src, ramp.slice(0, 60).with(43, 0)).includedSegments).toBe(0);
	});
	it("requires independent motion proof for noisy halves at the same luma phase", () => {
		const src = signal(180);
		const offset = 33;
		const out = src
			.slice(offset, offset + 60)
			.map((v, i) => (i === 1 ? 16 : i < 30 ? v + (i % 2 ? 0.45 : -0.45) : v));
		const source = signal(310).slice(130);
		const motion = source.slice(offset, offset + 60);
		// The first difference crosses a cut. Both differences touching
		// the black picture carry no information about the retained scene.
		motion[0] = 850;
		motion[1] = 900;
		motion[2] = 940;
		const segment = (distorted: number[]) =>
			alignLoopedSegments(src, out, {
				segmentFrames: 60,
				recoverIsolatedFrame: true,
				isolatedMotion: { source, distorted },
			}).segments[0];
		expect(match(src, out).includedSegments).toBe(0);
		expect(segment(motion)).toMatchObject({
			offset,
			isolatedFrame: 1,
			included: true,
		});
		expect(segment(motion.map(() => 33))?.included).toBe(false);
		expect(
			segment(motion.slice(0, 30).concat(source.slice(100, 130)))?.included,
		).toBe(false);
		expect(segment(motion.with(19, Number.NaN))?.included).toBe(false);
		// Excluded epochs and transitions touching a discarded picture
		// cannot disable independent support inside the verified window.
		const clipped = alignLoopedSegments(src, [...out, 123], {
			segmentFrames: 60,
			activeRange: { start: 0, end: 60 },
			recoverIsolatedFrame: true,
			isolatedMotion: { source, distorted: [...motion, Number.NaN] },
		});
		expect(clipped.segments[0]).toEqual(segment(motion));
		expect(clipped.segments[1]?.included).toBe(false);
		for (const index of [0, 1, 2])
			expect(segment(motion.with(index, Number.NaN))).toEqual(segment(motion));
	});
	it("does not explain away a second change by independently centering each half", () => {
		const src = signal(150);
		const out = src
			.slice(0, 60)
			.map((v, i) => (i === 0 ? 16 : i >= 30 ? v + 8 : v));
		expect(match(src, out).includedSegments).toBe(0);
	});
	it("keeps the original frame coordinates inside the measured interval", () => {
		const src = signal(245);
		const out = src.slice(18, 138).with(65, 16);
		const r = alignLoopedSegments(src, out, {
			segmentFrames: 30,
			activeRange: { start: 5, end: 95 },
			boundaries: [35, 65],
			recoverIsolatedFrame: true,
		});
		expect(r.segments.map((s) => s.included)).toEqual([
			false,
			true,
			true,
			true,
			false,
		]);
		expect(r.segments[3]).toMatchObject({ offset: 18, isolatedFrame: 65 });
	});
});
