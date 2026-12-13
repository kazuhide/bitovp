import {
	AudioLines,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	LocateFixed,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import type { FileQcDetail } from "../file-qc-shared";
import { audioSyncEvidence, silenceOverlaps } from "./audio-sync-data";
import { clock, type ReviewTrack } from "./review-clock";
import type { SubtitleTrack } from "./subtitle-track";

type Props = {
	job: Pick<
		FileQcDetail,
		"id" | "status" | "mode" | "objectKey" | "structuralProbe" | "signalSummary"
	>;
	track: ReviewTrack | undefined;
	subtitles: Pick<SubtitleTrack, "cues"> | null;
	cursor: number;
	timelineMs: number;
	seek: (ms: number) => void;
};

type Evidence = ReturnType<typeof audioSyncEvidence>;
const edges = ["start", "end"] as const;
const signed = (value: number | null) =>
	value === null ? "—" : `${value > 0 ? "+" : ""}${value} ms`;

function OffsetMeter({ evidence }: { evidence: Evidence }) {
	const { t } = useT();
	if (!evidence?.delta || evidence.videoIndex === undefined)
		return <p className="text-zinc-400">{t("fileQc.audioSync.missing")}</p>;
	const { delta, videoIndex } = evidence;
	const scale = Math.max(
		100,
		Math.abs(delta.startMs),
		Math.abs(delta.endMs ?? 0),
	);
	return (
		<div className="min-w-0 space-y-2">
			<div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2">
				<div className="col-start-2 grid min-w-0 grid-cols-[1fr_auto_1fr] items-end gap-1 wrap-anywhere font-mono text-[11px] text-zinc-400">
					<span>−{scale}</span>
					<span className="font-sans text-sky-200">
						{t("fileQc.audioSync.video", { stream: videoIndex })}
					</span>
					<span className="text-end">+{scale} ms</span>
				</div>
				{edges.map((edge) => {
					const value = delta[`${edge}Ms`];
					const pct = (50 * (value ?? 0)) / scale;
					return (
						<div
							key={edge}
							className="col-span-full grid grid-cols-subgrid items-center"
						>
							<span className="text-zinc-300">
								{t(`fileQc.audioSync.${edge}`)}
							</span>
							<div
								aria-hidden="true"
								className="relative h-2 rounded-sm bg-zinc-800"
							>
								<span className="absolute top-1/2 left-1/2 h-4 w-px -translate-y-1/2 bg-sky-300" />
								{value !== null ? (
									<>
										<span
											className="absolute inset-y-0 bg-emerald-400/50"
											style={{
												left: `${50 + Math.min(0, pct)}%`,
												width: `${Math.abs(pct)}%`,
											}}
										/>
										<span
											className="absolute top-1/2 size-2.5 -translate-1/2 rounded-full border-2 border-zinc-950 bg-emerald-300"
											style={{ left: `${50 + pct}%` }}
										/>
									</>
								) : null}
							</div>
							<span className="text-end text-zinc-200">
								{value === null
									? "—"
									: t(
											value < 0
												? "fileQc.audioSync.lead"
												: value > 0
													? "fileQc.audioSync.lag"
													: "fileQc.audioSync.match",
										)}
							</span>
						</div>
					);
				})}
			</div>
			<p className="text-zinc-400">{t("fileQc.audioSync.basis")}</p>
		</div>
	);
}

const pageSize = 3;
function OverlapList({
	silence,
	subtitles,
	seek,
	cursor,
	timelineMs,
}: Pick<Props, "subtitles" | "cursor" | "seek" | "timelineMs"> & {
	silence: NonNullable<Evidence>["silence"];
}) {
	const { t } = useT();
	const durationId = useId();
	const [page, setPage] = useState(0);
	const cues = subtitles?.cues;
	const rows = useMemo(
		() => (silence && cues ? silenceOverlaps(cues, silence) : []),
		[silence, cues],
	);
	// One stroke per first overlap on the shared timeline. Keep the path static during playback.
	const markers = useMemo(
		() =>
			rows
				.filter(({ at }) => at >= 0 && at < timelineMs)
				.map(({ at }) => `M${(1000 * at) / timelineMs} 0v8`)
				.join(""),
		[rows, timelineMs],
	);
	const pages = Math.ceil(rows.length / pageSize);
	const current = Math.max(0, Math.min(page, pages - 1));
	const visibleRows = rows.slice(current * pageSize, (current + 1) * pageSize);
	// Several captions can meet the same silence boundary.
	const activeCue = visibleRows.find((row) => row.at === cursor)?.number;
	return (
		<div className="min-w-0 space-y-1.5">
			<div className="flex flex-wrap items-center gap-2">
				<h4 className="font-medium text-zinc-200">
					{t("fileQc.audioSync.overlap")}
				</h4>
				{rows.length > 1 ? (
					<span className="text-amber-200">
						{t("fileQc.audioSync.count", { count: rows.length })}
					</span>
				) : null}
				{pages > 1 ? (
					<div className="ml-auto flex items-center gap-2">
						<Button
							variant="secondary"
							size="icon"
							aria-label={t("fileQc.audioSync.previous")}
							disabled={!current}
							onClick={() => setPage(current - 1)}
						>
							<ChevronLeft aria-hidden="true" className="size-4" />
						</Button>
						<span aria-live="polite" className="font-mono text-zinc-300">
							{current + 1} / {pages}
						</span>
						<Button
							variant="secondary"
							size="icon"
							aria-label={t("fileQc.audioSync.next")}
							disabled={current + 1 >= pages}
							onClick={() => setPage(current + 1)}
						>
							<ChevronRight aria-hidden="true" className="size-4" />
						</Button>
					</div>
				) : null}
			</div>
			{markers ? (
				<div aria-hidden="true" className="relative h-2 bg-zinc-800">
					<svg
						className="h-full w-full text-amber-200"
						preserveAspectRatio="none"
						viewBox="0 0 1000 8"
						aria-hidden="true"
					>
						<path
							d={markers}
							stroke="currentColor"
							strokeWidth="2"
							vectorEffect="non-scaling-stroke"
						/>
					</svg>
					{cursor >= 0 && cursor <= timelineMs ? (
						<span
							className="absolute top-1/2 h-3 w-px -translate-y-1/2 bg-sky-200"
							style={{ left: `${(100 * cursor) / timelineMs}%` }}
						/>
					) : null}
				</div>
			) : null}
			{visibleRows.map(({ number, at, ms }) => (
				<button
					key={number}
					type="button"
					aria-label={t("fileQc.audioSync.jump", {
						cue: number,
						time: clock(at),
					})}
					aria-describedby={`${durationId}-${number}`}
					aria-current={number === activeCue ? "time" : undefined}
					disabled={!(at >= 0 && at < timelineMs)}
					onClick={() => seek(at)}
					className="flex min-h-9 w-full flex-wrap items-center gap-x-2 rounded-sm bg-zinc-900 px-2 font-mono text-zinc-200 hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:opacity-60 aria-current:bg-emerald-950"
				>
					<span className="text-zinc-400">#{number}</span>
					<span>{clock(at)}</span>
					<span
						id={`${durationId}-${number}`}
						className="ml-auto text-amber-200"
					>
						{ms} ms
					</span>
					<LocateFixed
						aria-hidden="true"
						className="size-3.5 text-emerald-300"
					/>
				</button>
			))}
			<p className="text-zinc-400">
				{t(
					!silence
						? "fileQc.audioSync.missingSilence"
						: !cues
							? "fileQc.audioSync.noTrack"
							: !rows.length
								? "fileQc.audioSync.none"
								: "fileQc.audioSync.hint",
				)}
			</p>
		</div>
	);
}

export function AudioSync({
	job,
	track,
	subtitles,
	cursor,
	seek,
	timelineMs,
}: Props) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const id = useId();
	const { structuralProbe, signalSummary } = job;
	const { ordinal, stream } = track ?? {};
	const visible =
		job.status === "FINISHED" &&
		job.mode !== "FAST_STRUCTURAL" &&
		!!job.objectKey;
	const evidence = useMemo(
		() =>
			visible && ordinal !== undefined && stream !== undefined
				? audioSyncEvidence(structuralProbe, signalSummary, { ordinal, stream })
				: null,
		[structuralProbe, signalSummary, visible, ordinal, stream],
	);
	if (!visible || !track) return null;
	return (
		<section
			aria-label={t("fileQc.audioSync.title")}
			className="@container border-zinc-800 border-t bg-zinc-950 text-xs"
		>
			<button
				type="button"
				aria-label={t("fileQc.audioSync.title")}
				aria-controls={id}
				aria-describedby={`${id}-track ${id}-start ${id}-end`}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="flex min-h-11 w-full items-center gap-x-2 px-3 py-2 text-zinc-100 hover:bg-zinc-900 focus-visible:outline-2 focus-visible:outline-emerald-400 focus-visible:-outline-offset-2"
			>
				<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<span className="flex items-center gap-2 font-semibold">
						<AudioLines
							aria-hidden="true"
							className="size-4 text-emerald-300"
						/>
						{t("fileQc.audioSync.title")}
					</span>
					<span className="flex flex-wrap gap-x-3 gap-y-1">
						<span className="text-zinc-400" id={`${id}-track`}>
							{t("fileQc.audioSync.track", { stream: track.stream })}
						</span>
						<span className="flex flex-wrap gap-x-3">
							{edges.map((edge) => (
								<span key={edge} id={`${id}-${edge}`} className="text-zinc-400">
									{t(`fileQc.audioSync.${edge}`)}{" "}
									<span className="font-mono text-zinc-100">
										{signed(evidence?.delta?.[`${edge}Ms`] ?? null)}
									</span>
								</span>
							))}
						</span>
					</span>
				</span>
				<ChevronDown
					className={
						open
							? "ml-auto size-4 shrink-0 rotate-180"
							: "ml-auto size-4 shrink-0"
					}
					aria-hidden="true"
				/>
			</button>
			<div id={id} hidden={!open}>
				{open ? (
					<div className="grid gap-4 px-3 pt-1 pb-3 @3xl:grid-cols-2">
						<OffsetMeter evidence={evidence} />
						<OverlapList
							key={`${job.id}-${track.ordinal}-${!!subtitles}`}
							silence={evidence?.silence ?? null}
							subtitles={subtitles}
							cursor={cursor}
							seek={seek}
							timelineMs={timelineMs}
						/>
					</div>
				) : null}
			</div>
		</section>
	);
}
