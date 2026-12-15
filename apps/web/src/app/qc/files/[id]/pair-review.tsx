"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Columns2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { type Translator, useNamespace, useT } from "@/lib/i18n/context";
import { FileQcState } from "../file-qc-badges";
import {
	type FileQcDetail,
	type FileQcFindingItem,
	fileQcPlaybackRange,
	fileQcPlaybackVideo,
} from "../file-qc-shared";
import { AudioCorrection } from "./channel-correction";
import {
	audioLevels,
	blackStarts,
	fileProof,
	intervalCounts,
	localTrack,
	matchReport,
	videoObservations,
} from "./pair-review-data";
import { PairedLocalVideo } from "./paired-local-video";
import { clock, reviewMetadata } from "./review-clock";
import { SceneDifferences } from "./scene-panel";
import type { SubtitleTrack } from "./subtitle-track";

function measurements(job: FileQcDetail, t: Translator) {
	const { video, durationMs, fps } = reviewMetadata(job);
	const timeline = videoObservations(job);
	const levels = audioLevels(job);
	const audio = levels === "multiple" ? null : levels;
	const level = (value: number | null | undefined, unit: string) =>
		levels === "multiple"
			? t("fileQc.pairReview.multiple")
			: typeof value === "number"
				? `${(value / 100).toFixed(1)} ${unit}`
				: null;
	const counts = intervalCounts(job);
	return {
		track: localTrack(job, durationMs),
		counts,
		values: [
			video
				? [
						video.codec?.toUpperCase(),
						video.width && video.height
							? `${video.width} × ${video.height}`
							: null,
						fps ? `${Number(fps.toFixed(3))} fps` : null,
					]
						.filter(Boolean)
						.join(" · ")
				: null,
			durationMs ? clock(durationMs) : null,
			timeline?.frameCount.toLocaleString("en-US"),
			timeline ? `${timeline.timeBase.num}/${timeline.timeBase.den}` : null,
			level(audio?.integratedCentiLufs, "LUFS"),
			audio?.truePeakIsNegativeInfinity && audio.truePeakCentiDbTp === null
				? "−∞ dBTP"
				: level(audio?.truePeakCentiDbTp, "dBTP"),
			...counts.map((count) =>
				count === "excluded"
					? t("fileQc.pairReview.excluded")
					: count === null
						? null
						: count === 0
							? t("fileQc.pairReview.none")
							: t("fileQc.pairReview.count", { count }),
			),
		],
	};
}

function PairedResults({
	input,
	output,
	onInspect,
	subtitles,
	canPreview,
}: {
	input: FileQcDetail;
	output: FileQcDetail;
	onInspect?: (item: FileQcFindingItem) => void;
	subtitles?: SubtitleTrack | null;
	canPreview: boolean;
}) {
	const { t } = useT();
	const { studio, pairReview: copy } = useNamespace("fileQc");
	const [local, showLocal] = useState(false);
	const a = measurements(input, t),
		b = measurements(output, t);
	const levels = [
		copy.format,
		copy.duration,
		copy.frames,
		copy.timeBase,
		copy.loudness,
		studio.truePeak,
		studio.rule.VIDEO_BLACK,
		studio.rule.VIDEO_FREEZE,
		studio.rule.AUDIO_SILENCE,
	];
	const left = fileProof(input),
		right = fileProof(output);
	const endMs = Math.min(a.track?.endMs ?? 0, b.track?.endMs ?? 0);
	const canCompareFiles = canPreview && left && right && endMs > 0;
	const preview = (j: FileQcDetail) =>
		j.canPreviewFindings &&
		j.objectKey &&
		fileQcPlaybackVideo(j.objectKey, j.structuralProbe);
	const source = preview(input),
		result = preview(output);
	const cloud =
		result &&
		source &&
		(output.findings.length === 0 ||
			output.findings.some(
				(finding) =>
					(finding.startSec == null && finding.endSec == null) ||
					(fileQcPlaybackRange(result, finding) &&
						finding.endSec !== null &&
						finding.endSec <= source.durationSec),
			));
	return (
		<>
			<table className="w-full table-fixed border-collapse text-left text-xs tabular-nums sm:text-sm">
				<thead className="bg-zinc-900">
					<tr>
						<th
							scope="col"
							className="w-1/4 p-2 align-bottom font-normal text-zinc-400 sm:px-3"
						>
							{copy.item}
						</th>
						{[input, output].map((job, index) => (
							<th
								scope="col"
								key={job.id}
								className="space-y-1 border-zinc-800 border-l p-2 align-top font-normal sm:p-3"
							>
								<span
									className={index === 0 ? "text-sky-200" : "text-emerald-200"}
								>
									{index === 0 ? "A" : "B"} ·{" "}
									{t(
										index === 0
											? "fileQc.videoCompare.inputShort"
											: "fileQc.videoCompare.outputShort",
									)}
								</span>
								<span
									className="wrap-anywhere block font-medium text-zinc-100"
									title={job.objectKey ?? ""}
								>
									{job.objectKey?.split("/").at(-1)}
								</span>
								<FileQcState {...job} />
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{levels.map((label, i) => (
						<tr key={label} className="border-zinc-800 border-t">
							<th
								scope="row"
								className="wrap-anywhere px-2 py-1.5 font-normal text-zinc-400 sm:px-3"
							>
								{label}
							</th>
							{[a, b].map((side, n) => (
								<td
									key={n === 0 ? "input" : "output"}
									className="wrap-anywhere border-zinc-800 border-l px-2 py-1.5 text-zinc-100 sm:px-3"
								>
									{side.values[i] || (
										<span className="text-zinc-400">{copy.unknown}</span>
									)}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
			<AudioCorrection input={input} output={output} />
			<SceneDifferences input={input} output={output} select={onInspect} />
			<div className="space-y-2 border-zinc-800 border-t p-3 text-xs text-zinc-300">
				{output.nextFindingCursor ? (
					<p>
						{t("fileQc.videoCompare.outputShort")} · {studio.more}
					</p>
				) : null}
				{[a, b].some((s) => s.counts.includes("excluded")) ? (
					<p>{copy.profile}</p>
				) : null}
				{output.findings.some(
					(f) =>
						f.category === "VIDEO_TECH" &&
						f.ruleId === "OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE",
				) ? (
					<p className="text-amber-200">{copy.timeline}</p>
				) : null}
				{canCompareFiles && !cloud ? <p>{copy.noCloud}</p> : null}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<Link
						className="inline-flex items-center gap-1 text-sky-200 underline-offset-4 hover:underline"
						href={`/qc/files/${input.id}`}
					>
						{copy.report}
						<ArrowUpRight aria-hidden size={14} />
					</Link>
					{canCompareFiles ? (
						<Button
							size="sm"
							variant="secondary"
							aria-expanded={local}
							onClick={() => showLocal((v) => !v)}
						>
							{copy.local}
						</Button>
					) : null}
				</div>
			</div>
			{local && canCompareFiles && left && right ? (
				<PairedLocalVideo
					key={JSON.stringify([left, right])}
					input={left}
					output={right}
					endMs={endMs}
					marks={blackStarts(input, endMs)}
					subtitles={subtitles}
					timed={a.track?.index != null && b.track?.index != null}
				/>
			) : null}
		</>
	);
}

function LoadPair({
	job,
	inputId,
	org,
	onInspect,
	subtitles,
	canPreview,
}: {
	job: FileQcDetail;
	inputId: string;
	org: string;
	onInspect?: (item: FileQcFindingItem) => void;
	subtitles?: SubtitleTrack | null;
	canPreview: boolean;
}) {
	const { t } = useT();
	const copy = useNamespace("fileQc").pairReview;
	const query = useQuery({
		queryKey: ["file-qc-pair", org, job.id, inputId],
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }) => {
			const intake = await apiFetch<FileQcDetail>(
				`/api/file-qc/jobs/${encodeURIComponent(inputId)}`,
				{ signal, cache: "no-store" },
			);
			if (!matchReport(intake, org, inputId, "INTAKE"))
				throw new Error("Input report unavailable");
			return intake;
		},
	});
	return query.isError ? (
		<div className="flex flex-wrap items-center gap-2 px-3 pb-3">
			<p role="alert" className="text-amber-200 text-sm">
				{copy.missing}
			</p>
			<Button
				variant="secondary"
				size="sm"
				onClick={() => void query.refetch()}
			>
				{copy.retry}
			</Button>
		</div>
	) : query.data ? (
		<PairedResults
			key={JSON.stringify([org, job.id, inputId])}
			input={query.data}
			output={job}
			subtitles={subtitles}
			onInspect={onInspect}
			canPreview={canPreview}
		/>
	) : (
		<p className="p-3 text-sm text-zinc-300" role="status">
			{t("common.loading")}
		</p>
	);
}

export function PairReview({
	job,
	inputId,
	org,
	onInspect,
	subtitles,
	canPreview,
	open,
	toggle,
}: {
	job: FileQcDetail;
	inputId: string;
	org: string;
	onInspect?: (item: FileQcFindingItem) => void;
	subtitles?: SubtitleTrack | null;
	canPreview: boolean;
	open: boolean;
	toggle: () => void;
}) {
	const copy = useNamespace("fileQc").pairReview;
	if (
		!z.uuid().safeParse(inputId).success ||
		job.id === inputId ||
		job.referenceQcJobId !== inputId ||
		!matchReport(job, org, job.id, "OUTPUT")
	)
		return null;
	return (
		<section className="border-zinc-700 border-b" aria-label={copy.title}>
			<Button
				size="sm"
				variant="ghost"
				type="button"
				aria-expanded={open}
				onClick={toggle}
				className="m-1 gap-2 text-emerald-200"
			>
				<Columns2 aria-hidden size={15} />
				{open ? copy.hide : copy.open}
			</Button>
			{open ? (
				<LoadPair
					job={job}
					inputId={inputId}
					org={org}
					subtitles={subtitles}
					onInspect={onInspect}
					canPreview={canPreview}
				/>
			) : null}
		</section>
	);
}
