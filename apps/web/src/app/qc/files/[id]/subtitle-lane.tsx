"use client";

import { Captions } from "lucide-react";
import { useMemo } from "react";
import { useT } from "@/lib/i18n/context";
import { clock, type Domain, position } from "./review-clock";
import { Scrubber } from "./review-scrubber";
import { subtitleActive } from "./subtitle-timing";
import type { CheckedCue, SubtitleTrack } from "./subtitle-track";

export function SubtitleReadout({
	track,
	cursor,
	playing,
}: {
	track: SubtitleTrack;
	cursor: number;
	playing: boolean;
}) {
	const { t } = useT();
	const active: CheckedCue[] = [];
	for (const cue of track.cues) {
		if (cue.from > cursor) break;
		if (subtitleActive(cue, cursor)) active.push(cue);
	}
	return (
		<div
			aria-live="off"
			className="flex min-h-14 items-center gap-3 border-zinc-800 border-t px-3 py-2 text-zinc-100"
		>
			<span className="flex shrink-0 flex-col items-center gap-1 font-mono text-sky-300 text-xs">
				<span className="inline-flex items-center gap-1 font-sans">
					<Captions size={16} aria-hidden />
					{t(playing ? "fileQc.captions.playback" : "fileQc.captions.position")}
				</span>
				{clock(cursor)}
			</span>
			<div className="min-w-0 flex-1 text-center text-sm leading-5">
				{active.length === 0 ? (
					<span className="text-xs text-zinc-400">
						{t("fileQc.captions.quiet")}
					</span>
				) : null}
				{active.slice(0, 2).map((cue) => (
					<p
						key={cue.number}
						dir="auto"
						className="wrap-anywhere line-clamp-2 whitespace-pre-line"
					>
						{cue.text}
					</p>
				))}
				{active.length > 2 ? (
					<p className="text-xs text-zinc-300">+{active.length - 2}</p>
				) : null}
			</div>
		</div>
	);
}

// Keep the DOM bounded even for a feature-length subtitle track. Timing
// remains exact in the list. The overview scales to the shared zoom window.
export function SubtitleLane({
	track,
	domain,
	seek,
}: {
	track: SubtitleTrack;
	domain: Domain;
	seek: (ms: number) => void;
}) {
	const { t } = useT();
	const paths = useMemo(() => {
		const cues: string[] = [],
			issues: string[] = [];
		for (const cue of track.cues) {
			if (cue.from >= domain.to) break;
			if (cue.to <= domain.from) continue;
			const left = position(Math.max(domain.from, cue.from), domain) * 10;
			const right = position(Math.min(domain.to, cue.to), domain) * 10;
			const path = `M${left.toFixed(3)} 0H${right.toFixed(3)}`;
			cues.push(path);
			if (
				cue.overlap ||
				cue.overrun ||
				cue.reading?.issues.length ||
				cue.textIssues?.length
			)
				issues.push(path);
		}
		return { normal: cues.join(""), flagged: issues.join("") };
	}, [track, domain]);
	return (
		<Scrubber domain={domain} seek={seek}>
			<svg
				role="img"
				aria-label={t("fileQc.captions.lane")}
				viewBox="0 0 1000 22"
				preserveAspectRatio="none"
				className="mt-1 block h-6 w-full rounded-sm bg-zinc-900"
			>
				<title>{t("fileQc.captions.lane")}</title>
				<path
					transform="translate(0 14)"
					stroke="currentColor"
					strokeWidth={8}
					className="text-sky-300"
					d={paths.normal}
				/>
				<path
					transform="translate(0 5)"
					stroke="currentColor"
					strokeWidth={4}
					className="text-amber-300"
					d={paths.flagged}
				/>
			</svg>
		</Scrubber>
	);
}
