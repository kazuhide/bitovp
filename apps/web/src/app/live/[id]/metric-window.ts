import {
	isPlaybackMetric,
	type MetricKey,
	metricKeys,
} from "@/lib/run-metrics";

export type MetricAccess = {
	scope: string;
	actor: string | null;
	user: string | null;
	role: string;
	organizationId: string;
	available: boolean;
	intervalSeconds: number;
};
export type MetricView = {
	minutes: 15 | 30 | 60;
	keys: MetricKey[];
	stream?: string;
	pin?: { at: number; end: number };
};
export type Bounds = { fromMs: number; toMs: number };
export type Cursor = Bounds & {
	atMs: number;
	following: boolean;
	previewing: boolean;
	onHover: (ms: number | null) => void;
	onPick: (ms: number) => void;
	stepDisabled?: boolean;
	onStep: (step: -1 | 1) => void;
	onReset: () => void;
};

export function supportedKeys(playback: boolean, hls: boolean) {
	return metricKeys.filter((k) =>
		isPlaybackMetric(k) ? playback : k !== "hls" || hls,
	);
}
export function defaultMetrics(allowed: MetricKey[]) {
	return allowed.filter(
		(k) => k === "bit" || k === "seg" || k === "hls" || k === "rebuf",
	);
}
export function timeWindow(
	start: number,
	end: number,
	view: MetricView,
): Bounds {
	const toMs = Math.max(start + 1, Math.min(end, view.pin?.end ?? end));
	return { fromMs: Math.max(start, toMs - view.minutes * 60_000), toMs };
}
export function pinTime(
	view: MetricView,
	ms: number,
	start: number,
	end: number,
	center = false,
): MetricView {
	const at = Math.min(end, Math.max(start, ms));
	const { fromMs, toMs } = timeWindow(start, end, view);
	const width = view.minutes * 60_000;
	const right =
		center || at < fromMs || at > toMs
			? Math.min(end, Math.max(start + width, Math.round(at + width / 2)))
			: toMs;
	return { ...view, pin: { at, end: right } };
}

export function metricUrl(channelId: string, runId: string, view: MetricView) {
	const q = new URLSearchParams({
		minutes: String(view.minutes),
		metrics: view.keys.join(","),
	});
	if (view.stream) q.set("streamId", view.stream);
	if (view.pin) {
		q.set("at", String(view.pin.at));
		q.set("end", String(view.pin.end));
	}
	return `/live/${channelId}/runs/${runId}/metrics?${q}`;
}
export function parseMetricView(
	q: Record<string, string | string[] | undefined>,
): MetricView | null {
	if (
		Object.entries(q).some(
			([k, v]) =>
				!["minutes", "metrics", "streamId", "at", "end"].includes(k) ||
				typeof v !== "string",
		)
	)
		return null;
	const {
		minutes = "30",
		metrics,
		streamId,
		at,
		end,
	} = q as Record<string, string | undefined>;
	if (minutes !== "15" && minutes !== "30" && minutes !== "60") return null;
	const keys = metrics === undefined ? [] : (metrics.split(",") as MetricKey[]);
	if (
		keys.some((k) => !metricKeys.includes(k)) ||
		new Set(keys).size !== keys.length
	)
		return null;
	if (streamId !== undefined && !/^(single|\d{1,10})$/.test(streamId))
		return null;
	const view: MetricView = {
		minutes: Number(minutes) as MetricView["minutes"],
		keys,
		stream: streamId,
	};
	if (at !== undefined || end !== undefined) {
		if (
			!at ||
			!end ||
			!/^\d{1,15}(?:\.\d{1,3})?$/.test(at) ||
			!/^\d{1,15}$/.test(end) ||
			Number(at) > Number(end) ||
			Number(end) - Number(at) > view.minutes * 60_000
		)
			return null;
		view.pin = { at: Number(at), end: Number(end) };
	}
	return view;
}

export function adjacentTime(
	times: readonly number[],
	at: number,
	step: -1 | 1,
	bounds: Bounds,
) {
	const inRange = (ms: number) => ms >= bounds.fromMs && ms <= bounds.toMs;
	return step === 1
		? (times.find((ms) => ms > at && inRange(ms)) ?? bounds.toMs)
		: (times.findLast((ms) => ms < at && inRange(ms)) ?? bounds.fromMs);
}
