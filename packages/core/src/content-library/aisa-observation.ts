import type { NormalizedCropRect } from "../content-editing/schema";

/** A provider observation has a shot-relative sample time on a half-open interval. */
export function aisaSubjectSampleTime(
	start: number,
	end: number,
	offset: number,
): number | null {
	const time = start + offset;
	return Number.isFinite(start) &&
		Number.isFinite(end) &&
		Number.isFinite(offset) &&
		start >= 0 &&
		offset >= 0 &&
		time < end
		? time
		: null;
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
