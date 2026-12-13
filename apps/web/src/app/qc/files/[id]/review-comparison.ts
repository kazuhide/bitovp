import type { FileQcAudioSeries } from "../file-qc-series";
import { reviewDelta } from "../review-delta";
import { type Domain, plot, type Reading } from "./review-clock";

export type Metric = "momentary" | "shortTerm" | "phase";
function samples(series: FileQcAudioSeries, metric: Metric): Reading[] {
	if (metric === "phase")
		return series.phase.map(({ atMs, correlationMilli }) => ({
			atMs,
			value: correlationMilli,
		}));
	const field =
		metric === "momentary" ? "momentaryCentiLufs" : "shortTermCentiLufs";
	return series.loudness.map((point) => ({
		atMs: point.atMs,
		value: point[field],
	}));
}

/** Compare only observed times on the output timeline. Do not rescale or
 * interpolate a shorter reference. The first largest change wins a tie. */
export function compareMeasurements(
	input: FileQcAudioSeries,
	output: FileQcAudioSeries,
	metric: Metric,
	domain: Domain,
) {
	const inside = (p: Reading) => p.atMs >= domain.from && p.atMs <= domain.to;
	const a = samples(input, metric).filter(inside);
	const b = samples(output, metric).filter(inside);
	let peak: { atMs: number; delta: number } | undefined;
	let i = 0;
	for (const row of b) {
		while (i < a.length && (a[i]?.atMs ?? Infinity) < row.atMs) i++;
		const delta = reviewDelta(a[i] ?? null, row);
		if (delta !== null && (!peak || Math.abs(delta) > Math.abs(peak.delta)))
			peak = { atMs: row.atMs, delta };
	}
	let low = metric === "phase" ? -1000 : -6000;
	let high = metric === "phase" ? 1000 : 0;
	if (metric !== "phase") {
		for (const point of [...a, ...b]) {
			if (point.value === null) continue;
			low = Math.min(low, Math.floor(point.value / 1000) * 1000);
			high = Math.max(high, Math.ceil(point.value / 1000) * 1000);
		}
	}
	const path = (rows: Reading[]) =>
		domain.to > domain.from ? plot(rows, domain, low, high) : "";
	return { a, b, peak, low, high, inputPath: path(a), outputPath: path(b) };
}
