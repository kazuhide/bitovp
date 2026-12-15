import type { ComponentProps } from "react";
import { clock } from "@/app/qc/files/[id]/review-clock";
import { findingLabel } from "@/app/qc/files/[id]/review-label";
import type { ReviewScreen as AppReviewScreen } from "@/app/qc/files/[id]/review-screen";
import { useNamespace, useT } from "@/lib/i18n/context";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

/** Pages shows a representative shot, never a private evidence URL. */
export function ReviewScreen({
	finding,
	metadata,
}: ComponentProps<typeof AppReviewScreen>) {
	const { t, locale } = useT();
	const labels = useNamespace("fileQc").studio.rule;
	const ja = locale === "ja";
	const black = finding?.ruleId === "VIDEO_BLACK";
	const frame = black
		? 2
		: finding?.ruleId === "VIDEO_FREEZE"
			? 5
			: finding?.ruleId === "AUDIO_SILENCE"
				? 3
				: 1;
	const description = black
		? ja
			? "黒画面の直前の静止画例"
			: "Sample still before the blackout"
		: ja
			? "参考静止画"
			: "Sample still";
	const { video, fps } = metadata;
	return (
		<figure className="flex min-w-0 flex-col justify-center bg-zinc-950">
			<img
				className="aspect-video max-h-96 w-full object-contain"
				width={960}
				height={540}
				src={`${SITE_BASE}demo-stills/bunny-${frame}-1080.jpg`}
				alt={`Big Buck Bunny · ${description}`}
			/>
			<figcaption className="space-y-1 bg-zinc-900 px-3 py-2 text-xs text-zinc-300">
				<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
					<strong>
						{finding
							? findingLabel(finding, labels)
							: t("fileQc.studio.summary")}
					</strong>
					{finding?.startSec != null && finding.endSec != null && (
						<span className="font-mono">
							{clock(finding.startSec * 1000)} – {clock(finding.endSec * 1000)}
						</span>
					)}
					<span>{description}</span>
					{video && (
						<span className="ml-auto">
							{video.width} × {video.height} · {fps} fps
						</span>
					)}
				</div>
				<BunnyCredit />
			</figcaption>
		</figure>
	);
}
