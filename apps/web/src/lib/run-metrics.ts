export const metricKeys = [
	"bit",
	"seg",
	"hls",
	"rebuf",
	"fps",
	"key",
	"corrupt",
	"views",
] as const;
export type MetricKey = (typeof metricKeys)[number];
export type MetricPoint = {
	at: string;
	value: number | null;
	source: "push" | "poll" | "analytics";
	until?: string;
	intervalMs?: number;
	reason?: string;
};
export type MetricSeries = {
	key: MetricKey;
	streamId?: string | null;
	unit: string;
	state:
		| "ok"
		| "empty"
		| "partial"
		| "stale"
		| "unlinked"
		| "unsupported"
		| "error";
	lastObservedAt: string | null;
	fetchedAt: string;
	truncated: boolean;
	points: MetricPoint[];
};
export type RunMetrics = {
	channelId: string;
	runId: string;
	status: string;
	endedAt: string | null;
	/** Current display origin, refreshed when the same run recovers. */
	windowStart?: string;
	/** Fixed display boundary for a closed run. Only endedAt records a stop time. */
	windowEnd?: string | null;
	serverNow: string;
	from: string;
	to: string;
	streamIds: string[];
	series: MetricSeries[];
};
export function isPlaybackMetric(key: MetricKey) {
	return key === "views" || key === "rebuf";
}
