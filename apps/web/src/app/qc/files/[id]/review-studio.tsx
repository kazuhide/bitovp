"use client";

import { useQuery } from "@tanstack/react-query";
import { FileDown, Maximize, Minimize } from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useNamespace, useT } from "@/lib/i18n/context";
import type { FileQcAudioSeries } from "../file-qc-series";
import {
	type FileQcDetail,
	type FileQcFindingItem,
	fileQcPlaybackRange,
	fileQcPlaybackVideo,
} from "../file-qc-shared";
import { AudioSync } from "./audio-sync";
import { BurninLocal } from "./burnin-local";
import { ChannelReview } from "./channel-review";
import { PairReview } from "./pair-review";
import { blackContext } from "./pair-review-data";
import {
	clock,
	intervalOf,
	playbackCursor,
	reviewMetadata,
} from "./review-clock";
import { ReviewEvidence, timedEvidence } from "./review-evidence";
import { ReviewOverview, ReviewReason } from "./review-insights";
import { findingLabel } from "./review-label";
import { ReviewNavigator } from "./review-navigator";
import { pending, priorityGroups, reviewQueue } from "./review-priority";
import { reviewAudioKey } from "./review-reference";
import { ReviewScreen } from "./review-screen";
import { downloadReviewSummary } from "./review-summary";
import { ReviewTimeline, useReviewWindow } from "./review-timeline";

import { ScenePanel } from "./scene-panel";
import { SubtitleReadout } from "./subtitle-lane";
import { SubtitleReview } from "./subtitle-review";
import { useSubtitleTrack } from "./subtitle-track";

export { reviewAudioKey };

type Props = {
	job: FileQcDetail;
	findings: FileQcFindingItem[];
	more?: ReactNode;
	saved?: FileQcFindingItem;
	summaryPending?: "refresh" | "pending";
	organizationId?: string;
	canPreview: boolean;
	failedSaves: FileQcFindingItem[];
	renderDetail: (item: FileQcFindingItem) => ReactNode;
};
export function ReviewStudio({
	job,
	findings,
	organizationId,
	canPreview,
	failedSaves,
	more,
	saved,
	summaryPending,
	renderDetail,
}: Props) {
	const { t, locale } = useT();
	const fileQc = useNamespace("fileQc");
	const labelsByRule = fileQc.studio.rule;
	const panel = useRef<HTMLDivElement>(null);
	const [expanded, expand] = useState(false);
	const [enabled, enable] = useState(false);
	useEffect(() => {
		enable(
			Boolean(document.fullscreenEnabled && panel.current?.requestFullscreen),
		);
		const changed = () => expand(document.fullscreenElement === panel.current);
		document.addEventListener("fullscreenchange", changed);
		return () => document.removeEventListener("fullscreenchange", changed);
	}, []);
	const monitor = useRef<HTMLDivElement>(null);
	const [showEvidence, setShowEvidence] = useState(false);
	const [showPair, setShowPair] = useState(false);
	const [onlyOpen, setOpen] = useState(false);
	const [severity, filter] = useState("");
	const [selectedId, setSelectedId] = useState<string>();
	const [preview, setPreview] = useState<{
		jobId: string;
		organizationId?: string;
		findingId?: string;
		initialSeconds?: number;
		compareId?: string;
	}>();
	const [override, choose] = useState<{ id?: string; ordinal: number }>();
	const [clockAt, setPosition] = useState<{ finding?: string; ms: number }>();
	const transport = useRef<IntervalTransport>(null);
	const meta = useMemo(() => reviewMetadata(job), [job]);
	const scope =
		job.status === "FINISHED" &&
		job.mode !== "FAST_STRUCTURAL" &&
		organizationId &&
		job.objectKey
			? JSON.stringify([organizationId, job.id])
			: null;
	const subtitles = useSubtitleTrack(scope, meta.durationMs, job.id);
	let summaryBlocked: string | null = null;
	if (summaryPending) summaryBlocked = t(`fileQc.captions.${summaryPending}`);
	else if (failedSaves.length) summaryBlocked = t("fileQc.captions.pending");
	else if (more) summaryBlocked = t("fileQc.captions.incomplete");
	else if (subtitles.failure) summaryBlocked = t("fileQc.captions.retry");
	else if (subtitles.reading.pending)
		summaryBlocked = t("fileQc.reading.waiting");
	else if (subtitles.reading.unavailable)
		summaryBlocked = t("fileQc.reading.unavailable");
	const [priority, prioritize] = useState(true);
	const indexed = useMemo(() => priorityGroups(findings), [findings]);
	const queue = useMemo(
		() => (priority ? reviewQueue(findings) : findings),
		[findings, priority],
	);
	const items = useMemo(
		() =>
			queue.filter(
				(item) =>
					(!severity || item.severity === severity) &&
					(!onlyOpen || pending(item)),
			),
		[queue, severity, onlyOpen],
	);
	const openCount = findings.filter(
		(item) => item.reviewStatus === "OPEN",
	).length;
	const selected = items.find((item) => item.id === selectedId) ?? items[0];
	const related = selected
		? (indexed.groups.get(selected)?.rows.filter((row) => row !== selected) ??
			[])
		: [];
	const hints = selected
		? blackContext(selected, findings, meta.durationMs)
		: [];
	const evidence = useMemo(
		() =>
			job.status === "FINISHED" && organizationId
				? timedEvidence(items)
				: undefined,
		[job.status, organizationId, items],
	);
	const stripOpen = showEvidence && !!evidence?.rows.length;
	const inventory =
		job.status === "FINISHED" && job.objectKey && organizationId
			? meta.tracks
			: [];
	const targetAudio =
		selected?.category.startsWith("AUDIO") && selected.streamIndex != null;
	const tracks =
		targetAudio &&
		selected?.startSec != null &&
		selected.endSec != null &&
		job.canPreviewFindings &&
		canPreview
			? inventory.filter((row) => row.stream === selected.streamIndex)
			: inventory;
	const track =
		(override && override.id === selected?.id
			? tracks.find((row) => row.ordinal === override.ordinal)
			: undefined) ??
		tracks.find((row) => row.stream === selected?.streamIndex) ??
		(targetAudio ? undefined : tracks[0]);
	const series = useQuery({
		queryKey: [...reviewAudioKey(organizationId, job.id), track?.ordinal],
		enabled: Boolean(track),
		retry: false,
		staleTime: Infinity,
		gcTime: 0,
		queryFn: async ({ signal }) => {
			if (!track) throw new Error("No recorded stream");
			const data = await apiFetch<FileQcAudioSeries>(
				`/api/file-qc/jobs/${job.id}?series=audio&track=${track.ordinal}`,
				{ signal },
			);
			if (
				data.track !== track.ordinal ||
				data.streamIndex !== track.stream ||
				!Array.isArray(data.loudness) ||
				!Array.isArray(data.phase)
			)
				throw new Error("Audio measurement mismatch");
			return data;
		},
	});
	const video =
		canPreview && organizationId && job.canPreviewFindings && job.objectKey
			? fileQcPlaybackVideo(job.objectKey, job.structuralProbe)
			: null;
	const fullProgram =
		!selected || (selected.startSec == null && selected.endSec == null);
	const canPlay = Boolean(
		video &&
			(fullProgram || (selected && fileQcPlaybackRange(video, selected))),
	);
	const inputId =
		job.direction === "OUTPUT"
			? (job.referenceQcJobId ?? undefined)
			: undefined;
	const play =
		canPlay &&
		preview !== undefined &&
		preview.findingId === selected?.id &&
		preview.jobId === job.id &&
		preview.organizationId === organizationId &&
		(!preview.compareId || preview.compareId === inputId);
	const compare = play && !!preview?.compareId;
	const select = useCallback((item: FileQcFindingItem) => {
		setPreview(undefined);
		setSelectedId(item.id);
		setPosition(undefined);
		choose(undefined);
	}, []);
	const openFinding = (finding: FileQcFindingItem) => {
		filter("");
		setOpen(false);
		setShowPair(false);
		select(finding);
		monitor.current?.scrollIntoView?.({ block: "start" });
		monitor.current?.focus({ preventScroll: true });
	};
	// A tag may end before the last measured media event. Extending this
	// display domain does not extend the version-bound playback window.
	const duration = useMemo(() => {
		let end = meta.durationMs ?? 0;
		for (const item of findings)
			end = Math.max(end, intervalOf(item, Number.MAX_SAFE_INTEGER)?.to ?? 0);
		const data = series.data;
		return Math.max(
			end,
			data?.loudness.at(-1)?.atMs ?? 0,
			data?.phase.at(-1)?.atMs ?? 0,
		);
	}, [meta.durationMs, findings, series.data]);
	const view = useReviewWindow(selected, duration, canPlay);
	const requested =
		(clockAt?.finding === selected?.id ? clockAt?.ms : undefined) ??
		view.interval?.from ??
		0;
	const cursor = Math.max(
		view.domain.from,
		Math.min(requested, view.domain.to),
	);
	function seek(ms: number) {
		if (play && !transport.current?.seek(ms / 1000)) setPreview(undefined);
		setPosition({ finding: selected?.id, ms });
	}
	const onPosition = useCallback(
		(s: number) =>
			setPosition({
				finding: selected?.id,
				ms: playbackCursor(s),
			}),
		[selected?.id],
	);
	return (
		<section
			aria-label={t("fileQc.detail")}
			ref={panel}
			className="overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 fullscreen:overflow-y-auto fullscreen:rounded-none"
		>
			{failedSaves.map((item) => (
				<div
					role="alert"
					key={item.id}
					className="flex flex-wrap items-center gap-3 border-red-400/40 border-b bg-red-950/50 px-3 py-2 text-red-200 text-sm"
				>
					<button
						type="button"
						onClick={() => {
							filter("");
							setOpen(false);
							select(item);
						}}
						className="wrap-anywhere font-medium underline underline-offset-4"
					>
						{findingLabel(item, labelsByRule)} ·{" "}
						{item.startSec === null
							? t("fileQc.studio.global")
							: clock(item.startSec * 1000)}
					</button>
					{t("fileQc.reviewFailed")}
				</div>
			))}
			{scope && <ReviewOverview job={job} items={findings} more={!!more} />}
			{inputId && organizationId && scope ? (
				<PairReview
					key={JSON.stringify([scope, inputId])}
					job={{
						...job,
						findings,
						nextFindingCursor: more ? job.nextFindingCursor : undefined,
					}}
					inputId={inputId}
					org={organizationId}
					canPreview={canPreview}
					subtitles={subtitles.track}
					onInspect={openFinding}
					open={showPair}
					toggle={() => {
						setPreview(undefined);
						setShowPair((value) => !value);
					}}
				/>
			) : null}
			{scope && (
				<ScenePanel items={findings} more={!!more} select={openFinding} />
			)}
			<div
				tabIndex={-1}
				ref={monitor}
				className="grid min-w-0 divide-y divide-zinc-700 lg:grid-cols-[minmax(0,1.8fr)_minmax(18rem,1fr)] lg:divide-x lg:divide-y-0"
			>
				<ReviewScreen
					key={JSON.stringify([organizationId, job.id, selected?.id, inputId])}
					inputId={inputId}
					comparing={compare}
					id={job.id}
					finding={selected}
					organizationId={organizationId}
					metadata={meta}
					track={track}
					canPlay={canPlay}
					fullProgram={fullProgram}
					initialSeconds={preview?.initialSeconds}
					playing={play}
					setPlaying={(state) => {
						if (state) setShowPair(false);
						setPreview(
							state
								? {
										jobId: job.id,
										organizationId,
										findingId: selected?.id,
										initialSeconds: fullProgram ? cursor / 1000 : undefined,
										compareId: state === "compare" ? inputId : undefined,
									}
								: undefined,
						);
						if (state) setPosition(undefined);
					}}
					transport={transport}
					onPosition={onPosition}
					subtitle={
						subtitles.track && duration > 0 ? (
							<SubtitleReadout
								track={subtitles.track}
								cursor={cursor}
								playing={play}
							/>
						) : null
					}
				/>
				<ReviewNavigator
					priority={priority}
					onPriority={() => {
						prioritize(!priority);
						setSelectedId(undefined);
						setPosition(undefined);
						setPreview(undefined);
						choose(undefined);
					}}
					jobId={job.id}
					organizationId={stripOpen ? undefined : organizationId}
					items={items}
					selected={selected}
					select={select}
					severity={severity}
					expand={
						enabled ? (
							<Button
								aria-label={t(
									expanded ? "fileQc.studio.exit" : "fileQc.studio.fullScreen",
								)}
								variant="ghost"
								size="icon"
								onClick={() => {
									const action = expanded
										? document.exitFullscreen()
										: panel.current?.requestFullscreen();
									void action?.catch(() => enable(false));
								}}
							>
								{expanded ? (
									<Minimize aria-hidden size={16} />
								) : (
									<Maximize aria-hidden size={16} />
								)}
							</Button>
						) : null
					}
					onlyOpen={onlyOpen}
					toggleOpen={() => {
						setOpen((v) => !v);
						setSelectedId(undefined);
						setPosition(undefined);
						setPreview(undefined);
						choose(undefined);
					}}
					hasFindings={findings.length > 0}
					more={more}
					filter={(value) => {
						setSelectedId(undefined);
						setPosition(undefined);
						setPreview(undefined);
						choose(undefined);
						filter(value);
					}}
				/>
			</div>
			{scope && selected ? (
				<ReviewReason
					item={selected}
					related={related}
					job={job}
					open={openFinding}
				/>
			) : null}
			{organizationId && evidence && evidence.rows.length > 0 ? (
				<ReviewEvidence
					evidence={evidence}
					duration={duration}
					jobId={job.id}
					organizationId={organizationId}
					open={stripOpen}
					toggle={() => setShowEvidence((v) => !v)}
					selected={selected}
					select={select}
					compareVideo={inputId ? video : null}
					onCompare={(item) => {
						if (!inputId || !video || !fileQcPlaybackRange(video, item)) return;
						monitor.current?.scrollIntoView?.({ block: "start" });
						// An already mounted pair keeps playing at its current time. Do
						// not reset the shared cursor or audio selection underneath it.
						if (compare && selected === item) return;
						setShowPair(false);
						select(item);
						setPreview({
							jobId: job.id,
							organizationId,
							findingId: item.id,
							compareId: inputId,
						});
					}}
				/>
			) : null}
			{scope ? (
				<AudioSync
					job={job}
					track={track}
					subtitles={subtitles.track}
					cursor={cursor}
					timelineMs={duration}
					seek={(at) => {
						if (at < view.domain.from || at >= view.domain.to)
							view.setZoom(false);
						seek(at);
					}}
				/>
			) : null}
			{duration > 0 || tracks.length > 0 ? (
				<ReviewTimeline
					profile={job.profileSnapshot}
					view={view}
					subtitles={scope ? subtitles : undefined}
					reference={
						job.direction === "OUTPUT" &&
						job.referenceQcJobId &&
						organizationId &&
						track &&
						series.data &&
						!series.isError
							? {
									outputId: job.id,
									inputId: job.referenceQcJobId,
									organizationId,
									outputTrack: track.ordinal,
								}
							: undefined
					}
					durationMs={duration}
					items={items}
					selected={selected}
					select={select}
					cursor={cursor}
					seek={seek}
					tracks={tracks}
					track={track}
					choose={(ordinal) => choose({ id: selected?.id, ordinal })}
					data={track ? series.data : undefined}
					failed={!!track && series.isError}
					loading={!!track && series.isPending}
				/>
			) : (
				<>
					<p className="border-zinc-800 border-t p-3 text-xs text-zinc-400">
						{t("fileQc.studio.notTimed")}
					</p>
					{scope ? (
						<SubtitleReview
							file={subtitles}
							cursor={cursor}
							timelineMs={duration}
							seek={seek}
						/>
					) : null}
				</>
			)}
			{job.status === "FINISHED" && findings.length > 0 ? (
				<p
					role="status"
					className="flex flex-wrap gap-x-3 border-zinc-700 border-t px-3 py-2 text-sm text-zinc-200"
				>
					{saved ? (
						<span className="wrap-anywhere text-emerald-300">
							{t("fileQc.workflow.savedReview", {
								name: findingLabel(saved, labelsByRule),
								status: t(`fileQc.review.${saved.reviewStatus}`),
							})}
						</span>
					) : selected ? (
						<span className="wrap-anywhere">
							{findingLabel(selected, labelsByRule)} ·{" "}
							{t(`fileQc.review.${selected.reviewStatus}`)}
						</span>
					) : null}
					<span>
						{t(more ? "fileQc.workflow.openLoaded" : "fileQc.workflow.open", {
							count: findings.filter(pending).length,
						})}
					</span>
					<span>
						{t("fileQc.verdictLabel")} ·{" "}
						{job.verdict
							? t(`fileQc.verdict.${job.verdict}`)
							: t("fileQc.notAssessed")}
					</span>
				</p>
			) : null}
			{selected ? (
				<section
					className="border-zinc-700 border-t bg-zinc-900"
					aria-label={t("fileQc.studio.selected")}
				>
					{hints.length ? (
						<p className="border-zinc-800 border-b bg-zinc-950 px-3 py-2 text-sm text-zinc-200">
							{hints
								.map((key) => fileQc.pairReview[key])
								.join(locale === "ja" ? "" : " ")}
							{more ? (
								<span className="ml-1 text-xs text-zinc-400">
									{fileQc.pairReview.scope}
								</span>
							) : null}
						</p>
					) : null}

					{renderDetail(selected)}
				</section>
			) : null}
			{scope && organizationId && track ? (
				<ChannelReview
					beforeListen={() => setPreview(undefined)}
					priority={selected?.ruleId === "AUDIO_TRUE_PEAK"}
					job={job}
					track={track}
					cursor={cursor}
					seek={(ms) => {
						if (ms < view.domain.from || ms >= view.domain.to)
							view.setZoom(false);
						seek(ms);
					}}
					org={organizationId}
					canPreview={canPreview}
				/>
			) : null}
			{scope && canPreview && organizationId ? (
				<BurninLocal
					key={scope}
					job={job}
					org={organizationId}
					subtitles={subtitles.track}
					cursor={cursor}
					seek={(at) => {
						if (at < view.domain.from || at >= view.domain.to)
							view.setZoom(false);
						seek(at);
					}}
				/>
			) : null}
			{scope ? (
				<div className="flex flex-wrap items-center justify-between gap-2 border-zinc-700 border-t bg-zinc-900 px-3 py-2 sm:px-4">
					<span
						className={
							summaryBlocked
								? "text-amber-300 text-xs"
								: "text-xs text-zinc-300"
						}
					>
						{!summaryBlocked && !subtitles.loading ? (
							<span className="block font-medium">
								{t("fileQc.workflow.exportScope", {
									count: findings.length,
									reviewed: findings.length - openCount,
								})}
							</span>
						) : null}
						{summaryBlocked ??
							(subtitles.loading
								? t("common.loading")
								: t(
										subtitles.track?.reading
											? "fileQc.reading.include"
											: subtitles.track
												? "fileQc.captions.include"
												: "fileQc.captions.saved",
									))}
					</span>
					<Button
						variant="secondary"
						size="sm"
						disabled={!!summaryBlocked || subtitles.loading}
						onClick={() =>
							downloadReviewSummary(
								locale,
								fileQc,
								job,
								findings,
								subtitles.track,
							)
						}
					>
						<FileDown aria-hidden size={14} />
						{t("fileQc.handoff.download")}
					</Button>
				</div>
			) : null}
		</section>
	);
}
