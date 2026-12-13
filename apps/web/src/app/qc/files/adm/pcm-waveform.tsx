"use client";

import { AudioLines, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { clock } from "../[id]/review-clock";
import {
	type PcmInterval,
	type PcmSource,
	type PcmWindow,
	pcmWindowFrames,
	readPcmInterval,
} from "./pcm";
import { PcmLevels, peakText } from "./pcm-levels";

function Wave({
	row,
	scale,
	selected,
	marker,
}: {
	row: PcmWindow["rows"][number];
	scale: number;
	selected: boolean;
	marker?: number;
}) {
	const { t } = useT();
	const peak = peakText(row.peak, scale);
	// Independent vertical strokes preserve DC offsets and single-sample spikes.
	const path = row.bins
		.map(
			({ min, max }, x) =>
				`M${x + 0.5} ${(50 - (49 * max) / scale).toFixed(3)}V${(50 - (49 * min) / scale).toFixed(3)}`,
		)
		.join("");
	return (
		<li
			aria-current={selected ? "true" : undefined}
			className="group grid grid-cols-[3rem_minmax(0,1fr)_5rem] items-center gap-1 border-zinc-800 border-b py-1 text-xs tabular-nums aria-current:bg-zinc-900 sm:grid-cols-[4rem_minmax(0,1fr)_7rem] sm:gap-3"
		>
			<span className="font-medium text-emerald-200 group-even:text-sky-200 group-aria-current:underline group-aria-current:underline-offset-4">
				<span className="sr-only">{t("fileQc.adm.channel")} </span>CH{" "}
				{String(row.channel).padStart(2, "0")}
			</span>
			<div className="relative h-16 bg-zinc-950">
				<div className="absolute inset-x-0 top-1/2 border-zinc-700 border-t" />
				{[25, 50, 75].map((left) => (
					<span
						key={left}
						aria-hidden
						className="absolute inset-y-0 border-zinc-800 border-l border-dashed"
						style={{ left: `${left}%` }}
					/>
				))}
				{/* Paint the peak guide first so a single-sample spike stays visible. */}
				{marker !== undefined ? (
					<span
						aria-hidden
						className="absolute inset-y-0 w-px -translate-x-1/2 bg-zinc-50 shadow-[0_0_0_1px_var(--color-zinc-950)] before:absolute before:top-0 before:left-1/2 before:size-1.5 before:-translate-x-1/2 before:rotate-45 before:bg-zinc-50"
						style={{ left: `${marker}%` }}
					/>
				) : null}
				<svg
					className="absolute inset-0 size-full stroke-emerald-300 group-even:stroke-sky-300"
					aria-hidden="true"
					preserveAspectRatio="none"
					viewBox={`0 0 ${row.bins.length} 100`}
				>
					<path
						d={path}
						strokeLinecap="round"
						vectorEffect="non-scaling-stroke"
						strokeWidth={1.5}
						fill="none"
					/>
				</svg>
				{row.peak === 0 ? (
					<span className="absolute inset-0 grid place-items-center text-center text-zinc-300">
						<span className="bg-zinc-950 px-1">{t("fileQc.pcm.quiet")}</span>
					</span>
				) : null}
			</div>
			<span className="text-right text-zinc-200">
				<span className="sr-only">{t("fileQc.pcm.peak")} </span>
				{peak} dBFS
			</span>
		</li>
	);
}

function Waveforms({
	interval,
	scale,
	first,
	selected,
}: {
	interval: PcmInterval;
	scale: number;
	first: number;
	selected: number;
}) {
	const rows = useMemo(() => interval.rows(first), [interval, first]);
	const peak = interval.peaks[selected - 1];
	return (
		<ul>
			{rows.map((row) => {
				// Bins partition the frames unevenly. Mark the center of the actual peak column.
				const bins = row.bins.length;
				const active = row.channel === selected;
				const marker =
					active && peak?.sample
						? ((Math.floor((peak.offset * bins) / interval.frameCount) + 0.5) *
								100) /
							bins
						: undefined;
				return (
					<Wave
						key={row.channel}
						row={row}
						scale={scale}
						selected={active}
						marker={marker}
					/>
				);
			})}
		</ul>
	);
}

function WindowRows({
	source,
	startFrame,
	channel,
	selected,
	select,
}: {
	source: PcmSource;
	startFrame: number;
	channel: number;
	selected: number;
	select: (value: number) => void;
}) {
	const { t } = useT();
	const [window, setWindow] = useState<PcmInterval | null>();
	const [attempt, retry] = useState(0);
	useEffect(() => {
		const active = new AbortController();
		// Coalesce slider movement before touching local audio bytes.
		const timer = setTimeout(
			() => {
				void readPcmInterval(source, startFrame, active.signal).then(
					(data) => {
						if (!active.signal.aborted) setWindow(data);
					},
					() => {
						if (!active.signal.aborted) setWindow(null);
					},
				);
			},
			attempt ? 0 : 90,
		);
		return () => {
			clearTimeout(timer);
			active.abort();
		};
	}, [source, startFrame, attempt]);
	if (!window)
		return window === null ? (
			<div
				role="alert"
				className="flex flex-wrap items-center gap-2 py-2 text-amber-300 text-xs"
			>
				{t("fileQc.pcm.failed")}
				<Button
					size="sm"
					variant="secondary"
					onClick={() => {
						setWindow(undefined);
						retry((n) => n + 1);
					}}
				>
					{t("fileQc.compare.retry")}
				</Button>
			</div>
		) : (
			<p role="status" className="py-6 text-xs text-zinc-400">
				{t("common.loading")}
			</p>
		);
	return (
		<>
			<PcmLevels
				interval={window}
				selected={selected}
				select={select}
				scale={2 ** (source.bitDepth - 1)}
			/>
			<Waveforms
				interval={window}
				first={channel}
				selected={selected}
				scale={2 ** (source.bitDepth - 1)}
			/>
			<div className="flex flex-wrap justify-between gap-x-3 gap-y-1 pt-2 text-xs text-zinc-400 tabular-nums">
				<span>{t("fileQc.pcm.frames", { count: window.frameCount })}</span>
				<span>
					{t("fileQc.pcm.sampleSpan", {
						start: window.startFrame,
						end: window.startFrame + window.frameCount - 1,
					})}
				</span>
				<span>
					{t("fileQc.pcm.read", { bytes: formatBytes(window.bytesRead) })}
				</span>
			</div>
		</>
	);
}

function PcmIntervals({ source }: { source: PcmSource }) {
	const { t } = useT();
	const [index, select] = useState(0);
	const [selected, setChannel] = useState(1);
	const channel = 1 + 8 * Math.floor((selected - 1) / 8);
	const frames = pcmWindowFrames(source);
	const last = Math.ceil(source.frames / frames) - 1;
	const start = index * frames;
	const at = (frame: number) => clock((frame / source.sampleRate) * 1000);
	const title = `${at(start)} – ${at(Math.min(start + frames, source.frames))}`;
	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-2 border-zinc-800 border-t pt-3 text-xs text-zinc-300">
				<div className="flex items-center gap-2">
					<Button
						aria-label={t("fileQc.pcm.previous")}
						variant="secondary"
						size="icon"
						disabled={index === 0}
						onClick={() => select(index - 1)}
					>
						<ChevronLeft size={16} aria-hidden />
					</Button>
					<output aria-live="off" className="font-mono tabular-nums">
						{title}
					</output>
					<Button
						aria-label={t("fileQc.pcm.next")}
						variant="secondary"
						size="icon"
						disabled={index === last}
						onClick={() => select(index + 1)}
					>
						<ChevronRight size={16} aria-hidden />
					</Button>
				</div>
				{source.channels > 8 ? (
					<div className="flex items-center gap-2">
						<Button
							aria-label={t("fileQc.pcm.prevChannels")}
							variant="secondary"
							size="icon"
							disabled={channel === 1}
							onClick={() => setChannel(channel - 8)}
						>
							<ChevronLeft size={16} aria-hidden />
						</Button>
						{t("fileQc.pcm.channels", {
							first: channel,
							last: Math.min(channel + 7, source.channels),
							count: source.channels,
						})}
						<Button
							aria-label={t("fileQc.pcm.nextChannels")}
							variant="secondary"
							size="icon"
							disabled={channel + 8 > source.channels}
							onClick={() => setChannel(channel + 8)}
						>
							<ChevronRight size={16} aria-hidden />
						</Button>
					</div>
				) : null}
				<span className="text-zinc-400">{t("fileQc.pcm.peak")} · dBFS</span>
			</div>
			{last > 0 ? (
				<input
					type="range"
					min={0}
					max={last}
					value={index}
					onChange={(event) => select(event.target.valueAsNumber)}
					aria-label={t("fileQc.pcm.window")}
					aria-valuetext={title}
					className="h-5 w-full cursor-pointer accent-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400"
				/>
			) : null}
			<WindowRows
				key={index}
				selected={selected}
				select={setChannel}
				source={source}
				startFrame={start}
				channel={channel}
			/>
		</>
	);
}

export function PcmWaveform({ source }: { source: PcmSource }) {
	const { t } = useT();
	const [opened, toggle] = useState<PcmSource | null>(null);
	const open = opened === source;
	if (opened && !open) toggle(null);
	const id = useId();
	return (
		<section
			aria-label={t("fileQc.pcm.title")}
			className="min-w-0 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2"
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Button
					size="sm"
					variant="secondary"
					aria-controls={id}
					aria-expanded={open}
					onClick={() => toggle(open ? null : source)}
				>
					<AudioLines size={15} className="text-emerald-300" aria-hidden />
					{t(open ? "fileQc.pcm.hide" : "fileQc.pcm.show")}
				</Button>
				<span className="text-xs text-zinc-400">{t("fileQc.pcm.limit")}</span>
			</div>
			<div id={id} hidden={!open} className="mt-2">
				{open ? <PcmIntervals source={source} /> : null}
			</div>
		</section>
	);
}
