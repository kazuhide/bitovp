"use client";

import {
	AudioLines,
	BookOpenCheck,
	Captions,
	ChevronLeft,
	ChevronRight,
	FileUp,
	SpellCheck,
	WrapText,
	X,
} from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useNamespace, useT } from "@/lib/i18n/context";
import { ReadingControls } from "./reading-controls";
import { clock } from "./review-clock";
import { subtitleCopy } from "./subtitle-copy";
import { textDefaults } from "./subtitle-diagnostics";
import { subtitleAccept } from "./subtitle-formats";
import { readingExample, readingIssue, readingValue } from "./subtitle-reading";
import { TextSettings } from "./subtitle-settings";
import { SubtitleSpeechReview } from "./subtitle-speech-review";
import { subtitleActive } from "./subtitle-timing";
import type { SubtitleFile, SubtitleTrack } from "./subtitle-track";

const pageSize = 5;

function CueList({
	file,
	track,
	cursor,
	seek,
	timelineMs,
}: {
	track: SubtitleTrack;
	file: SubtitleFile;
	cursor: number;
	seek: (ms: number) => void;
	timelineMs: number;
}) {
	const { t, locale } = useT();
	const { reading } = file;
	const [inspectSpeech, setSpeech] = useState(false);
	const labels = subtitleCopy(locale);
	const copy = useNamespace("fileQc").reading;
	const [issues, filter] = useState(false);
	const [expanded, expand] = useState(false);
	const [offset, page] = useState<number | null>(null);
	const rows = issues ? track.flagged : track.cues;
	const active = rows.findIndex((cue) => subtitleActive(cue, cursor));
	const nearest =
		active >= 0 ? active : rows.findLastIndex((cue) => cue.from <= cursor);
	const start =
		offset !== null && offset < rows.length
			? offset
			: Math.floor(Math.max(0, nearest) / pageSize) * pageSize;
	const end = Math.min(start + pageSize, rows.length);
	return (
		<>
			<div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
				<span className="inline-flex items-center gap-1.5 text-zinc-200">
					<span aria-hidden className="size-2 rounded-sm bg-sky-300" />
					{t("fileQc.captions.count", { count: track.cues.length })}
				</span>
				<button
					type="button"
					aria-pressed={issues}
					className="flex min-h-8 items-center gap-1.5 rounded border border-zinc-700 px-2 text-zinc-200 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-300 aria-pressed:border-amber-300 aria-pressed:bg-amber-950 aria-pressed:text-amber-200"
					onClick={() => {
						filter(!issues);
						page(null);
					}}
				>
					<span aria-hidden className="h-1 w-2 bg-amber-300" />
					{t("fileQc.captions.only", { count: track.flagged.length })}
				</button>
				<Button
					variant="secondary"
					size="sm"
					aria-pressed={expanded}
					className="aria-pressed:border-sky-300 aria-pressed:text-sky-300"
					onClick={() => expand(!expanded)}
				>
					<WrapText aria-hidden size={14} />
					{t("fileQc.captions.full")}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					aria-pressed={!!reading.policy}
					className="aria-pressed:border-sky-300 aria-pressed:text-sky-300"
					onClick={() => {
						page(null);
						reading.choose(reading.policy ? null : readingExample);
					}}
				>
					<BookOpenCheck aria-hidden size={14} />
					{t("fileQc.reading.title")}
				</Button>
				<Button
					size="sm"
					type="button"
					variant="secondary"
					aria-pressed={!!track.textLimits}
					className="aria-pressed:border-sky-300 aria-pressed:text-sky-300"
					onClick={() => {
						page(null);
						file.setTextLimits(track.textLimits ? null : textDefaults);
					}}
				>
					<SpellCheck size={14} aria-hidden />
					{labels.text}
				</Button>
				<InfoHint labelFor={labels.text} text={labels.textHint} />
				<Button
					size="sm"
					type="button"
					variant="secondary"
					aria-expanded={inspectSpeech}
					className="aria-expanded:border-sky-300 aria-expanded:text-sky-300"
					onClick={() => setSpeech(!inspectSpeech)}
				>
					<AudioLines size={14} aria-hidden />
					{labels.speech}
				</Button>
				<InfoHint labelFor={labels.speech} text={labels.speechHint} />
				{!reading.policy ? (
					<span className="text-zinc-400">
						{t("fileQc.workflow.readingOff")}
					</span>
				) : null}
				{track.durationMs === null ? (
					<span className="text-amber-300">{t("fileQc.captions.unknown")}</span>
				) : null}
				{rows.length > pageSize ? (
					<div className="ml-auto flex flex-wrap items-center gap-2">
						{offset !== null ? (
							<Button size="sm" variant="ghost" onClick={() => page(null)}>
								{t("fileQc.captions.follow")}
							</Button>
						) : null}
						<span className="font-mono text-zinc-300">
							{start + 1}–{end} / {rows.length}
						</span>
						<Button
							size="icon"
							variant="secondary"
							disabled={!start}
							aria-label={t("fileQc.captions.previous")}
							onClick={() => page(start - pageSize)}
						>
							<ChevronLeft size={16} aria-hidden />
						</Button>
						<Button
							size="icon"
							variant="secondary"
							disabled={end >= rows.length}
							aria-label={t("fileQc.captions.next")}
							onClick={() => page(end)}
						>
							<ChevronRight size={16} aria-hidden />
						</Button>
					</div>
				) : null}
			</div>
			<ReadingControls track={track} reading={reading} />
			{track.textLimits ? (
				<TextSettings limits={track.textLimits} change={file.setTextLimits} />
			) : null}
			{inspectSpeech ? (
				<SubtitleSpeechReview
					file={file.speech}
					track={track}
					cursor={cursor}
					timelineMs={timelineMs}
					seek={seek}
				/>
			) : null}
			{rows.length === 0 && !reading.pending && !reading.unavailable ? (
				<p className="mt-2 text-sm text-zinc-300">
					{t(
						track.reading || track.textLimits
							? "fileQc.reading.none"
							: "fileQc.captions.empty",
					)}
				</p>
			) : null}
			<ol className="@container mt-2 divide-y divide-zinc-800">
				{rows.slice(start, end).map((cue) => {
					const { reading: measured } = cue;
					const policy = track.reading?.policy;
					const current = timelineMs > 0 && subtitleActive(cue, cursor);
					const available =
						timelineMs > 0 &&
						cue.from <= timelineMs &&
						(track.durationMs === null || cue.from < track.durationMs);
					return (
						<li key={cue.number}>
							<button
								type="button"
								aria-current={current ? "time" : undefined}
								disabled={!available}
								onClick={() => {
									if (rows.length > pageSize) page(start);
									seek(cue.from);
								}}
								className="grid w-full grid-cols-[2.5rem_minmax(0,1fr)] @2xl:grid-cols-[2.5rem_13rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-transparent border-l-2 px-2 py-2 text-left text-zinc-200 enabled:hover:bg-zinc-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-300 disabled:cursor-default aria-[current=time]:border-emerald-300 aria-[current=time]:bg-emerald-950"
							>
								<span className="font-mono text-xs text-zinc-400">
									#{cue.number}
								</span>
								<span className="flex flex-wrap gap-x-1 font-mono text-xs tabular-nums">
									<span
										className={available ? "text-sky-300" : "text-zinc-300"}
									>
										{clock(cue.from)}
									</span>
									<span>– {clock(cue.to)}</span>
								</span>
								<bdi
									dir="auto"
									className={`wrap-anywhere col-span-2 @2xl:col-span-1 whitespace-pre-wrap text-sm ${expanded ? "" : "line-clamp-3"}`}
								>
									{cue.text}
								</bdi>
								<span className="col-span-2 @2xl:col-span-1 flex @2xl:max-w-60 flex-wrap @2xl:justify-end gap-x-2 gap-y-1 text-amber-300 text-xs tabular-nums empty:hidden">
									{measured && policy ? (
										<>
											{!measured.flags.fast ? (
												<span className="text-zinc-300">
													{readingValue(measured, "fast", policy)} {copy.rate}
												</span>
											) : null}
											{measured.issues.map((key) => (
												<span key={key}>
													{readingIssue(copy, measured, key, policy)}
												</span>
											))}
										</>
									) : null}
									{cue.textIssues?.map((key) => (
										<span key={key}>{labels[key]}</span>
									))}
									{cue.overlap ? (
										<span>{t("fileQc.captions.overlap")}</span>
									) : null}
									{cue.overrun ? (
										<span>{t("fileQc.captions.overrun")}</span>
									) : null}
									{!available ? (
										<span>{t("fileQc.captions.outside")}</span>
									) : null}
								</span>
							</button>
						</li>
					);
				})}
			</ol>
		</>
	);
}

export function SubtitleReview({
	file,
	cursor,
	seek,
	timelineMs,
}: {
	file: SubtitleFile;
	cursor: number;
	seek: (ms: number) => void;
	timelineMs: number;
}) {
	const { t, locale } = useT();
	const labels = subtitleCopy(locale);
	const input = useRef<HTMLInputElement>(null);
	const pick = useRef<HTMLButtonElement>(null);
	const { track, loading, failure, load } = file;
	return (
		<section
			className="min-w-0 border-zinc-700 border-t bg-zinc-950 px-3 py-3 sm:px-4"
			aria-label={t("fileQc.captions.title")}
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<h3 className="flex items-center gap-2 font-medium text-sm text-zinc-100">
					<Captions size={17} aria-hidden className="text-sky-300" />
					{t("fileQc.captions.title")}
				</h3>
				<InfoHint
					labelFor={t("fileQc.captions.title")}
					text={labels.fileHint}
				/>
				{track ? (
					<span className="flex min-w-0 items-center gap-2 text-xs text-zinc-300">
						<span className="font-mono text-sky-300">{track.format}</span>
						<bdi className="wrap-anywhere">{track.name}</bdi>
					</span>
				) : null}
				{loading ? (
					<span role="status" className="text-xs text-zinc-300">
						{t("common.loading")}
					</span>
				) : null}

				<div className="ml-auto flex items-center gap-2">
					<input
						ref={input}
						type="file"
						hidden
						aria-label={t("fileQc.captions.title")}
						accept={subtitleAccept}
						onChange={(e) => {
							const selected = e.currentTarget.files?.[0];
							e.currentTarget.value = "";
							if (selected) load(selected);
						}}
					/>
					<Button
						ref={pick}
						variant="secondary"
						size="sm"
						onClick={() => input.current?.click()}
					>
						<FileUp aria-hidden size={14} />
						{t(track ? "fileQc.captions.replace" : "fileQc.captions.choose")}
					</Button>
					{track || loading || failure ? (
						<Button
							variant="ghost"
							size="icon"
							aria-label={t("fileQc.captions.clear")}
							onClick={() => {
								load(null);
								pick.current?.focus();
							}}
						>
							<X size={16} aria-hidden />
						</Button>
					) : null}
				</div>
			</div>
			{failure ? (
				<p role="alert" className="mt-2 text-amber-300 text-sm">
					{failure.error === "syntax"
						? labels.syntax
						: t(`fileQc.captions.error.${failure.error}`)}{" "}
					{failure.line
						? t("fileQc.captions.line", { line: failure.line })
						: null}
				</p>
			) : null}
			{track ? (
				<CueList
					file={file}
					track={track}
					cursor={cursor}
					seek={seek}
					timelineMs={timelineMs}
				/>
			) : null}
		</section>
	);
}
