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
	return (
		<div className="relative mt-2 h-8 rounded bg-zinc-800">
			{events.map(({ item, interval }) => {
				const left = position(Math.max(domain.from, interval.from), domain);
				const right = position(Math.min(domain.to, interval.to), domain);
				const title = t("fileQc.studio.marker", {
					name: findingLabel(item, labelsByRule),
					time: clock(interval.from),
				});
				const current = selected?.id === item.id;
				return (
					<button
						type="button"
						key={item.id}
						aria-label={title}
						title={title}
						aria-pressed={current}
						className="absolute inset-y-0 min-w-1 cursor-pointer py-1.5 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-emerald-400 aria-pressed:z-10"
						style={{
							left: `${Math.min(left, 99.5)}%`,
							width: `${right - left}%`,
						}}
						onClick={() => select(item)}
					>
						<span
							className={`block size-full rounded-sm ${markerColor[item.severity]} ${item.ignoredByRegion ? "opacity-40" : ""} ${current ? "ring-2 ring-zinc-50 ring-offset-1 ring-offset-zinc-950" : "opacity-80 hover:opacity-100"}`}
						/>
					</button>
				);
			})}
		</div>
	);
});

// The monitor and the graph must agree on the visible window, even if
// changing the selected audio series changes its end while zoomed in.
export function useReviewWindow(
	selected: FileQcFindingItem | undefined,
	durationMs: number,
) {
	const [zoom, setZoom] = useState(false);
	const interval = useMemo(
		() => intervalOf(selected, durationMs),
		[selected, durationMs],
	);
	const domain = useMemo(
		() => timeWindow(interval, durationMs, zoom),
		[interval, durationMs, zoom],
	);
	return { interval, domain, zoom, setZoom };
}

type Props = {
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
				input={compare.audio}
				output={data}
				metric={displayed}
				domain={domain}
				cursor={cursor}
				seek={seek}
			/>
		) : (
			<Scrubber domain={domain} seek={seek}>
				<ReviewChart data={data} domain={domain} cursor={cursor} />
			</Scrubber>
		)
	) : null;
	const ticks = Array.from(
		{ length: 5 },
		(_, i) => domain.from + (span * i) / 4,
	);
	const windowed = timeWindow(interval, durationMs, true);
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
								if (!zoom && (cursor < interval.from || cursor > interval.to))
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
