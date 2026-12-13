"use client";

import { ArrowRight, AudioLines, LocateFixed, VolumeX } from "lucide-react";
import { useId, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";
import type { PcmInterval } from "./pcm";

function label(channel: number) {
	return String(channel).padStart(2, "0");
}

function level(sample: number, scale: number) {
	return 20 * Math.log10(Math.abs(sample) / scale);
}

export function peakText(sample: number, scale: number) {
	return sample === 0 ? "−∞" : level(sample, scale).toFixed(1);
}

/** Compare integers before rounding to dBFS. The first channel wins ties. */
function summarize(peaks: PcmInterval["peaks"]) {
	let best = 0;
	let magnitude = 0;
	const silent: number[] = [];
	for (const [i, { sample }] of peaks.entries()) {
		if (sample === 0) silent.push(i + 1);
		else if (Math.abs(sample) > magnitude) {
			best = i + 1;
			magnitude = Math.abs(sample);
		}
	}
	return { best, silent };
}

type LevelProps = {
	interval: PcmInterval;
	scale: number;
	selected: number;
	select: (channel: number) => void;
};

function Meters({ interval, scale, selected, select }: LevelProps) {
	const { t } = useT();
	const name = useId();
	const start = Math.floor((selected - 1) / 16) * 16;
	const bank = interval.peaks.slice(start, start + 16);
	const compact = bank.length <= 4;
	return (
		<fieldset
			className={cn(
				"grid min-w-0 gap-1",
				compact
					? "grid-cols-[repeat(auto-fit,minmax(min(14rem,100%),1fr))]"
					: "grid-cols-[repeat(auto-fit,minmax(min(3.5rem,100%),1fr))]",
			)}
		>
			<legend className="sr-only">{t("fileQc.pcm.levels")}</legend>
			{bank.map(({ sample }, i) => {
				const channel = start + i + 1;
				const db = peakText(sample, scale);
				const amount = Math.max(0, 1 + level(sample, scale) / 60) * 100;
				const value = sample === 0 ? t("fileQc.pcm.quiet") : `${db} dBFS`;
				const caption = t("fileQc.pcm.channelPeak", {
					number: label(channel),
					value,
				});
				return (
					<label
						key={channel}
						title={caption}
						className="min-w-0 cursor-pointer"
					>
						<input
							type="radio"
							aria-label={caption}
							name={name}
							value={channel}
							className="peer sr-only"
							checked={channel === selected}
							onChange={() => select(channel)}
						/>
						<span
							aria-hidden
							className={cn(
								"flex items-center gap-1.5 rounded-sm border border-transparent bg-zinc-900 p-1 font-mono text-zinc-300 hover:bg-zinc-800 peer-checked:border-emerald-300 peer-checked:bg-emerald-950 peer-checked:text-white peer-focus-visible:outline-2 peer-focus-visible:outline-white peer-focus-visible:outline-offset-1",
								compact ? "h-9 px-2" : "flex-col-reverse py-1.5",
							)}
						>
							<span
								className={cn("font-medium", sample === 0 && "text-amber-200")}
							>
								{compact ? "CH " : null}
								{label(channel)}
							</span>
							<span
								className={cn(
									"relative flex items-center justify-center rounded-[1px] bg-zinc-800",
									compact ? "h-2 flex-1" : "h-14 w-4",
								)}
							>
								{sample === 0 ? (
									<VolumeX
										size={14}
										className="absolute bg-zinc-900 text-amber-200"
									/>
								) : (
									<span
										className={cn(
											"absolute bottom-0 left-0",
											channel % 2 ? "bg-emerald-300" : "bg-sky-300",
											compact ? "h-full min-w-px" : "w-full min-h-px",
										)}
										style={
											compact
												? { width: `${amount}%` }
												: { height: `${amount}%` }
										}
									/>
								)}
								{sample !== 0
									? [25, 50, 75].map((pos) => (
											<span
												key={pos}
												className={cn(
													"absolute bg-zinc-950/75",
													compact ? "inset-y-0 w-px" : "inset-x-0 h-px",
												)}
												style={
													compact ? { left: `${pos}%` } : { bottom: `${pos}%` }
												}
											/>
										))
									: null}
							</span>
							<span
								className={cn(
									sample === 0 ? "text-amber-200" : "text-zinc-200",
									compact && "w-12 text-right",
								)}
							>
								{db}
							</span>
						</span>
					</label>
				);
			})}
		</fieldset>
	);
}

/** The shortcuts cover every physical channel in the interval, even when
 * only one bank of meters and eight detailed waveforms are on screen. */
export function PcmLevels(props: LevelProps) {
	const { t } = useT();
	const { interval, selected, select } = props;
	const { peaks } = interval;
	const { best, silent } = useMemo(() => summarize(peaks), [peaks]);
	const current = peaks[selected - 1];
	if (!current) return null;
	const target = silent.find((n) => n > selected) ?? silent[0];
	const count = t("fileQc.pcm.silentCount", {
		count: silent.length,
		total: peaks.length,
	});
	return (
		<div className="my-2 border-zinc-800 border-y py-2 text-xs tabular-nums">
			<div className="flex flex-wrap items-center justify-between gap-2 pb-2">
				<h4 className="flex flex-wrap items-center gap-2 font-medium text-zinc-100">
					<AudioLines aria-hidden size={15} className="text-emerald-300" />
					{t("fileQc.pcm.levels")}
					<span className="font-normal text-zinc-400">
						{t("fileQc.pcm.meterRange")}
					</span>
				</h4>
				<div className="flex flex-wrap items-center gap-2">
					{best > 0 ? (
						<Button variant="secondary" size="sm" onClick={() => select(best)}>
							<LocateFixed aria-hidden size={14} />
							{t("fileQc.pcm.loudest")}
							<span className="font-mono text-emerald-200">
								CH {label(best)}
							</span>
						</Button>
					) : null}
					{target ? (
						<Button
							variant="secondary"
							size="sm"
							className="text-amber-200"
							onClick={() => select(target)}
						>
							<VolumeX aria-hidden size={14} />
							{count}
							<ArrowRight aria-hidden size={12} /> CH {label(target)}
						</Button>
					) : (
						<span className="flex h-8 items-center gap-1.5 px-2 text-zinc-400">
							<VolumeX aria-hidden size={14} />
							{count}
						</span>
					)}
				</div>
			</div>
			<Meters {...props} />
			<div
				role="status"
				className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-2 text-zinc-300"
			>
				<span className="font-mono font-semibold text-emerald-200">
					CH {label(selected)}
				</span>
				{current.sample === 0 ? (
					<span className="text-amber-200">{t("fileQc.pcm.zero")}</span>
				) : (
					<>
						<span>
							{t("fileQc.pcm.firstPeak", {
								index: interval.startFrame + current.offset,
							})}
						</span>
						<span className="font-mono">
							PCM {current.sample < 0 ? "−" : "+"}
							{Math.abs(current.sample)}
						</span>
					</>
				)}
			</div>
		</div>
	);
}
