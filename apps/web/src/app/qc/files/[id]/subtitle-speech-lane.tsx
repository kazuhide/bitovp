"use client";

import { useMemo } from "react";
import { useT } from "@/lib/i18n/context";
import { clock, type Domain } from "./review-clock";
import { Scrubber } from "./review-scrubber";
import { subtitleCopy } from "./subtitle-copy";
import type { SubtitleTrack } from "./subtitle-track";
import { frameMs, type VoiceInterval } from "./subtitle-voice";
import type { SpeechReport } from "./use-subtitle-speech";

function lane(intervals: readonly VoiceInterval[], domain: Domain) {
	const scale = 1000 / (domain.to - domain.from);
	let path = "";
	for (const interval of intervals) {
		if (interval.from >= domain.to) break;
		if (interval.to <= domain.from) continue;
		const start = Math.max(0, interval.from - domain.from);
		const end = Math.min(domain.to, interval.to) - domain.from;
		path += `M${(start * scale).toFixed(2)} 0H${(end * scale).toFixed(2)}`;
	}
	return path;
}

export function SpeechLane({
	track,
	report,
	cursor,
	timelineMs,
	seek,
}: {
	track: SubtitleTrack;
	report: SpeechReport;
	cursor: number;
	timelineMs: number;
	seek: (ms: number) => void;
}) {
	const copy = subtitleCopy(useT().locale);
	const speech = useMemo(
		() => report.alignment.flatMap((row) => row.speech),
		[report.alignment],
	);
	if (timelineMs <= 0) return null;
	const from = Math.max(0, Math.min(cursor - 5000, timelineMs - 12000));
	const domain = { from, to: Math.min(timelineMs, from + 12000) };
	const scale = 1000 / (domain.to - from);
	const levels = report.audio?.levels;
	let waveform = "";
	if (levels) {
		for (
			let n = Math.floor(from / frameMs);
			n < levels.length && n * frameMs < domain.to;
			n++
		) {
			const amplitude =
				Math.max(0, Math.min(1, ((levels[n] ?? -100) + 65) / 65)) * 15;
			const x = (n * frameMs - from) * scale;
			waveform +=
				"M" +
				x.toFixed(2) +
				" " +
				(39 - amplitude).toFixed(2) +
				"v" +
				(amplitude * 2).toFixed(2);
		}
	}
	return (
		<div className="mt-3">
			<div className="mb-1 flex flex-wrap justify-between gap-x-3 text-xs tabular-nums">
				<span className="text-zinc-400">{clock(from)}</span>
				<div className="flex flex-wrap gap-3">
					<span className="text-sky-300">{copy.caption}</span>
					{report.alignment.length ? (
						<span className="text-emerald-300">{copy.transcript}</span>
					) : null}
					{report.audio ? (
						<span className="text-amber-300">{copy.audio}</span>
					) : null}
				</div>
				<span className="text-zinc-400">{clock(domain.to)}</span>
			</div>
			<Scrubber seek={seek} domain={domain}>
				<svg
					role="img"
					aria-label={copy.voicePlot}
					viewBox={report.audio ? "0 0 1000 64" : "0 0 1000 24"}
					preserveAspectRatio="none"
					className={
						report.audio
							? "block h-16 w-full rounded-sm bg-zinc-950"
							: "block h-6 w-full rounded-sm bg-zinc-950"
					}
				>
					<title>{copy.voicePlot}</title>
					<path
						d={lane(track.cues, domain)}
						transform="translate(0 6)"
						strokeWidth={7}
						stroke="currentColor"
						className="text-sky-300"
					/>
					<path
						d={lane(speech, domain)}
						transform="translate(0 17)"
						strokeWidth={7}
						stroke="currentColor"
						className="text-emerald-300"
					/>
					<path
						d={waveform}
						strokeWidth={1.6}
						stroke="currentColor"
						className="text-amber-300/65"
					/>
					<path
						d={lane(report.audio?.regions ?? [], domain)}
						transform="translate(0 59)"
						strokeWidth={5}
						stroke="currentColor"
						className="text-amber-300"
					/>
					<path
						d={`M${((cursor - from) * scale).toFixed(2)} 0V64`}
						stroke="currentColor"
						strokeWidth={2}
						className="text-zinc-100"
					/>
				</svg>
			</Scrubber>
		</div>
	);
}
