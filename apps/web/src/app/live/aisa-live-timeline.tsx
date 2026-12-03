"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AisaResultSnapshot } from "@/lib/aisa-live/contracts";
import {
	measureRecording,
	missingRecordingState,
	recordingStateForMoment,
	recordingStateMessage,
} from "@/lib/aisa-live/recording-state";
import { formatMomentTime } from "@/lib/aisa-live/timeline-layout";
import {
	type AisaTranslationsResponse,
	translationForObservation,
} from "@/lib/aisa-live/translations";
import { useT } from "@/lib/i18n/context";
import { AisaMomentInfo, type AisaTimelineItem } from "./aisa-live-moment-info";
import { AisaMomentPreview } from "./aisa-live-player";
import { AisaTimelineTrack } from "./aisa-live-timeline-track";
import {
	type AisaMomentPlayRequest,
	type AisaSourceSelection,
	momentPlaybackIdentity,
	useAisaRecordingTimeline,
	useAisaRecordingUrl,
} from "./aisa-recording-scope";

type Props = {
	accountId: string;
	analysisId: string;
	encodingId: string;
	snapshot: AisaResultSnapshot;
	translations?: AisaTranslationsResponse;
	language?: "ja" | "original";
	active?: boolean;
	source?: AisaSourceSelection;
};

export function AisaMomentTimeline(props: Props) {
	const { t } = useT();
	const url = useAisaRecordingUrl(
		props.accountId,
		props.analysisId,
		props.encodingId,
	);
	if (
		props.snapshot.analysisId !== props.analysisId ||
		props.snapshot.encodingId !== props.encodingId
	) {
		return <p role="alert">{t("aisaLive.invalidResult")}</p>;
	}
	return (
		<Timeline
			key={`${url}:${props.snapshot.mediaTimeOriginUnixMs}`}
			{...props}
			url={url}
		/>
	);
}

function Timeline({
	accountId,
	analysisId,
	encodingId,
	snapshot,
	translations,
	language,
	active = true,
	source,
	url,
}: Props & { url: string }) {
	const { t } = useT();
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [request, setRequest] = useState<AisaMomentPlayRequest | undefined>(
		undefined,
	);
	const counter = useRef(0);
	const [dismissedSource, setDismissedSource] = useState<number>();
	const recording = useAisaRecordingTimeline(url, snapshot.isFinal);
	const timeline = recording.status === "success" ? recording.data : undefined;
	const origin = snapshot.mediaTimeOriginUnixMs;
	const coverage = useMemo(
		() => (timeline ? measureRecording(timeline, origin) : undefined),
		[timeline, origin],
	);
	const windows = coverage?.windows ?? [];
	const firstWindow = windows[0];
	const lastWindow = windows.at(-1);
	const duration = snapshot.keyMoments.reduce(
		(end, moment) => Math.max(end, moment.endInSeconds),
		Math.max(1, snapshot.analyzedEndTimeSeconds, coverage?.end ?? 0),
	);
	const observations = new Map(
		snapshot.observations.map((item) => [item.id, item]),
	);
	const items = snapshot.keyMoments.map(
		(moment): AisaTimelineItem => ({
			moment,
			recordingState: recordingStateForMoment(
				moment,
				coverage,
				recording.error,
			),
			descriptions: moment.observations.flatMap((id) => {
				const observation = observations.get(id);
				if (!observation) return [];
				const translated =
					language === "ja"
						? translationForObservation(translations, {
								analysisId,
								encodingId,
								...observation,
							})
						: undefined;
				return [
					{
						id,
						text: translated?.text ?? observation.text,
						language: translated ? "ja" : "en",
						pending: language === "ja" && !translated,
					},
				];
			}),
		}),
	);
	const selected = items.find((item) => item.moment.id === selectedId);
	const selectedIdentity = selected
		? momentPlaybackIdentity(
				url,
				snapshot.mediaTimeOriginUnixMs,
				selected.moment,
			)
		: undefined;
	const selectedPresent = Boolean(selected);
	const selectedPlayable = selected?.recordingState === "ready";
	useEffect(() => {
		if (!selectedPresent) setSelectedId(null);
		if (!selectedPlayable) setRequest(undefined);
	}, [selectedPresent, selectedPlayable]);
	const choose = (item: AisaTimelineItem) => {
		setDismissedSource(source?.token);
		setSelectedId(item.moment.id);
		setRequest(
			item.recordingState === "ready"
				? {
						identity: momentPlaybackIdentity(
							url,
							snapshot.mediaTimeOriginUnixMs,
							item.moment,
						),
						token: ++counter.current,
					}
				: undefined,
		);
	};
	const chosenSource =
		source?.recordingUrl === url && source.token !== dismissedSource
			? source
			: undefined;
	const playbackMoment = chosenSource
		? {
				...chosenSource.range,
				id: `source-${chosenSource.token}`,
				lastUpdatedSequence: 1,
			}
		: selected?.moment;
	const playbackState = chosenSource
		? recordingStateForMoment(chosenSource.range, coverage, recording.error)
		: selected?.recordingState;
	const playRequest =
		chosenSource && playbackMoment
			? {
					identity: momentPlaybackIdentity(url, origin, playbackMoment),
					token: chosenSource.token,
				}
			: request?.identity === selectedIdentity
				? request
				: undefined;
	return (
		<div className="min-w-0 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(14rem,22rem)]">
			<div className="min-w-0 space-y-3">
				{playbackMoment && playbackState ? (
					<section
						aria-label={t("aisaLive.timelineSelection")}
						data-aisa-selected-moment={playbackMoment.id}
						className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/30 p-3"
					>
						{playbackState === "ready" ? (
							<AisaMomentPreview
								accountId={accountId}
								analysisId={analysisId}
								encodingId={encodingId}
								mediaTimeOriginUnixMs={origin}
								moment={playbackMoment}
								playRequest={playRequest}
								active={active}
								onRecordingError={() => void recording.refetch()}
								labels={{
									play: t("aisaLive.previewPlay"),
									pause: t("aisaLive.previewPause"),
									replay: t("aisaLive.previewReplay"),
									loading: t("aisaLive.previewLoading"),
									unavailable: t("aisaLive.previewUnavailableMedia"),
									failed: t("aisaLive.previewFailed"),
									seek: t("aisaLive.previewSeek"),
									mute: t("aisaLive.previewMute"),
									unmute: t("aisaLive.previewUnmute"),
									thumbnailAlt: t("aisaLive.previewThumbnail"),
								}}
							/>
						) : (
							<p
								className="rounded bg-zinc-950 px-3 py-2 text-sm text-zinc-400"
								role="status"
							>
								{t(recordingStateMessage[playbackState])}
							</p>
						)}
						{!chosenSource && selected ? (
							<AisaMomentInfo item={selected} />
						) : null}
					</section>
				) : null}
				<div className="flex justify-end text-xs text-zinc-400" role="status">
					{firstWindow && lastWindow
						? t("aisaLive.timelineWindow", {
								start: formatMomentTime(firstWindow.start),
								end: formatMomentTime(lastWindow.end),
							})
						: t(
								coverage
									? "aisaLive.timelineGap"
									: recording.isError
										? recordingStateMessage[
												missingRecordingState(recording.error)
											]
										: "aisaLive.timelineRecordingPending",
							)}
				</div>
				<AisaTimelineTrack
					items={items}
					duration={duration}
					windows={windows}
					selectedId={chosenSource ? null : selectedId}
					url={url}
					origin={origin}
					onSelect={choose}
				/>
			</div>
			{items.length ? (
				<ul
					aria-label={t("aisaLive.keyMoments")}
					className="min-w-0 max-h-96 overflow-y-auto rounded-md border border-zinc-800 divide-y divide-zinc-800"
				>
					{items.map((item) => (
						<li key={item.moment.id}>
							<button
								type="button"
								aria-pressed={!chosenSource && selectedId === item.moment.id}
								className="block w-full min-w-0 space-y-1 px-3 py-2 text-left hover:bg-zinc-900 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-emerald-400 aria-pressed:bg-zinc-900"
								onClick={() => choose(item)}
							>
								<span className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
									<span className="tabular-nums">
										{formatMomentTime(item.moment.anchorInSeconds)}
									</span>
									{coverage ? (
										<span>
											{t(
												item.recordingState === "ready"
													? "aisaLive.openRecording"
													: recordingStateMessage[item.recordingState],
											)}
										</span>
									) : null}
								</span>
								{"summary" in item.moment &&
								typeof item.moment.summary === "string" ? (
									<span className="block break-words text-sm text-zinc-200 line-clamp-2">
										{item.moment.summary}
									</span>
								) : item.descriptions[0] ? (
									<span className="block break-words text-sm text-zinc-200 line-clamp-2">
										{item.descriptions[0].text}
									</span>
								) : null}
							</button>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
