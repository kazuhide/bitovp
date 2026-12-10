"use client";

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
	AISA_TERMINAL,
	type AisaResultSnapshot,
	type AisaResultsResponse,
} from "@/lib/aisa-live/contracts";
import type { AisaPlaybackMoment } from "@/lib/aisa-live/playback";
import {
	measureRecording,
	recordingStateForMoment,
} from "@/lib/aisa-live/recording-state";
import {
	type AisaSnapshotState,
	applyAisaSnapshot,
} from "@/lib/aisa-live/snapshots";
import type { AisaTranslationsResponse } from "@/lib/aisa-live/translations";
import { useT } from "@/lib/i18n/context";
import { DetailSummary } from "./[id]/detail-typography";
import { AisaLiveClips, useAisaLiveClipsAvailability } from "./aisa-live-clips";
import { AisaMomentTimeline } from "./aisa-live-timeline";
import {
	type AisaSourceSelection,
	useAisaRecordingTimeline,
	useAisaRecordingUrl,
} from "./aisa-recording-scope";

const seconds = (value: number) => Number(value.toFixed(2));

export function AisaLiveResults({
	accountId,
	analysisId,
	encodingId,
	status,
	result,
	failed,
	onFinal,
	translations,
	acceptedSnapshot,
	rejectedUpdate = false,
	language = "original",
	embedded = false,
	technicalDetails,
}: {
	accountId: string;
	analysisId: string;
	encodingId: string;
	status?: string;
	result?: AisaResultsResponse;
	failed: boolean;
	onFinal?: (isFinal: boolean) => void;
	translations?: AisaTranslationsResponse;
	/** Explicit null selects controlled mode before the first accepted result. */
	acceptedSnapshot?: AisaResultSnapshot | null;
	rejectedUpdate?: boolean;
	language?: "ja" | "original";
	embedded?: boolean;
	/** Metadata supplied by the channel panel shares the result diagnostics fold. */
	technicalDetails?: ReactNode;
}) {
	return (
		<Results
			key={`${accountId}:${analysisId}:${encodingId}`}
			accountId={accountId}
			analysisId={analysisId}
			encodingId={encodingId}
			status={status}
			result={result}
			failed={failed}
			onFinal={onFinal}
			translations={translations}
			acceptedSnapshot={acceptedSnapshot}
			rejectedUpdate={rejectedUpdate}
			language={language}
			embedded={embedded}
			technicalDetails={technicalDetails}
		/>
	);
}

function Results({
	accountId,
	analysisId,
	encodingId,
	status,
	result,
	failed,
	onFinal,
	translations,
	acceptedSnapshot,
	rejectedUpdate,
	language,
	embedded,
	technicalDetails,
}: Parameters<typeof AisaLiveResults>[0]) {
	const { t } = useT();
	const url = useAisaRecordingUrl(accountId, analysisId, encodingId);
	const clipsAvailable = useAisaLiveClipsAvailability({
		bitmovinAccountId: accountId,
		analysisId,
		encodingId,
		enabled: Boolean(embedded),
	});
	const [tab, setTab] = useState("moments");
	const currentTab = clipsAvailable ? tab : "moments";
	const [source, setSource] = useState<AisaSourceSelection>();
	const sourceToken = useRef(0);

	const [{ accepted, rejected }, setView] = useState<{
		accepted: AisaSnapshotState | null;
		rejected: boolean;
	}>({ accepted: null, rejected: false });
	const controlled = acceptedSnapshot !== undefined;
	useEffect(() => {
		if (controlled || result?.availability !== "available") return;
		setView((previous) => {
			try {
				if (
					result.snapshot.analysisId !== analysisId ||
					result.snapshot.encodingId !== encodingId
				)
					throw new Error("Unexpected analysis identity");
				return {
					accepted: applyAisaSnapshot(previous.accepted, result.snapshot),
					rejected: false,
				};
			} catch {
				return { ...previous, rejected: true };
			}
		});
	}, [result, analysisId, encodingId, controlled]);
	const snapshot = controlled ? acceptedSnapshot : accepted?.snapshot;
	const invalidUpdate = controlled ? rejectedUpdate : rejected;
	useEffect(() => {
		onFinal?.(Boolean(snapshot?.isFinal));
	}, [snapshot?.isFinal, onFinal]);
	const moments = snapshot?.keyMoments ?? [];
	// Subscribe to the same recording query as the timeline. With no moments,
	// the clips tab loads coverage so a verified clip can still open its source.
	const recording = useAisaRecordingTimeline(
		url,
		Boolean(snapshot?.isFinal),
		Boolean(snapshot && currentTab === "clips" && !moments.length),
	);
	const origin = snapshot?.mediaTimeOriginUnixMs;
	const coverage = useMemo(
		() =>
			recording.isSuccess && recording.data && origin !== undefined
				? measureRecording(recording.data, origin)
				: undefined,
		[origin, recording.data, recording.isSuccess],
	);
	const canOpenSource = (range: AisaPlaybackMoment) =>
		recordingStateForMoment(range, coverage) === "ready";
	const openSource = (range: AisaPlaybackMoment) => {
		if (!canOpenSource(range)) return;
		setSource({ range, recordingUrl: url, token: ++sourceToken.current });
		setTab("moments");
	};
	const diagnostics = snapshot ? (
		<div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-zinc-500">
			<span>{t("aisaLive.sequence", { sequence: snapshot.sequence })}</span>
			<span>
				{t(
					snapshot.mediaProgress
						? "aisaLive.receivedMedia"
						: "aisaLive.coverage",
					{
						start: seconds(snapshot.analyzedStartTimeSeconds),
						end: seconds(snapshot.analyzedEndTimeSeconds),
					},
				)}
			</span>
		</div>
	) : null;
	const momentsPanel = (
		<section className="space-y-4">
			{!embedded || snapshot ? (
				<div className="flex flex-wrap items-center justify-between gap-3">
					{!embedded ? (
						<h2 className="font-semibold text-lg text-zinc-100">
							{t("aisaLive.keyMoments")}
						</h2>
					) : null}
					{snapshot ? (
						<p className="text-sm text-zinc-400">
							{t(snapshot.isFinal ? "aisaLive.final" : "aisaLive.evolving")}
						</p>
					) : null}
				</div>
			) : null}
			{failed ? (
				<p role="alert" className="text-sm text-red-300">
					{t("aisaLive.pollFailed")}
				</p>
			) : null}
			{invalidUpdate ? (
				<p role="alert" className="text-sm text-amber-300">
					{t(snapshot ? "aisaLive.retained" : "aisaLive.invalidResult")}
				</p>
			) : null}
			{status === "FINISHED" && !snapshot?.isFinal ? (
				<p role="status" className="text-sm text-amber-300">
					{t("aisaLive.awaitingFinal")}
				</p>
			) : null}
			{technicalDetails || (embedded && snapshot) ? (
				<details className="rounded-md border border-zinc-800 px-3 py-2 text-xs text-zinc-500">
					{embedded ? (
						<DetailSummary>{t("aisaLive.analysisDetails")}</DetailSummary>
					) : (
						<summary className="cursor-pointer rounded text-zinc-400 hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
							{t("aisaLive.analysisDetails")}
						</summary>
					)}
					<div className="mt-3 space-y-2">
						{technicalDetails}
						{diagnostics}
					</div>
				</details>
			) : (
				diagnostics
			)}
			{!snapshot ? (
				<p role="status" className="text-sm text-zinc-400">
					{t(
						status && AISA_TERMINAL.has(status) && status !== "FINISHED"
							? "aisaLive.terminalNoResults"
							: "aisaLive.pending",
					)}
				</p>
			) : moments.length === 0 && source?.recordingUrl !== url ? (
				<p
					role="status"
					className="rounded-md border border-zinc-800 p-4 text-sm text-zinc-400"
				>
					{t("aisaLive.empty")}
				</p>
			) : (
				<AisaMomentTimeline
					accountId={accountId}
					analysisId={analysisId}
					encodingId={encodingId}
					snapshot={snapshot}
					translations={translations}
					language={language}
					active={currentTab === "moments"}
					source={source}
				/>
			)}
		</section>
	);
	return (
		<Tabs value={currentTab} onValueChange={setTab}>
			<TabsList
				aria-label={t("aisaLive.viewTabs")}
				className={clipsAvailable ? undefined : "hidden"}
			>
				<TabsTrigger value="moments">{t("aisaLive.keyMoments")}</TabsTrigger>
				{clipsAvailable ? (
					<TabsTrigger value="clips">{t("aisaLive.verticalClips")}</TabsTrigger>
				) : null}
			</TabsList>
			<TabsContent
				value="moments"
				forceMount
				className="mt-2 data-[state=inactive]:hidden"
			>
				{momentsPanel}
			</TabsContent>
			{clipsAvailable ? (
				<TabsContent value="clips" className="mt-2">
					<AisaLiveClips
						bitmovinAccountId={accountId}
						analysisId={analysisId}
						encodingId={encodingId}
						canOpenSource={canOpenSource}
						onOpenSource={openSource}
					/>
				</TabsContent>
			) : null}
		</Tabs>
	);
}
