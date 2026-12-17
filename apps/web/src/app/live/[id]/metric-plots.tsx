"use client";

import { type MouseEvent, useId, useMemo, useState } from "react";
import { useT } from "@/lib/i18n/context";
import type { MetricSeries } from "@/lib/run-metrics";
import { MetricGraph, plotMargins, TimeAxis } from "./metric-plots-graph";
import {
	formatMetricValue,
	metricUnit,
	plotTime,
	readMetric,
	sampleNote,
	samples,
} from "./metric-plots-model";
import { plotPaths, proportion } from "./metric-plots-paths";
import type { Cursor } from "./metric-window";

const tone = {
	bit: "text-sky-400",
	fps: "text-sky-400",
	key: "text-sky-400",
	corrupt: "text-red-400",
	seg: "text-emerald-400",
	hls: "text-amber-400",
	rebuf: "text-violet-400",
	views: "text-violet-400",
};
type DisplayRow = MetricSeries & { loading?: boolean };
type Props = Omit<Cursor, "previewing"> & {
	series: DisplayRow[];
	previewing?: boolean;
	playbackToMs?: number;
};
function prepare(
	row: MetricSeries,
	fromMs: number,
	toMs: number,
	playbackToMs?: number,
) {
	const model = samples(row, fromMs, toMs, playbackToMs);
	return { model, paths: plotPaths(model) };
}
function plotX(event: MouseEvent<HTMLDivElement>, start: number, end: number) {
	const { width, left } = event.currentTarget.getBoundingClientRect();
	return (
		start +
		Math.round(proportion(event.clientX, left, left + width) * (end - start))
	);
}
export function MetricPlots({ series, ...selection }: Props) {
	const { t } = useT();
	const hint = useId();
	const { fromMs, toMs, previewing, following, atMs } = selection;
	const time = plotTime(atMs);
	return (
		<div className="@container/metrics rounded-lg border border-zinc-800 bg-zinc-950 text-xs tabular-nums">
			<div className="sr-only" id={hint}>
				{t("live.metrics.plotHint")}
			</div>
			<div className="divide-y divide-zinc-800">
				{series.map((row) => (
					<MetricRow key={row.key} row={row} {...selection} hint={hint} />
				))}
			</div>
			{series.some(({ points }) => points.length > 0) && (
				<TimeAxis fromMs={fromMs} toMs={toMs} />
			)}
			<span
				className="sr-only"
				aria-live={following || previewing ? "off" : "polite"}
			>
				{time}
			</span>
		</div>
	);
}

function MetricRow({
	row,
	hint,
	playbackToMs,
	fromMs,
	toMs,
	atMs,
	following,
	previewing,
	onHover,
	onPick,
	onStep,
	onReset,
}: Omit<Props, "series"> & { row: DisplayRow; hint: string }) {
	const { locale, t } = useT();
	const [focused, setFocused] = useState(false);
	const { model, paths } = useMemo(
		() => prepare(row, fromMs, toMs, playbackToMs),
		[row, fromMs, toMs, playbackToMs],
	);
	const key = row.key;
	const label = t(`live.metrics.${key}`);
	const reading = readMetric(model, atMs, following);
	const { sample, bucket, issue } = reading;
	const value = sample?.value;
	const note = row.loading ? "" : sampleNote(row, reading, atMs, t);
	const unit = metricUnit(key, t);
	const measured = value != null ? formatMetricValue(key, value, locale) : null;
	const warning = row.loading
		? t("live.metrics.loading")
		: issue
			? t(issue)
			: "";
	const caption = [
		label,
		note,
		measured !== null ? `${measured} ${unit}` : warning,
	].join(" ");
	const x = (ms: number) => 100 * proportion(ms, fromMs, toMs);
	const first = model.points[0];
	const status =
		row.state === "partial"
			? t("live.metrics.plotPartial")
			: row.state === "stale"
				? t("live.metrics.plotStale")
				: null;
	const truncated =
		row.truncated && first
			? t("live.metrics.plotTruncated", { time: plotTime(first.ms) })
			: null;
	return (
		<figure data-metric={key} className="min-w-0 py-2">
			<figcaption
				aria-live={following || previewing ? "off" : "polite"}
				aria-atomic="true"
				className="grid min-h-9 min-w-0 grid-cols-[1fr_auto] items-center gap-x-2 px-3 @min-[432px]/metrics:grid-cols-[auto_minmax(0,1fr)_auto]"
			>
				<span className="flex items-center gap-1.5 font-medium text-zinc-300">
					<i
						aria-hidden="true"
						className={`size-1.5 shrink-0 rounded-full bg-current ${tone[key]}`}
					/>
					{label}
				</span>
				<span
					className="col-span-2 row-start-2 min-h-4 min-w-0 text-[11px] text-zinc-400 [overflow-wrap:anywhere] @min-[432px]/metrics:col-span-1 @min-[432px]/metrics:col-start-2 @min-[432px]/metrics:row-start-1"
					title={sample?.source}
				>
					{note}
					{status && (
						<span className="inline-block text-amber-400">
							{note && " · "}
							{status}
						</span>
					)}
				</span>
				<span className="min-w-0 max-w-40 text-right text-zinc-100 [overflow-wrap:anywhere]">
					{measured !== null ? (
						<>
							<strong className="font-semibold text-sm">{measured}</strong>{" "}
							<span className="text-[11px] text-zinc-400">{unit}</span>
						</>
					) : (
						<span className="text-zinc-400">— {warning}</span>
					)}
				</span>
			</figcaption>
			{truncated && (
				<p className="mb-1 px-3 text-[11px] text-amber-400">{truncated}</p>
			)}
			{(first || focused) && (
				<div
					role="slider"
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
					tabIndex={0}
					aria-label={t("live.metrics.plotSlider", { name: label })}
					aria-describedby={hint}
					aria-valuemin={fromMs}
					aria-valuemax={toMs}
					aria-valuenow={atMs}
					aria-valuetext={`${plotTime(atMs)} ${caption}`}
					data-plot={key}
					className={`relative mt-1.5 h-12 touch-manipulation cursor-crosshair select-none focus-visible:outline-2 focus-visible:outline-emerald-400 ${plotMargins} ${tone[key]}`}
					onPointerMove={(e) => {
						if (e.pointerType !== "touch" && e.buttons === 0)
							onHover(plotX(e, fromMs, toMs));
					}}
					onPointerLeave={() => onHover(null)}
					onPointerCancel={() => onHover(null)}
					onClick={(e) => {
						e.currentTarget.focus({ preventScroll: true });
						onHover(null);
						onPick(plotX(e, fromMs, toMs));
					}}
					onKeyDown={(e) => {
						const actions: Record<string, () => void> = {
							ArrowLeft: () => onStep(-1),
							ArrowDown: () => onStep(-1),
							ArrowUp: () => onStep(1),
							ArrowRight: () => onStep(1),
							Home: () => onPick(fromMs),
							End: () => onPick(toMs),
							Escape: onReset,
						};
						const action = actions[e.key];
						if (action && !e.altKey && !e.ctrlKey && !e.metaKey) {
							e.preventDefault();
							onHover(null);
							action();
						}
					}}
				>
					<MetricGraph paths={paths} />
					{bucket && (
						<i
							aria-hidden="true"
							className="pointer-events-none absolute inset-y-0 border border-current/50 bg-current/15"
							style={{
								left: `${x(bucket.start)}%`,
								width: `${x(bucket.end) - x(bucket.start)}%`,
							}}
						/>
					)}
					<i
						aria-hidden="true"
						data-guide=""
						className="pointer-events-none absolute inset-y-0 border-zinc-300 border-l border-dashed"
						style={{ left: `${x(atMs)}%` }}
					/>
					{sample && value != null && !bucket && key !== "corrupt" && (
						<i
							aria-hidden="true"
							className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current ring-2 ring-zinc-950"
							style={{ left: `${x(sample.ms)}%`, top: `${paths.y(value)}%` }}
						/>
					)}
				</div>
			)}
		</figure>
	);
}
