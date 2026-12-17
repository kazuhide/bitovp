import { isPlaybackMetric } from "@/lib/run-metrics";
import {
	counterStart,
	displayNumber,
	maxGapMs,
	type Samples,
} from "./metric-plots-model";

export function proportion(ms: number, start: number, end: number) {
	return Math.max(0, Math.min(1, (ms - start) / Math.max(1, end - start)));
}

// Scale labels are in display units. In particular the ratio is converted to
// a percent once, in both the heading and the axis, never in the wire format.
function ceiling(model: Samples) {
	let max = 0;
	for (const p of model.points)
		if (p.value !== null)
			max = Math.max(max, displayNumber(model.key, p.value));
	if (!max) return 1;
	const power = 10 ** Math.floor(Math.log10(max));
	return Math.ceil(max / power) * power;
}

export function plotPaths(model: Samples) {
	const { fromMs, toMs, points, key } = model;
	const top = ceiling(model);
	const x = (time: number) =>
		+(proportion(time, fromMs, toMs) * 1000).toFixed(3);
	const y = (value: number) =>
		+(100 - (100 * displayNumber(key, value)) / top).toFixed(3);
	const playback = isPlaybackMetric(key);
	const histogram = playback || key === "corrupt";
	let line = "",
		area = "",
		dots = "",
		gaps = "",
		bars = "",
		zeros = "";
	let run: string[] = [];
	let start = 0;
	let counterEnd: number | undefined;
	function flush() {
		const path = `M${run.join("L")}`;
		if (run.length === 1) dots += `${path}h0`;
		if (run.length > 1) {
			line += path;
			area += `${path}V100H${start}Z`;
		}
		run = [];
	}
	// A single SVG path per layer keeps the DOM size independent of sample count.
	for (const [index, p] of points.entries()) {
		const current = x(p.ms);
		const previous = points[index - 1];
		if (!histogram && previous && p.ms - previous.ms > maxGapMs) {
			flush();
			if (previous.value !== null)
				gaps += `M${x(previous.ms)} 0H${current}V100H${x(previous.ms)}Z`;
		}
		if (key === "corrupt") {
			// Counter rows with null values have no interval of their own. Hatch
			// only uncovered time, never over an overlapping valid source.
			if (p.value === null) {
				counterEnd ??= p.ms;
				continue;
			}
			const begin = counterStart(p);
			if (counterEnd !== undefined && begin > counterEnd)
				gaps += `M${x(counterEnd)} 0H${x(begin)}V100H${x(counterEnd)}Z`;
			counterEnd = p.ms;
		}
		if (p.value === null) {
			flush();
			const left = current;
			const edge = histogram ? p.end : (points[index + 1]?.ms ?? toMs);
			gaps += `M${left} 0H${x(edge)}V100H${left}Z`;
			continue;
		}
		const height = y(p.value);
		if (histogram) {
			const left = playback ? current : x(counterStart(p));
			const right = x(p.end);
			const padding = (right - left) * 0.13;
			// A thin baseline mark distinguishes a true zero from a missing bucket.
			if (left === right) dots += `M${current} ${height}h0`;
			else if (p.value === 0)
				zeros += `M${left + padding} 100H${right - padding}`;
			else bars += `M${left + padding} 100V${height}H${right - padding}V100Z`;
		} else {
			if (!run.length) start = current;
			run.push(`${current} ${height}`);
		}
	}
	flush();
	const latest = points.at(-1);
	if (latest && counterEnd !== undefined && counterEnd < latest.ms)
		gaps += `M${x(counterEnd)} 0H${x(latest.ms)}V100H${x(counterEnd)}Z`;
	if (
		!histogram &&
		latest &&
		latest.value !== null &&
		toMs - latest.ms > maxGapMs
	) {
		const edge = x(latest.ms + maxGapMs);
		gaps += `M${edge} 0H1000V100H${edge}Z`;
	}
	return { line, area, dots, bars, zeros, gaps, top, y };
}
