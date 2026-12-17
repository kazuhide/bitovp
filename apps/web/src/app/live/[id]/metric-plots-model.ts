import type { Translator } from "@/lib/i18n/context";
import type { Locale, MessageKey } from "@/lib/i18n/runtime";
import {
	isPlaybackMetric,
	type MetricKey,
	type MetricSeries,
} from "@/lib/run-metrics";

const digits = {
	bit: 2,
	seg: 0,
	hls: 1,
	rebuf: 2,
	fps: 2,
	key: 0,
	corrupt: 0,
	views: 0,
} as const;
const units = {
	bit: "Mbps",
	seg: "ms",
	rebuf: "%",
	fps: "fps",
	key: "ms",
} as const;
export function metricUnit(key: MetricKey, t: Translator) {
	switch (key) {
		case "hls":
			return t("live.metrics.plotSeconds");
		case "corrupt":
			return t("live.metrics.plotPackets");
		case "views":
			return t("live.metrics.plotViewers");
		default:
			return units[key];
	}
}

export function displayNumber(key: MetricKey, value: number) {
	return key === "rebuf" ? value * 100 : value;
}
export function formatMetricValue(
	key: MetricKey,
	value: number,
	locale: Locale,
) {
	return displayNumber(key, value).toLocaleString(locale, {
		minimumFractionDigits: digits[key],
		maximumFractionDigits: digits[key],
	});
}

export function plotTime(ms: number, seconds = true) {
	// Always h23, even when a browser's default would show noon or midnight as 12.
	return new Date(ms).toTimeString().slice(0, seconds ? 8 : 5);
}

export const maxGapMs = 90_000;
const minute = 60_000;
const unavailable = {
	empty: "live.metrics.plotEmpty",
	error: "live.metrics.plotError",
	unsupported: "live.metrics.plotUnsupported",
	unlinked: "live.metrics.plotUnlinked",
} as const;
export type Sample = {
	ms: number;
	end: number;
	value: number | null;
	intervalMs?: number;
	reason?: string;
	source: string;
};
export type Samples = {
	fromMs: number;
	toMs: number;
	key: MetricKey;
	points: Sample[];
	problem?: MessageKey;
};

// The API orders each series and returns a unique observation per instant.
// Keep the range guard here, too. Playback and heartbeat refresh independently.
export function samples(
	series: MetricSeries,
	fromMs: number,
	toMs: number,
): Samples {
	const { key, state } = series;
	const points: Sample[] = [];
	if (state === "unlinked" || state === "unsupported" || state === "error") {
		return { fromMs, toMs, key, points, problem: unavailable[state] };
	}
	for (const point of series.points) {
		const ms = Date.parse(point.at);
		if (!(ms >= fromMs && ms <= toMs)) continue;
		const playback = isPlaybackMetric(key);
		const end = playback && point.until ? Date.parse(point.until) : ms;
		if (playback && (ms % minute !== 0 || end !== ms + minute || end > toMs))
			continue;
		points.push({
			ms,
			end,
			value: Number.isFinite(point.value) ? point.value : null,
			intervalMs: point.intervalMs,
			source: point.source,
			reason: point.reason,
		});
	}
	return {
		fromMs,
		toMs,
		key,
		points,
		problem:
			state === "empty" && !points.length ? unavailable.empty : undefined,
	};
}

function missingLabel(reason?: string) {
	switch (reason) {
		case "reset":
			return "live.metrics.plotReset";
		case "baseline":
			return "live.metrics.plotBaseline";
		case "overlap":
			return "live.metrics.plotOverlap";
		default:
			return "live.metrics.plotMissing";
	}
}

export type Reading = {
	sample?: Sample;
	issue?: MessageKey;
	bucket?: { start: number; end: number };
};

export function readMetric(
	model: Samples,
	atMs: number,
	following: boolean,
): Reading {
	const { points, key, fromMs, toMs, problem } = model;
	if (problem && problem !== unavailable.empty) return { issue: problem };
	if (atMs < fromMs || atMs > toMs)
		return { issue: "live.metrics.plotMissing" };
	if (isPlaybackMetric(key)) {
		// Pinned times resolve to the containing half-open interval. Following uses
		// the most recent *complete* minute, even if its value is missing.
		const start = following
			? Math.floor(toMs / minute) * minute - minute
			: Math.floor(atMs / minute) * minute;
		const end = start + minute;
		if (end > toMs || start < fromMs)
			return {
				issue:
					following || end > toMs
						? "live.metrics.plotPending"
						: "live.metrics.plotMissing",
			};
		const sample = points.find((p) => p.ms === start);
		return {
			sample,
			bucket: { start, end },
			issue:
				sample?.value == null
					? (problem ?? "live.metrics.plotMissing")
					: undefined,
		};
	}
	let left = 0;
	let right = points.length;
	while (left < right) {
		const middle = (left + right) >>> 1;
		if ((points[middle]?.ms ?? Number.POSITIVE_INFINITY) <= atMs)
			left = middle + 1;
		else right = middle;
	}
	const sample = points[left - 1];
	const next = points[left];
	if (
		!sample ||
		(atMs !== sample.ms && (next?.ms ?? atMs) - sample.ms > maxGapMs)
	) {
		return { issue: problem ?? "live.metrics.plotMissing" };
	}
	return {
		sample,
		issue: sample.value === null ? missingLabel(sample.reason) : undefined,
	};
}

export function sampleNote(
	series: MetricSeries,
	reading: Reading,
	atMs: number,
	t: Translator,
) {
	const { bucket, sample } = reading;
	if (bucket)
		return [
			`${plotTime(bucket.start, false)}–${plotTime(bucket.end, false)}`,
			t(
				series.key === "views"
					? "live.metrics.plotMaximum"
					: "live.metrics.plotAverage",
			),
		].join(" ");
	if (!sample) return "";
	const notes: string[] = [];
	const stream = series.streamId;
	if (stream)
		notes.push(
			stream === "single"
				? t("live.metrics.plotSingle")
				: t("live.metrics.plotStream", { id: stream }),
		);
	if (series.key === "seg" || series.key === "key")
		notes.push(t("live.metrics.plotAverage"));
	if (series.key === "corrupt" && sample.intervalMs && sample.value !== null) {
		notes.push(t("live.metrics.plotPeriod", { n: sample.intervalMs / 1000 }));
	}
	if (sample.ms !== atMs) {
		const millis =
			Math.floor(sample.ms / 1000) === Math.floor(atMs / 1000)
				? `.${String(sample.ms % 1000).padStart(3, "0")}`
				: "";
		notes.push(
			t("live.metrics.plotObserved", { time: plotTime(sample.ms) + millis }),
		);
	}
	return notes.join(" · ");
}
