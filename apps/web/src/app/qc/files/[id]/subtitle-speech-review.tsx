"use client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { clock } from "./review-clock";
import type { Alignment } from "./subtitle-alignment";
import { subtitleCopy } from "./subtitle-copy";
import { signedMs } from "./subtitle-diagnostics";
import {
	SpeechSettings,
	SubtitleSelect,
	TimingLimits,
} from "./subtitle-settings";
import { SpeechLane } from "./subtitle-speech-lane";
import type { SubtitleTrack } from "./subtitle-track";
import type { VoiceRow } from "./subtitle-voice";
import type { SpeechFile, SpeechReport } from "./use-subtitle-speech";

type Row = Alignment | VoiceRow;
type View = {
	seek: (ms: number) => void;
	timelineMs: number;
	cursor: number;
	track: SubtitleTrack;
};
type Filter = "all" | "review" | "outside" | "unmatched" | "omission";

function outside(row: Row) {
	return !!(row.delta?.startOutside || row.delta?.endOutside);
}

function matches(row: Row, filter: Filter) {
	if (filter === "outside") return outside(row);
	if (filter === "unmatched")
		return row.delta === null && row.relation !== "annotation";
	if (filter === "omission")
		return row.relation === "omission" || row.relation === "noCaption";
	if (filter === "review")
		return (
			row.relation !== "annotation" &&
			(outside(row) || row.relation === "model" || row.delta === null)
		);
	return true;
}

function MetricSummary({ summary }: { summary: SpeechReport["timing"] }) {
	const copy = subtitleCopy(useT().locale);
	return (
		<div
			role="status"
			className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-zinc-300 tabular-nums"
		>
			<span className="inline-flex items-center gap-1">
				{copy.matchCount} {summary.count}
				<InfoHint labelFor={copy.matchCount} text={copy.timingHint} />
			</span>
			{(["start", "end"] as const).map((key) => {
				const metric = summary[key];
				if (!metric) return null;
				return (
					<span key={key} className="flex flex-wrap gap-x-2">
						<strong>{copy[key]}</strong>
						<span
							className={metric.outside ? "text-amber-300" : "text-zinc-100"}
						>
							{copy[metric.pattern]}
						</span>
						<span>
							{copy.median} {signedMs(metric.offset)}
						</span>
						<span>
							{copy.percentile} {metric.p95} ms
						</span>
						{metric.driftMs !== null ? (
							<span>
								{copy.drift} {signedMs(metric.driftMs)}
							</span>
						) : null}
					</span>
				);
			})}
		</div>
	);
}

function RowView({ row, view }: { row: Row; view: View }) {
	const copy = subtitleCopy(useT().locale);
	const utterances = "speech" in row ? row.speech : row.voice;
	const first = utterances[0],
		cue = row.cues[0];
	const confidence = "confidence" in row ? row.confidence : null;
	const delta = row.delta;
	const transcripts =
		"speech" in row ? row.speech.map((s) => s.text).join(" ") : "";
	const translations =
		"speech" in row && view.track.speech?.mode !== "same"
			? row.speech
					.map((s) => s.translation)
					.filter(Boolean)
					.join(" ")
			: "";
	const target = (label: string, ms: number) => (
		<button
			type="button"
			aria-label={`${copy.jump} ${label} ${clock(ms)}`}
			disabled={
				ms >= view.timelineMs ||
				(view.track.durationMs !== null && ms >= view.track.durationMs)
			}
			className="min-h-8 w-fit rounded-sm text-left font-mono text-sky-300 text-xs tabular-nums hover:underline focus-visible:outline-2 focus-visible:outline-emerald-300 disabled:text-zinc-500"
			onClick={() => view.seek(ms)}
		>
			{clock(ms)}
		</button>
	);
	return (
		<li className="grid @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(10rem,auto)] grid-cols-1 items-start gap-x-4 gap-y-1 py-2 text-sm text-zinc-100">
			<div className="min-w-0">
				<div className="flex min-h-8 flex-wrap items-center gap-x-2 text-emerald-300 text-xs">
					{copy.voice} {first ? target(copy.voice, first.from) : "—"}
					{confidence !== null ? (
						<span className="text-zinc-300">
							{copy.confidenceLabel} {Number((confidence * 100).toFixed(2))}%
						</span>
					) : null}
				</div>
				{transcripts ? (
					<bdi dir="auto" className="wrap-anywhere block whitespace-pre-wrap">
						{transcripts}
					</bdi>
				) : null}
				{translations ? (
					<bdi dir="auto" className="wrap-anywhere block text-xs text-zinc-300">
						{translations}
					</bdi>
				) : null}
			</div>
			<div className="min-w-0">
				<div className="flex min-h-8 flex-wrap items-center gap-x-2 text-sky-300 text-xs">
					{copy.caption}{" "}
					{cue
						? "#" +
							cue.number +
							(row.cues.length > 1 ? `–${row.cues.at(-1)?.number}` : "")
						: null}{" "}
					{cue ? target(copy.caption, cue.from) : "—"}
				</div>
				{row.cues.slice(0, 4).map((item) => (
					<bdi
						key={item.number}
						dir="auto"
						className="wrap-anywhere block whitespace-pre-wrap"
					>
						{item.text}
					</bdi>
				))}
				{row.cues.length > 4 ? <span>+{row.cues.length - 4}</span> : null}
			</div>
			<div className="flex flex-wrap @2xl:flex-col gap-x-2 gap-y-1 @2xl:pt-2 text-xs tabular-nums">
				<span
					className={
						matches(row, "review") ? "text-amber-300" : "text-zinc-300"
					}
				>
					{copy[row.relation]}
				</span>
				{delta ? (
					<>
						<span className={delta.startOutside ? "text-amber-300" : ""}>
							{copy.start} {signedMs(delta.startMs)}
						</span>
						<span className={delta.endOutside ? "text-amber-300" : ""}>
							{copy.end} {signedMs(delta.endMs)}
						</span>
					</>
				) : (
					<span className="text-zinc-400">{copy.noOffset}</span>
				)}
			</div>
		</li>
	);
}

const options: Filter[] = ["all", "review", "outside", "unmatched", "omission"];
const pageSize = 4;
function Results({
	file,
	report,
	view,
}: {
	file: SpeechFile;
	report: SpeechReport;
	view: View;
}) {
	const copy = subtitleCopy(useT().locale);
	const [filter, change] = useState<Filter>("all");
	const [source, switchTo] = useState<"transcript" | "audio">("transcript");
	const [offset, page] = useState(0);
	const both = !!(report.alignment.length && report.audio);
	const selected = both ? source : report.audio ? "audio" : "transcript";
	const rows = selected === "audio" ? report.activity : report.alignment;
	const filtered = useMemo(
		() => rows.filter((row) => matches(row, filter)),
		[rows, filter],
	);
	const start = offset < filtered.length ? offset : 0;
	const end = Math.min(start + pageSize, filtered.length);
	const choices = useMemo(
		() =>
			options.map((key) => ({
				key,
				text: `${copy[key]} (${rows.filter((item) => matches(item, key)).length})`,
			})),
		[copy, rows],
	);
	return (
		<>
			<div className="mt-3 grid @2xl:grid-cols-4 @md:grid-cols-2 gap-2">
				{both ? (
					<SubtitleSelect
						label={copy.source}
						hint={copy.sourceHint}
						value={source}
						choices={
							[
								{ key: "transcript", text: copy.transcript },
								{ key: "audio", text: copy.audio },
							] as const
						}
						change={(value) => {
							switchTo(value);
							page(0);
						}}
					/>
				) : null}
				<SubtitleSelect
					label={copy.results}
					hint={copy.filterHint}
					value={filter}
					choices={choices}
					change={(value) => {
						change(value);
						page(0);
					}}
				/>
				<TimingLimits file={file} />
			</div>
			<MetricSummary
				summary={selected === "audio" ? report.acousticTiming : report.timing}
			/>
			<SpeechLane {...view} report={report} />
			<div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-300">
				{selected === "audio" ? copy.audio : copy.relation}
				<InfoHint
					text={selected === "audio" ? copy.audioHint : copy.relationsHint}
					labelFor={copy.relation}
				/>
				{filtered.length ? (
					<span className="ml-auto tabular-nums">
						{start + 1}–{end} / {filtered.length}
					</span>
				) : (
					<span>{copy.noMatches}</span>
				)}
				{filtered.length > pageSize ? (
					<>
						<Button
							type="button"
							size="icon"
							variant="secondary"
							aria-label={copy.prev}
							disabled={!start}
							onClick={() => page(start - pageSize)}
						>
							<ChevronLeft size={16} aria-hidden />
						</Button>
						<Button
							type="button"
							size="icon"
							variant="secondary"
							aria-label={copy.next}
							disabled={end >= filtered.length}
							onClick={() => page(end)}
						>
							<ChevronRight size={16} aria-hidden />
						</Button>
					</>
				) : null}
			</div>
			<ol className="divide-y divide-zinc-700">
				{filtered.slice(start, end).map((row) => (
					<RowView key={rowKey(row)} row={row} view={view} />
				))}
			</ol>
		</>
	);
}

function rowKey(row: Row) {
	return [
		row.cues[0]?.number,
		"speech" in row ? row.speech[0]?.number : row.voice[0]?.from,
	].join("/");
}

export function SubtitleSpeechReview({
	file,
	...view
}: View & { file: SpeechFile }) {
	const report = file.report;
	return (
		<div className="@container mt-3 min-w-0 rounded-md border border-zinc-700 bg-zinc-900 p-3">
			<SpeechSettings file={file} />
			{report && (report.alignment.length > 0 || report.audio) ? (
				<Results file={file} view={view} report={report} />
			) : null}
		</div>
	);
}
