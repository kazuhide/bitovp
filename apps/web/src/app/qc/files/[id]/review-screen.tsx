"use client";

import {
	AudioLines,
	Film,
	ImageOff,
	Play,
	SplitSquareHorizontal,
} from "lucide-react";
import { type ReactNode, type Ref, useRef, useState } from "react";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { Button } from "@/components/ui/button";
import { useNamespace, useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import type { FileQcFindingItem } from "../file-qc-shared";
import { FileQcFindingPlayback } from "./file-qc-finding-playback";
import { clock, type ReviewTrack, type reviewMetadata } from "./review-clock";
import { findingLabel } from "./review-label";
import { ReviewVideoComparison } from "./review-video-comparison";

function MonitorSlate({
	finding,
	metadata,
	track,
}: {
	finding?: FileQcFindingItem;
	metadata: ReturnType<typeof reviewMetadata>;
	track?: ReviewTrack;
}) {
	const { t } = useT();
	const labelsByRule = useNamespace("fileQc").studio.rule;
	const { video, fps } = metadata;
	const loudness = track?.loudness;
	const labels = [
		video?.codec?.toUpperCase(),
		video?.width && video.height ? `${video.width} × ${video.height}` : null,
		fps ? `${Number(fps.toFixed(3))} fps` : null,
	].filter(Boolean);
	const Icon = finding?.category.startsWith("AUDIO")
		? AudioLines
		: video
			? Film
			: ImageOff;
	return (
		<div className="flex min-h-52 flex-col sm:min-h-72 lg:min-h-80 items-center justify-center gap-3 p-4 text-center">
			<Icon size={28} className="text-zinc-400" aria-hidden />
			<p className="wrap-anywhere font-medium text-base text-zinc-100">
				{finding
					? findingLabel(finding, labelsByRule)
					: t("fileQc.studio.summary")}
			</p>
			{labels.length ? (
				<div className="flex flex-wrap justify-center gap-x-3 gap-y-1 font-mono text-xs text-zinc-300">
					{labels.map((name) => (
						<span key={name}>{name}</span>
					))}
				</div>
			) : null}
			{loudness &&
			(loudness.integratedCentiLufs !== null ||
				loudness.truePeakCentiDbTp !== null) ? (
				<dl className="flex flex-wrap justify-center gap-6 border-zinc-700 border-t pt-3">
					{track ? (
						<div>
							<dt className="text-xs text-zinc-400">
								{t("fileQc.studio.audio")}
							</dt>
							<dd className="mt-1 font-medium text-lg text-zinc-50 tabular-nums">
								{track.stream}
							</dd>
						</div>
					) : null}
					{[
						[
							t("fileQc.studio.integrated"),
							loudness.integratedCentiLufs,
							"LUFS",
						],
						[t("fileQc.studio.truePeak"), loudness.truePeakCentiDbTp, "dBTP"],
					].map(([name, value, unit]) => (
						<div key={name}>
							<dt className="text-xs text-zinc-400">{name}</dt>
							<dd className="mt-1 font-medium text-lg text-zinc-50 tabular-nums">
								{typeof value === "number"
									? `${(value / 100).toFixed(1)} ${unit}`
									: "—"}
							</dd>
						</div>
					))}
				</dl>
			) : null}
			{finding && !finding.category.startsWith("AUDIO") ? (
				<span className="text-xs text-zinc-400">
					{t("fileQc.studio.noImage")}
				</span>
			) : null}
		</div>
	);
}

export function ReviewScreen({
	id,
	inputId,
	comparing,
	finding,
	organizationId,
	canPlay,
	initialSeconds,
	fullProgram,
	playing,
	setPlaying,
	transport,
	onPosition,
	subtitle,
	metadata,
	track,
}: {
	id: string;
	inputId?: string;
	comparing: boolean;
	finding?: FileQcFindingItem;
	organizationId?: string;
	canPlay: boolean;
	initialSeconds?: number;
	fullProgram: boolean;
	playing: boolean;
	setPlaying: (state: "single" | "compare" | undefined) => void;
	transport: Ref<IntervalTransport>;
	onPosition: (s: number) => void;
	subtitle?: ReactNode;
	metadata: ReturnType<typeof reviewMetadata>;
	track?: ReviewTrack;
}) {
	const { t } = useT();
	const labels = useNamespace("fileQc").studio.rule;
	const compareButton = useRef<HTMLButtonElement>(null);
	const previewButton = useRef<HTMLButtonElement>(null);
	const [broken, setBroken] = useState(false);
	const thumbnail =
		finding?.hasEvidenceThumbnail && organizationId
			? bindPassiveRequestUrl(
					`/api/file-qc/jobs/${id}/findings/${finding.id}/thumbnail`,
					organizationId,
				)
			: null;
	const preview = canPlay && organizationId;
	const timed = fullProgram ? undefined : finding;
	const audioStream =
		track?.stream ??
		(finding?.category.startsWith("AUDIO")
			? (finding.streamIndex ?? undefined)
			: undefined);
	return (
		<div className="flex min-w-0 flex-col bg-zinc-950">
			<div className="flex min-h-52 flex-1 items-center justify-center overflow-hidden">
				{comparing && inputId && preview && organizationId ? (
					<ReviewVideoComparison
						organizationId={organizationId}
						jobId={id}
						inputId={inputId}
						findingId={timed?.id}
						audioStream={audioStream}
						start={timed?.startSec ?? initialSeconds ?? 0}
						end={timed?.endSec ?? undefined}
						onPosition={onPosition}
						transport={transport}
						onClose={() => {
							setPlaying(undefined);
							compareButton.current?.focus();
						}}
					/>
				) : playing && preview && organizationId ? (
					<div className="w-full px-2">
						<FileQcFindingPlayback
							jobId={id}
							findingId={timed?.id}
							audioStream={audioStream}
							initialSeconds={initialSeconds}
							organizationId={organizationId}
							label={
								finding
									? findingLabel(finding, labels)
									: t("fileQc.studio.summary")
							}
							frameInterval={metadata.interval}
							transport={transport}
							onPosition={onPosition}
							onClose={() => {
								setPlaying(undefined);
								previewButton.current?.focus();
							}}
						/>
					</div>
				) : thumbnail && !broken ? (
					// biome-ignore lint/performance/noImgElement: private evidence must bypass the shared optimizer.
					<img
						src={thumbnail}
						alt={t("fileQc.thumbnail")}
						className="aspect-video max-h-96 w-full bg-black object-contain"
						onError={() => setBroken(true)}
					/>
				) : (
					<MonitorSlate finding={finding} metadata={metadata} track={track} />
				)}
			</div>
			{subtitle}
			<div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-zinc-800 border-t bg-zinc-900 px-3 py-2">
				<span className="flex flex-wrap items-center gap-2 text-xs text-zinc-300">
					{finding?.streamIndex != null ? (
						<span className="text-zinc-400">
							{t("fileQc.studio.trackNumber", { stream: finding.streamIndex })}
						</span>
					) : null}
					<span className="font-mono tabular-nums">
						{finding?.startSec != null
							? clock(finding.startSec * 1000)
							: t("fileQc.studio.global")}
						{finding?.endSec != null
							? ` – ${clock(finding.endSec * 1000)}`
							: null}
					</span>
				</span>
				{preview ? (
					<div className="flex flex-wrap gap-2">
						{inputId ? (
							<Button
								ref={compareButton}
								size="sm"
								variant="secondary"
								aria-expanded={comparing}
								onClick={() => setPlaying(comparing ? undefined : "compare")}
							>
								<SplitSquareHorizontal size={14} aria-hidden />
								{t(
									comparing
										? "fileQc.videoCompare.close"
										: "fileQc.videoCompare.open",
								)}
							</Button>
						) : null}
						<Button
							ref={previewButton}
							type="button"
							variant={playing && !comparing ? "secondary" : "default"}
							size="sm"
							aria-expanded={playing && !comparing}
							onClick={() =>
								setPlaying(playing && !comparing ? undefined : "single")
							}
						>
							{playing && !comparing ? null : <Play size={14} aria-hidden />}
							{playing && !comparing
								? t("banding.previewClose")
								: fullProgram
									? t("fileQc.studio.playProgram")
									: t("fileQc.playFinding")}
						</Button>
					</div>
				) : null}
			</div>
		</div>
	);
}
