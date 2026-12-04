"use client";

import { ACTIVE_VOD_CLIP_STATES, type VodClipState } from "@bitovp/core";
import { useId } from "react";
import { vodClipCopy } from "@/app/library/vod-clip-copy";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/lib/i18n/context";
import type { StandaloneVodAnalysisView } from "@/lib/standalone-vod-analysis";

export function isActiveStandaloneVodAnalysis(
	view?: StandaloneVodAnalysisView,
) {
	return (
		view !== undefined &&
		(ACTIVE_VOD_CLIP_STATES.includes(view.state) ||
			(view.clipState !== undefined &&
				ACTIVE_VOD_CLIP_STATES.includes(view.clipState)))
	);
}

const tone: Record<VodClipState, "neutral" | "ok" | "error"> = {
	WAITING_FOR_ENCODING: "neutral",
	WAITING_FOR_ANALYSIS: "neutral",
	QUEUED: "neutral",
	CREATING: "neutral",
	START_PENDING: "neutral",
	STARTING: "neutral",
	RUNNING: "neutral",
	READY: "ok",
	FINISHED: "ok",
	FAILED: "error",
	UNCERTAIN: "neutral",
};

const resultLink =
	"rounded text-emerald-400 text-xs underline underline-offset-2 hover:text-emerald-300 focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-2";

export function StandaloneVodAnalysisPanel({
	enabled,
	view,
}: {
	enabled: boolean;
	view: StandaloneVodAnalysisView;
}) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	const heading = useId();
	const paused = !enabled && isActiveStandaloneVodAnalysis(view);
	return (
		<section
			aria-labelledby={heading}
			className="mt-4 rounded-md border border-zinc-800"
		>
			<div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<h2 id={heading} className="font-medium text-sm text-zinc-200">
						{t("wizard.standaloneVodAnalysis")}
					</h2>
					<span
						role="status"
						className="flex flex-wrap items-center gap-2 text-xs text-zinc-400"
					>
						{paused ? (
							<Badge tone="neutral">
								{t("jobDetail.standaloneAnalysisPaused")}
							</Badge>
						) : (
							<>
								<Badge tone={tone[view.state]}>
									{view.state === "FINISHED"
										? t("jobDetail.standaloneAnalysisComplete")
										: copy.states[view.state]}
								</Badge>
								{view.clipState ? (
									<span className="flex flex-wrap items-center gap-1.5">
										{t("jobDetail.standaloneClipGeneration")}
										<Badge tone={tone[view.clipState]}>
											{view.clipState === "FINISHED" && view.clips.length === 0
												? t("jobDetail.standaloneClipsComplete")
												: copy.states[view.clipState]}
										</Badge>
									</span>
								) : null}
							</>
						)}
					</span>
				</div>
				{view.metadataUrl ? (
					<a className={resultLink} href={view.metadataUrl}>
						{t("jobDetail.standaloneAnalysisJson")}
					</a>
				) : null}
			</div>
			{view.clips.length ? (
				<ul className="divide-y divide-zinc-800 border-zinc-800 border-t">
					{view.clips.map((clip) => {
						const title = clip.title || copy.clip;
						return (
							<li
								key={clip.id}
								className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
							>
								<span className="min-w-0 grow basis-36 wrap-anywhere text-sm text-zinc-200">
									{title}
								</span>
								{clip.width && clip.height ? (
									<span className="text-xs text-zinc-400">
										{clip.width}×{clip.height}
									</span>
								) : null}
								<a
									className={resultLink}
									href={clip.downloadUrl}
									aria-label={t("jobDetail.standaloneClipDownload", { title })}
								>
									{copy.download}
								</a>
							</li>
						);
					})}
				</ul>
			) : null}
		</section>
	);
}
