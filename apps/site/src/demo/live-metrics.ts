import {
	isPlaybackMetric,
	type MetricKey,
	type MetricSeries,
	metricKeys,
	type RunMetrics,
} from "@/lib/run-metrics";
import type { DemoRecord } from "./fixtures";

const units: Record<MetricKey, string> = {
	bit: "Mbps",
	fps: "fps",
	seg: "ms",
	hls: "s",
	key: "ms",
	corrupt: "packets",
	views: "viewers",
	rebuf: "ratio",
};
export const metricScope = "demo-live";
const scopeHeader = "x-bitovp-metrics-scope";
const iso = (ms: number) => new Date(ms).toISOString();
function sample(key: MetricKey, time: number) {
	const wave = Math.sin(time / 78000);
	switch (key) {
		case "bit":
			return 5.8 + wave * 0.12;
		case "fps":
			return 30;
		case "seg":
			return Math.round(2000 + wave * 35);
		case "key":
			return 2000;
		case "hls":
			return 2 + wave * 0.1;
		case "corrupt":
			return 0;
		case "views":
			return Math.round(184 + 35 * wave);
		case "rebuf":
			return 0.003 + 0.001 * wave;
	}
}
export function demoMetricResponse(
	request: Request,
	url: URL,
	row: DemoRecord,
	time: number,
) {
	const input = request.headers.get(scopeHeader);
	if (input !== null && input !== metricScope)
		return new Response(null, { status: 409 });
	const run = row.currentRun as DemoRecord;
	const windowStart = String(run.runningSince ?? run.createdAt);
	const windowEnd = run.endedAt ? String(run.endedAt) : null;
	const status = String(run.status);
	const headers = {
		[scopeHeader]: metricScope,
		"x-bitovp-run-status": status,
		"x-bitovp-run-window-start": windowStart,
		...(windowEnd ? { "x-bitovp-run-window-end": windowEnd } : {}),
		"cache-control": "no-store",
	};
	if (request.method === "HEAD") return new Response(null, { headers });
	const query = url.searchParams;
	const from = Date.parse(query.get("from") ?? "");
	const to = Date.parse(query.get("to") ?? "");
	const keys = (query.get("metrics") ?? "").split(",") as MetricKey[];
	if (
		!Number.isFinite(to - from) ||
		to <= from ||
		to - from > 3600000 ||
		new Set(keys).size !== keys.length ||
		keys.some((k) => !metricKeys.includes(k))
	)
		return Response.json(
			{ error: "Invalid measurement range." },
			{ status: 400, headers },
		);
	const start = Math.max(from, Date.parse(windowStart));
	const end = Math.min(to, windowEnd ? Date.parse(windowEnd) : time);
	const hasHls = (row.stepLog as DemoRecord[]).some(
		(step) => step.kind === "CREATE_MANIFEST_HLS",
	);
	const streamId = query.get("streamId");
	const series = keys.map((key): MetricSeries => {
		const video = ["bit", "fps", "key"].includes(key);
		const supported =
			(key !== "hls" || hasHls) &&
			(!video || !streamId || streamId === "0" || streamId === "single");
		const playback = isPlaybackMetric(key);
		const interval = playback ? 60000 : 20000;
		const points: MetricSeries["points"] = [];
		// Align buckets to UTC so overlapping queries reproduce the same data.
		if (supported)
			for (
				let at = Math.ceil(start / interval) * interval;
				at <= end;
				at += interval
			) {
				const observation = {
					at: iso(at),
					source: playback ? ("analytics" as const) : ("push" as const),
					value: sample(key, at),
					intervalMs: interval,
				};
				if (playback && at + interval > end) continue;
				points.push(
					playback
						? { ...observation, until: iso(at + interval) }
						: observation,
				);
			}
		return {
			key,
			unit: units[key],
			state: !supported ? "unsupported" : points.length ? "ok" : "empty",
			...(video ? { streamId: streamId ?? "0" } : {}),
			points,
			lastObservedAt: points.at(-1)?.at ?? null,
			fetchedAt: iso(time),
			truncated: false,
		};
	});
	return Response.json(
		{
			channelId: String(row.id),
			runId: String(run.id),
			status,
			windowStart,
			windowEnd,
			endedAt: windowEnd,
			serverNow: iso(time),
			from: iso(from),
			to: iso(to),
			streamIds: ["0"],
			series,
		} satisfies RunMetrics,
		{ headers },
	);
}
