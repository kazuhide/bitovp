"use client";

import { ChevronDown, ChevronRight, Columns2 } from "lucide-react";
import {
	type ComponentProps,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useState,
} from "react";
import { useT } from "@/lib/i18n/context";
import {
	actionClass,
	MetricLegend,
	MetricPicker,
	OpenMetrics,
	RangeControl,
	TimeControls,
} from "./metric-controls";
import { MetricPlots } from "./metric-plots";
import { observationMs, plotTime } from "./metric-plots-model";
import { MetricSplit } from "./metric-split";
import {
	adjacentTime,
	type Cursor,
	defaultMetrics,
	type MetricAccess,
	type MetricView,
	metricUrl,
	pinTime,
	supportedKeys,
	timeWindow,
} from "./metric-window";
import { RunTimelineChart } from "./run-timeline-chart";
import { useMetricFeed } from "./use-metric-feed";

type MonitorProps = {
	channelId: string;
	runId: string;
	access: MetricAccess;
	start: number;
	end: number;
	ended: boolean;
	estimatedEnd?: boolean;
	hls: boolean;
	chart?: ComponentProps<typeof RunTimelineChart>;
	initial?: MetricView;
	header?: ReactNode;
	status?: string;
	onStatus?: (status: string, end?: number, start?: number) => void;
};

export function RunMonitor({
	channelId,
	runId,
	access,
	start,
	end,
	estimatedEnd,
	ended: stopped,
	hls,
	chart,
	initial,
	header,
	status,
	onStatus,
}: MonitorProps) {
	const { t } = useT();
	const detailId = useId();
	// Poll time may precede the last measurement. Once expanded, use the
	// same verified legacy boundary as the separate window.
	const [confirmed, setConfirmed] = useState<number>();
	const limit = estimatedEnd ? (confirmed ?? end) : end;
	const [open, setOpen] = useState(!chart);
	const [hover, setHover] = useState<number | null>(null);
	const [unlinked, setUnlinked] = useState(false);
	const allowed = useMemo(
		() => supportedKeys(access.available && !unlinked, hls),
		[access.available, unlinked, hls],
	);
	const [selection, setSelection] = useState<MetricView>(
		() => initial ?? { minutes: 30, keys: defaultMetrics(allowed) },
	);
	const cutoff = stopped ? limit : undefined;
	const view = useMemo(() => {
		const valid = selection.keys.filter((k) => allowed.includes(k));
		const pin = selection.pin;
		// Keep the request and popup URL in step with the visible selection
		// when a provisional bound is superseded by the run's true cutoff.
		return {
			...selection,
			pin:
				pin && pin.at >= start
					? cutoff !== undefined && cutoff < pin.end
						? { at: Math.min(pin.at, cutoff), end: cutoff }
						: pin
					: undefined,
			keys: valid.length ? valid : defaultMetrics(allowed),
		};
	}, [selection, allowed, start, cutoff]);
	const full = { fromMs: start, toMs: Math.max(start + 1, limit) };
	const bounds = open ? timeWindow(start, limit, view) : full;
	const feed = useMetricFeed(
		{
			channelId,
			runId,
			access,
			start,
			end: limit,
			ended: stopped,
			status,
			onStatus: estimatedEnd ? (_, until) => setConfirmed(until) : onStatus,
			view,
		},
		open,
	);
	useEffect(() => {
		if (feed.series.some((s) => s.state === "unlinked")) setUnlinked(true);
	}, [feed.series]);
	const times = useMemo(() => {
		const result = new Set<number>();
		for (const p of chart?.points ?? []) result.add(p.atMs);
		for (const e of chart?.events ?? []) result.add(e.atMs);
		for (const row of feed.series)
			for (const p of row.points) result.add(observationMs(p.at));
		return Array.from(result).sort((a, b) => a - b);
	}, [chart?.points, chart?.events, feed.series]);
	const { pin } = view;
	const at = Math.min(
		bounds.toMs,
		Math.max(bounds.fromMs, pin?.at ?? bounds.toMs),
	);
	function pick(ms: number) {
		setHover(null);
		setSelection(pinTime(view, ms, start, limit, !open));
	}
	// Events may be available before the measurements between them.
	// Keep the slider focused and wait for the complete navigation list.
	const stepDisabled =
		feed.waiting ||
		(feed.failed &&
			!times.some(
				(ms) => ms !== at && ms >= bounds.fromMs && ms <= bounds.toMs,
			));
	const cursor: Cursor = {
		stepDisabled,
		...bounds,
		atMs:
			hover === null
				? at
				: Math.max(bounds.fromMs, Math.min(bounds.toMs, hover)),
		previewing: hover !== null,
		following: hover === null && !pin,
		onHover: setHover,
		onPick: pick,
		onReset: () => {
			setHover(null);
			setSelection({ ...view, pin: undefined });
		},
		onStep: (step) => {
			if (!stepDisabled) pick(adjacentTime(times, at, step, bounds));
		},
	};
	const range = (
		<RangeControl
			minutes={view.minutes}
			change={(minutes) => {
				const next = { ...view, minutes };
				setSelection(pin ? pinTime(next, at, start, limit, true) : next);
				setHover(null);
			}}
		/>
	);
	const showVideo = view.keys.some(
		(k) => k === "bit" || k === "fps" || k === "key",
	);
	const ids = feed.streamIds;
	const detail = (
		<section id={detailId} aria-label={t("live.metrics.title")}>
			<div className="mb-2 flex min-h-8 flex-wrap items-center justify-between gap-1.5">
				<div className="flex flex-wrap items-center gap-2">
					<h3 className="font-medium text-sm text-zinc-100">
						{t("live.metrics.title")}
					</h3>
					{chart && (
						<span className="text-xs tabular-nums">
							{plotTime(cursor.atMs)}
						</span>
					)}
				</div>
				<MetricPicker
					keys={view.keys}
					allowed={allowed}
					apply={(keys) => setSelection({ ...view, keys })}
				/>
			</div>
			{showVideo && (ids.length > 1 || view.stream) && (
				<label className="mb-2 flex flex-wrap items-center gap-2 text-xs">
					{t("live.metrics.stream")}
					<select
						className={actionClass}
						value={view.stream ?? ""}
						onChange={(e) =>
							setSelection({ ...view, stream: e.target.value || undefined })
						}
					>
						<option value="" disabled={ids.length > 1}>
							{t("live.metrics.chooseStream")}
						</option>
						{Array.from(
							new Set([...ids, ...(view.stream ? [view.stream] : [])]),
						).map((id) => (
							<option key={id} value={id}>
								{id === "single"
									? t("live.metrics.plotSingle")
									: t("live.metrics.plotStream", { id })}
							</option>
						))}
					</select>
				</label>
			)}
			{feed.waiting && (
				<p role="status" className="py-3 text-xs text-zinc-400">
					{t("live.metrics.loading")}
				</p>
			)}
			{feed.failed && (
				<div
					role="alert"
					className="my-2 flex flex-wrap items-center gap-2 text-amber-400 text-xs"
				>
					{feed.staleAt
						? t("live.metrics.stale", {
								time: plotTime(Date.parse(feed.staleAt)),
							})
						: t("live.metrics.failed")}
					<button type="button" onClick={feed.retry} className={actionClass}>
						{t("common.retry")}
					</button>
				</div>
			)}
			{feed.series.length > 0 && (
				<MetricPlots
					{...cursor}
					series={feed.series}
					playbackToMs={feed.playbackToMs}
				/>
			)}
			{unlinked && (
				<p role="status" className="mt-2 text-xs text-zinc-400">
					{t("live.metrics.quality")} · {t("live.metrics.plotUnlinked")}
				</p>
			)}
			<MetricLegend playback={access.available && !unlinked} />
		</section>
	);
	if (!feed.allowed)
		return (
			<>
				{chart && <RunTimelineChart {...chart} />}
				{feed.revoked && (
					<p role="alert" className="text-amber-400 text-xs">
						{t("live.metrics.revoked")}
					</p>
				)}
			</>
		);
	const controls = <TimeControls cursor={cursor} ended={stopped} />;
	const zone = (
		<span className="text-xs text-zinc-400">
			{new Intl.DateTimeFormat().resolvedOptions().timeZone}
		</span>
	);
	if (!chart)
		return (
			<div className="space-y-3">
				{header}
				<div className="flex flex-wrap items-center justify-between gap-2">
					{stopped && (
						<span className="text-xs text-zinc-400">
							{t("live.metrics.ended")}
						</span>
					)}
					{controls}
					{range}
					{zone}
				</div>
				{detail}
			</div>
		);
	return (
		<MetricSplit
			toolbar={
				<>
					<span
						className="order-first mr-auto text-zinc-500"
						title={
							chart.pushTimeline ? t("live.health.pushCoverage") : undefined
						}
					>
						{t(
							chart.laneSources?.push
								? "live.health.timelineSourcesPush"
								: "live.health.timelineSources",
						)}
					</span>
					{open && range}
					{zone}
					<OpenMetrics href={metricUrl(channelId, runId, view)} />
				</>
			}
			timeline={
				<RunTimelineChart
					{...chart}
					window={{
						...chart.window,
						endMs: stopped ? limit : chart.window.endMs,
					}}
					cursor={cursor}
					expanded={open}
					controls={controls}
					toggle={
						<button
							type="button"
							aria-expanded={open}
							aria-controls={open ? detailId : undefined}
							onClick={() => {
								setHover(null);
								setOpen((v) => !v);
							}}
							className="flex w-full flex-wrap items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2.5 text-sm hover:bg-zinc-800"
						>
							{open ? (
								<ChevronDown size={14} className="text-emerald-400" />
							) : (
								<ChevronRight size={14} />
							)}
							{t("live.metrics.title")}
							<span className="rounded border border-zinc-700 px-1 text-xs tabular-nums">
								{view.keys.length}
							</span>
							{open && (
								<span className="ml-auto inline-flex items-center gap-1 text-emerald-400 text-xs">
									<Columns2 size={14} />
									{t("live.metrics.showing")}
								</span>
							)}
						</button>
					}
				/>
			}
			detail={open ? detail : null}
		/>
	);
}
