"use client";

import { Activity, GitCompareArrows, ScanSearch } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useNamespace, useT } from "@/lib/i18n/context";
import type { FileQcAudioSeries } from "../file-qc-series";
import type { FileQcFindingItem } from "../file-qc-shared";
import { ReviewChart } from "./review-chart";
import {
	clock,
	type Domain,
	intervalOf,
	position,
	type ReviewTrack,
	timeWindow,
} from "./review-clock";
import { ReviewCompareTools } from "./review-compare-tools";
import type { Metric } from "./review-comparison";
import { findingLabel } from "./review-label";
import { ReviewOverlay } from "./review-overlay";
import { type Reference, useReviewReference } from "./review-reference";
import { Scrubber } from "./review-scrubber";
import { SubtitleLane } from "./subtitle-lane";
import { SubtitleReview } from "./subtitle-review";
import type { SubtitleFile } from "./subtitle-track";

const level = { INFO: 0, WARN: 1, ERROR: 2, FATAL: 3 };
const markerColor = {
	INFO: "bg-zinc-400",
	WARN: "bg-amber-300",
	ERROR: "bg-red-400",
	FATAL: "bg-red-300",
};
const Markers = memo(function Markers({
	items,
	selected,
	durationMs,
	domain,
	select,
}: {
	items: FileQcFindingItem[];
	selected?: FileQcFindingItem;
	durationMs: number;
	domain: Domain;
	select: (finding: FileQcFindingItem) => void;
}) {
	const { t } = useT();
	const labelsByRule = useNamespace("fileQc").studio.rule;
	const events = items.flatMap((item) => {
		const interval = intervalOf(item, durationMs);
		if (!interval || interval.to <= domain.from || interval.from >= domain.to)
			return [];
		return [{ item, interval }];
	});
	if (!events.length) return null;
	// Merge overlapping, half-open intervals. Adjacent events remain separate.
	const groups: { from: number; to: number; events: typeof events }[] = [];
	for (const event of events.sort(
		(a, b) => a.interval.from - b.interval.from,
	)) {
		const group = groups.at(-1);
		if (group && event.interval.from < group.to) {
			group.events.push(event);
			group.to = Math.max(group.to, event.interval.to);
		} else groups.push({ ...event.interval, events: [event] });
	}
	const group = groups.find(
		(g) =>
			g.events.length > 1 && g.events.some((e) => e.item.id === selected?.id),
	);
	return (
		<>
			<div className="relative mt-2 h-8 rounded bg-zinc-800">
				{groups.map(({ from, to, events }) => {
					const first = events[0];
					if (!first) return null;
					const left = position(Math.max(domain.from, from), domain);
					const right = position(Math.min(domain.to, to), domain);
					const count = events.length;
					const current = events.findIndex((e) => e.item.id === selected?.id);
					const name =
						count > 1
							? t("fileQc.workflow.group", { count })
							: findingLabel(first.item, labelsByRule);
					const title = t("fileQc.studio.marker", { name, time: clock(from) });
					const worst = events.reduce((a, b) =>
						level[a.item.severity] >= level[b.item.severity] ? a : b,
					);
					return (
						<button
							type="button"
							key={first.item.id}
							aria-label={title}
							title={title}
							aria-pressed={current >= 0}
							className="absolute inset-y-0 min-w-1 cursor-pointer py-1.5 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-emerald-400 aria-pressed:z-10"
							style={{
								left: `${Math.min(left, 99.5)}%`,
								width: `${right - left}%`,
							}}
							onClick={() =>
								select((events[(current + 1) % count] ?? first).item)
							}
						>
							<span
								className={`block size-full rounded-sm ${markerColor[worst.item.severity]} ${events.every((e) => e.item.ignoredByRegion) ? "opacity-40" : ""} ${current >= 0 ? "ring-2 ring-zinc-50 ring-offset-1 ring-offset-zinc-950" : "opacity-80 hover:opacity-100"}`}
							/>
							{count > 1 ? (
								<span
									style={left > 50 ? { right: 0 } : { left: 0 }}
									className="absolute top-1/2 min-w-5 -translate-y-1/2 rounded bg-zinc-950 px-1 font-semibold text-xs text-zinc-50 ring-1 ring-zinc-400"
								>
									{count}
								</span>
							) : null}
						</button>
					);
				})}
			</div>
			{group ? (
				<div className="relative z-10 mt-2 flex max-h-28 flex-wrap items-center gap-2 overflow-auto p-1">
					<span className="text-xs text-zinc-300">
						{t("fileQc.workflow.group", { count: group.events.length })}
					</span>
					{group.events.map(({ item, interval }) => (
						<button
							key={item.id}
							type="button"
							aria-pressed={selected?.id === item.id}
							onClick={() => select(item)}
							className="wrap-anywhere rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200 tabular-nums focus-visible:outline-2 focus-visible:outline-emerald-400 aria-pressed:border-emerald-400 aria-pressed:bg-emerald-950"
						>
							{findingLabel(item, labelsByRule)} · {clock(interval.from)} –{" "}
							{clock(interval.to)}
						</button>
					))}
				</div>
			) : null}
		</>
	);
});

// The monitor and the graph must agree on the visible window, even if
// changing the selected audio series changes its end while zoomed in.
export function useReviewWindow(
	selected: FileQcFindingItem | undefined,
	durationMs: number,
	withContext = false,
) {
	const [zoom, setZoom] = useState(false);
	const interval = useMemo(
		() => intervalOf(selected, durationMs),
		[selected, durationMs],
	);
	const domain = useMemo(
		() => timeWindow(interval, durationMs, zoom, withContext),
		[interval, durationMs, zoom, withContext],
	);
	return { interval, domain, zoom, setZoom, withContext };
}

type Props = {
	profile?: unknown;
	view: ReturnType<typeof useReviewWindow>;
	subtitles?: SubtitleFile;
	reference?: Reference;
	durationMs: number;
	items: FileQcFindingItem[];
	selected?: FileQcFindingItem;
	select: (finding: FileQcFindingItem) => void;
	cursor: number;
	seek: (ms: number) => void;
	tracks: ReviewTrack[];
	track?: ReviewTrack;
	choose: (ordinal: number) => void;
	data?: FileQcAudioSeries;
	loading: boolean;
	failed: boolean;
};

export function ReviewTimeline({
	profile,
	view,
	subtitles,
	reference,
	durationMs,
	items,
	selected,
	select,
	cursor,
	seek,
	tracks,
	track,
	choose,
	data,
	loading,
	failed,
}: Props) {
	const { t } = useT();
	const { interval, domain, zoom, setZoom } = view;
	const compare = useReviewReference(reference);
	const [metric, setMetric] = useState<Metric>("momentary");
	const metrics: Metric[] = [];
	if (data?.loudness.length || compare.audio?.loudness.length)
		metrics.push("momentary", "shortTerm");
	if (data?.phase.length || compare.audio?.phase.length) metrics.push("phase");
	const displayed = metrics.includes(metric)
		? metric
		: (metrics[0] ?? "momentary");
	const span = domain.to - domain.from;
	const chart = data ? (
		compare.audio ? (
			<ReviewOverlay
				profile={profile}
				input={compare.audio}
				output={data}
				metric={displayed}
				domain={domain}
				cursor={cursor}
				seek={seek}
			/>
		) : (
			<Scrubber domain={domain} seek={seek}>
				<ReviewChart
					profile={profile}
					data={data}
					domain={domain}
					cursor={cursor}
				/>
			</Scrubber>
		)
	) : null;
	const ticks = Array.from(
		{ length: 5 },
		(_, i) => domain.from + (span * i) / 4,
	);
	const windowed = timeWindow(interval, durationMs, true, view.withContext);
	const canZoom = interval && (windowed.from > 0 || windowed.to < durationMs);
	const timeline = (
		<section
			aria-label={t("fileQc.studio.title")}
			className="border-zinc-700 border-t bg-zinc-950 px-3 py-3 sm:px-4"
		>
			<header className="mb-3 flex flex-wrap items-center justify-between gap-2">
				<h3 className="flex items-center gap-2 font-medium text-sm text-zinc-100">
					<Activity size={16} className="text-emerald-300" aria-hidden />
					{t("fileQc.studio.title")}
				</h3>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{data?.partial ? (
						<Badge tone="warn">{t("fileQc.studio.partial")}</Badge>
					) : null}
					{tracks.length ? (
						<SelectNative
							className="h-8 w-auto max-w-full py-0 text-xs"
							aria-label={t("fileQc.studio.audio")}
							value={track?.ordinal ?? ""}
							onChange={(e) => choose(Number(e.target.value))}
						>
							{!track ? (
								<option disabled value="">
									{t("fileQc.studio.trackMissing")}
								</option>
							) : null}
							{tracks.map((row) => (
								<option key={row.ordinal} value={row.ordinal}>
									{t("fileQc.studio.trackNumber", { stream: row.stream })}
								</option>
							))}
						</SelectNative>
					) : null}
					{reference ? (
						<Button
							size="sm"
							variant="secondary"
							aria-pressed={compare.active}
							onClick={compare.toggle}
							className="aria-pressed:border-sky-400/60 aria-pressed:bg-sky-950 aria-pressed:text-sky-200"
						>
							<GitCompareArrows size={14} aria-hidden />
							{t("fileQc.compare.toggle")}
						</Button>
					) : null}
					{canZoom ? (
						<Button
							variant="secondary"
							size="sm"
							aria-pressed={zoom}
							onClick={() => {
								if (!zoom && (cursor < windowed.from || cursor > windowed.to))
									seek(interval.from);
								setZoom((v) => !v);
							}}
						>
							<ScanSearch size={14} aria-hidden />
							{t(zoom ? "fileQc.studio.zoomOut" : "fileQc.studio.focus")}
						</Button>
					) : null}
					{span > 0 ? (
						<output
							className="min-w-28 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-center font-mono text-emerald-300 text-sm tabular-nums"
							aria-live="off"
						>
							{clock(cursor)}
						</output>
					) : null}
				</div>
			</header>
			{compare.active ? (
				<ReviewCompareTools
					compare={compare}
					metrics={metrics}
					displayed={displayed}
					setMetric={setMetric}
				/>
			) : null}
			<div className="relative">
				{span > 0 ? (
					<>
						<div className="flex justify-between text-xs text-zinc-400 tabular-nums">
							{ticks.map((tick, index) => (
								<span
									key={tick}
									className={index % 2 ? "hidden sm:inline" : ""}
								>
									{clock(tick, span < 4000)}
								</span>
							))}
						</div>
						<input
							type="range"
							min={domain.from}
							max={domain.to}
							step="1"
							value={cursor}
							aria-label={t("fileQc.studio.playhead")}
							aria-valuetext={clock(cursor)}
							onChange={(event) => seek(event.target.valueAsNumber)}
							className="relative -left-2 block h-5 w-[calc(100%+1rem)] cursor-pointer appearance-none bg-transparent accent-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400 [&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded [&::-moz-range-track]:bg-zinc-700 [&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded [&::-webkit-slider-runnable-track]:bg-zinc-700 [&::-webkit-slider-thumb]:-mt-1.5"
						/>
						<Markers
							items={items}
							selected={selected}
							durationMs={durationMs}
							domain={domain}
							select={select}
						/>
						{subtitles?.track ? (
							<SubtitleLane
								track={subtitles.track}
								domain={domain}
								seek={seek}
							/>
						) : null}
					</>
				) : null}
				{loading ? (
					<p role="status" className="pt-3 text-xs text-zinc-400">
						{t("common.loading")}
					</p>
				) : null}
				{failed ? (
					<p role="alert" className="pt-3 text-amber-300 text-xs">
						{t("fileQc.studio.failed")}
					</p>
				) : null}
				{chart ? <div className="mt-2">{chart}</div> : null}
				{span > 0 ? (
					<div
						className="pointer-events-none absolute inset-x-0 top-9 bottom-0"
						aria-hidden="true"
					>
						{interval ? (
							<span
								className="absolute inset-y-0 border-emerald-300/40 border-x bg-emerald-400/5"
								style={{
									left: `${position(interval.from, domain)}%`,
									width: `${(100 * (interval.to - interval.from)) / span}%`,
								}}
							/>
						) : null}
						<span
							className="absolute inset-y-0 z-10 w-px bg-emerald-300/75"
							style={{ left: `${position(cursor, domain)}%` }}
						/>
					</div>
				) : null}
			</div>
		</section>
	);
	return (
		<>
			{timeline}
			{subtitles ? (
				<SubtitleReview
					file={subtitles}
					cursor={cursor}
					timelineMs={durationMs}
					seek={(at) => {
						if (at < domain.from || at >= domain.to) setZoom(false);
						seek(at);
					}}
				/>
			) : null}
		</>
	);
}
