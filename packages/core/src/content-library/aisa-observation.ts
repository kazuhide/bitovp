import type { NormalizedCropRect } from "../content-editing/schema";
import { decimalParameter } from "../plan/per-title-numeric";

function exactAisaSample(start: number, end: number, offset: number) {
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		!Number.isFinite(offset) ||
		start < 0 ||
		offset < 0 ||
		start >= end
	)
		return null;
	// The provider clock is decimal. Binary addition can move an exact
	// endpoint to the previous representable number or vice versa.
	const first = start === 0 ? { n: 0n, d: 1n } : decimalParameter(start);
	const relative = offset === 0 ? { n: 0n, d: 1n } : decimalParameter(offset);
	const stop = decimalParameter(end);
	const scale = first.d >= relative.d ? first.d : relative.d;
	const sample =
		first.n * (scale / first.d) + relative.n * (scale / relative.d);
	return sample * stop.d < stop.n * scale ? { sample, scale, stop } : null;
}

/** A provider observation has a shot-relative sample time on a half-open interval. */
export function aisaSubjectSampleTime(
	start: number,
	end: number,
	offset: number,
): number | null {
	const exact = exactAisaSample(start, end, offset);
	if (!exact) return null;
	const time = Number(`${exact.sample}e-${exact.scale.toString().length - 1}`);
	return time < end ? time : null;
}

/** Ceil onto the storage clock while excluding the shot's exact endpoint. */
export function aisaSubjectSampleTimeUs(
	start: number,
	end: number,
	offset: number,
): number | null {
	const exact = exactAisaSample(start, end, offset);
	if (!exact) return null;
	const { sample, scale, stop } = exact;
	const ticks = (sample * 1_000_000n + scale - 1n) / scale;
	if (ticks * stop.d >= stop.n * 1_000_000n) return null;
	const time = Number(ticks);
	return Number.isSafeInteger(time) ? time : null;
}

/** Retain only the part known to be inside both a shot and the selected scene. */
export function aisaSceneShotWindow(
	sceneStart: number,
	sceneEnd: number,
	shotStart: number,
	shotEnd: number,
): { start: number; end: number } | null {
	const start = Math.max(sceneStart, shotStart);
	const end = Math.min(sceneEnd, shotEnd);
	return start < end ? { start, end } : null;
}

/** Provider coordinates use the order [top, left, bottom, right]. */
export function aisaBoxRect(
	box: readonly [number, number, number, number],
): NormalizedCropRect {
	const [top, left, bottom, right] = box;
	return {
		x: left / 1000,
		y: top / 1000,
		w: (right - left) / 1000,
		h: (bottom - top) / 1000,
	};
}

/** Check a demonstrated box against an editorial crop in the same frame space. */
export function aisaRectContains(
	outer: NormalizedCropRect,
	inner: NormalizedCropRect,
): boolean {
	// Normalized provider edges and crop extents can round in opposite directions.
	const epsilon = 4 * Number.EPSILON;
	return (
		inner.x >= outer.x - epsilon &&
		inner.y >= outer.y - epsilon &&
		inner.x + inner.w <= outer.x + outer.w + epsilon &&
		inner.y + inner.h <= outer.y + outer.h + epsilon
	);
}
