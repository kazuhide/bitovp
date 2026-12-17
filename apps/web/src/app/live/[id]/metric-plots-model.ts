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

// The API returns UTC timestamps with millisecond or microsecond precision.
// Parse only the standard millisecond part, then restore the provider's tail.
export function observationMs(iso: string): number {
	const tail = /\.\d{3}(\d{1,3})Z$/.exec(iso)?.[1];
	if (!tail) return Date.parse(iso);
	const whole = Date.parse(`${iso.slice(0, -1 - tail.length)}Z`);
	return whole + Number(`0.${tail}`);
}

export function plotTime(ms: number, seconds = true) {
	// Always h23, even when a browser's default would show noon or midnight as 12.
	const date = new Date(Math.floor(ms));
	const clock = date.toTimeString().slice(0, seconds ? 8 : 5);
	if (!seconds || Number.isInteger(ms)) return clock;
	const fraction = Math.round(
		(date.getMilliseconds() + ms - Math.floor(ms)) * 1000,
	);
	return `${clock}.${String(fraction).padStart(6, "0")}`;
}

function detailedTime(ms: number) {
	return Number.isInteger(ms) && ms % 1000
		? `${plotTime(ms)}.${String(ms % 1000).padStart(3, "0")}`
		: plotTime(ms);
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
export function counterStart(sample: Sample) {
	// Subtract in integral microseconds to preserve the open interval edge.
	return (
		(Math.round(sample.ms * 1000) -
			Math.round((sample.intervalMs ?? 0) * 1000)) /
		1000
	);
}
export type Samples = {
	fromMs: number;
	queriedToMs: number;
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
	playbackToMs = toMs,
): Samples {
	const { key, state } = series;
	const playback = isPlaybackMetric(key);
	const queriedToMs = playback ? Math.min(playbackToMs, toMs) : toMs;
	const points: Sample[] = [];
	if (state === "unlinked" || state === "unsupported" || state === "error") {
		return {
			fromMs,
			toMs,
			queriedToMs,
			key,
			points,
			problem: unavailable[state],
		};
	}
	for (const point of series.points) {
		const ms = observationMs(point.at);
		if (!(ms >= fromMs && ms <= toMs)) continue;
		const end = playback && point.until ? observationMs(point.until) : ms;
		if (
			playback &&
			(ms % minute !== 0 || end !== ms + minute || end > queriedToMs)
		)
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
		queriedToMs,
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
	const { points, key, fromMs, toMs, queriedToMs, problem } = model;
	if (problem && problem !== unavailable.empty) return { issue: problem };
	if (atMs < fromMs || atMs > toMs)
		return { issue: "live.metrics.plotMissing" };
	if (isPlaybackMetric(key)) {
		// Pinned times resolve to the containing half-open interval. Following uses
		// the last complete minute covered by the analytics response. The live
		// clock can cross a minute boundary before the next poll returns.
		const start = following
			? Math.floor(queriedToMs / minute) * minute - minute
			: Math.floor(atMs / minute) * minute;
		const end = start + minute;
		if (end > queriedToMs || start < fromMs)
			return {
				issue:
					following || end > queriedToMs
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
	if (key === "corrupt" && !following) {
		// Deltas belong to (previous, observed]. A discarded Poll timestamp can
		// lie inside a valid Push interval; prefer the bar actually covering it.
		const sample =
			points.find(
				(p) => p.value !== null && atMs <= p.ms && atMs > counterStart(p),
			) ?? points.find((p) => p.ms === atMs);
		return {
			sample,
			issue:
				sample?.value == null
					? (problem ?? missingLabel(sample?.reason))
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
		notes.push(
			`${detailedTime(counterStart(sample))}–${detailedTime(sample.ms)}`,
			t("live.metrics.plotPeriod", { n: sample.intervalMs / 1000 }),
		);
		return notes.join(" · ");
	}
	if (sample.ms !== atMs) {
		notes.push(
			t("live.metrics.plotObserved", { time: detailedTime(sample.ms) }),
		);
	}
	return notes.join(" · ");
}
