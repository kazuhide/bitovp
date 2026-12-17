import "server-only";
import { RUN_HEALTH_SPAN_GAP_MS } from "@bitovp/core";
import type { AppPrismaClient } from "@bitovp/db";
import {
	isPlaybackMetric,
	type MetricKey,
	type MetricPoint,
	type MetricSeries,
} from "@/lib/run-metrics";
import {
	hasRunInput,
	MAX_SERIES_POINTS,
	type MetricSamples,
	readMetricSamples,
	type SampleWindow,
} from "./run-metric-samples";
import { readRunPlaybackMetrics } from "./run-playback-metrics";

const units: Record<MetricKey, string> = {
	bit: "Mbps",
	fps: "fps",
	key: "ms",
	seg: "ms",
	corrupt: "packets",
	hls: "s",
	views: "viewers",
	rebuf: "ratio",
};

// Concurrent requests can share a DB read only after independently authorizing
// the exact same identity and binding. Nothing is retained after completion.
const pending = new Map<string, Promise<MetricSamples>>();
async function samplesFor(
	prisma: AppPrismaClient,
	scope: string,
	window: SampleWindow,
) {
	const id = JSON.stringify([
		scope,
		window.organizationId,
		window.channelId,
		window.runId,
		window.encodingId,
		window.keys,
		window.streamId,
		window.fromMs,
		window.toMs,
	]);
	const existing = pending.get(id);
	if (existing) return existing;
	const read = readMetricSamples(prisma, window);
	pending.set(id, read);
	try {
		return await read;
	} finally {
		pending.delete(id);
	}
}

function metricSeries(
	key: MetricKey,
	state: MetricSeries["state"],
	points: MetricPoint[] = [],
): MetricSeries {
	const truncated = points.length > MAX_SERIES_POINTS;
	const shown = truncated ? points.slice(-MAX_SERIES_POINTS) : points;
	return {
		key,
		state,
		unit: units[key],
		points: shown,
		truncated,
		lastObservedAt: shown.findLast((p) => p.value !== null)?.at ?? null,
		fetchedAt: new Date().toISOString(),
	};
}

// PostgreSQL observations can differ by microseconds. Date alone would
// collapse distinct provider observations onto one serialized timestamp.
function observationTime(at: number) {
	const millis = Math.floor(at);
	const iso = new Date(millis).toISOString();
	const micros = Math.round((at - millis) * 1000);
	return micros === 0
		? iso
		: `${iso.slice(0, -1)}${String(micros).padStart(3, "0")}Z`;
}

function heartbeatSeries(
	samples: MetricSamples,
	window: SampleWindow,
	ended: boolean,
) {
	const streamId =
		window.streamId ??
		(samples.streamIds.length === 1 ? samples.streamIds[0] : null);
	const groups = new Map<MetricKey, MetricPoint[]>();
	for (const { key, at, source, value, intervalMs, reason } of samples.points) {
		const points = groups.get(key) ?? [];
		points.push({
			at: observationTime(at),
			source,
			value,
			...(intervalMs !== null ? { intervalMs } : {}),
			...(reason ? { reason } : {}),
		});
		groups.set(key, points);
	}
	return window.keys.map((key) => {
		const points = groups.get(key) ?? [];
		const series = metricSeries(key, "ok", points);
		if (key === "bit" || key === "fps" || key === "key")
			series.streamId = streamId ?? null;
		if (!series.lastObservedAt) series.state = "empty";
		else if (
			!ended &&
			window.nowMs - window.toMs < 30_000 &&
			window.toMs - Date.parse(series.lastObservedAt) > RUN_HEALTH_SPAN_GAP_MS
		)
			series.state = "stale";
		else if (
			series.truncated ||
			series.points.some(
				(p, i, arr) =>
					p.value === null ||
					(i > 0 &&
						Date.parse(p.at) - Date.parse(arr[i - 1]?.at ?? p.at) >
							RUN_HEALTH_SPAN_GAP_MS),
			)
		)
			series.state = "partial";
		return series;
	});
}

type ReadOptions = {
	scope: string;
	hasHls: boolean;
	ended: boolean;
	overlaps: boolean;
	signal: AbortSignal;
};

/** Do not issue an external query until explicit stream selection is valid.
 * Missing measurements, a failed source and a DASH-only plan are distinct. */
export async function readMetricSeries(
	prisma: AppPrismaClient,
	window: SampleWindow,
	options: ReadOptions,
) {
	const { keys, streamId } = window;
	const requested = keys.filter((k) => k !== "hls" || options.hasHls);
	const heartbeat = requested.filter((k) => !isPlaybackMetric(k));
	const playback = requested.filter(isPlaybackMetric);
	const rows = new Map<MetricKey, MetricSeries>();
	const add = (series: MetricSeries[]) => {
		for (const item of series) rows.set(item.key, item);
	};
	let streamIds: string[] = [];
	if ((options.overlaps && heartbeat.length) || streamId) {
		const query = { ...window, keys: heartbeat };
		try {
			const found = options.overlaps
				? await samplesFor(prisma, options.scope, query)
				: { streamIds: [], points: [] };
			streamIds = found.streamIds;
			if (streamId && !streamIds.includes(streamId)) {
				if (!(await hasRunInput(prisma, query))) return null;
				streamIds = [...streamIds, streamId];
			}
			add(heartbeatSeries(found, query, options.ended));
		} catch (error) {
			if (streamId) throw error; // the selection could not be validated
			add(heartbeat.map((k) => metricSeries(k, "error")));
		}
	}
	if (options.overlaps && playback.length) {
		try {
			add(
				await readRunPlaybackMetrics({
					...window,
					keys: playback,
					signal: options.signal,
				}),
			);
		} catch {
			add(playback.map((k) => metricSeries(k, "error")));
		}
	}
	return {
		streamIds,
		series: keys.map(
			(key) =>
				rows.get(key) ??
				metricSeries(
					key,
					key === "hls" && !options.hasHls ? "unsupported" : "empty",
				),
		),
	};
}
