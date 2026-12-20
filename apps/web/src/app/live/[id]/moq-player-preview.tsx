"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Play, Square } from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useDocumentOrganization } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useFeatureFlags } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import type { MoqHeartbeatHistory } from "@/lib/moq-player/heartbeat";
import type { MoqHistorySaveState } from "@/lib/moq-player/history-client";
import { loadMoqPlayer } from "@/lib/moq-player/loader";
import {
	appendMoqLiveSample,
	type MoqMetricSample,
} from "@/lib/moq-player/metric-series";
import {
	appendMoqObservationEvent,
	type MoqObservationEvent,
} from "@/lib/moq-player/observations";
import { trackMoqPlaybackOperation } from "@/lib/moq-player/operation-analytics";
import { createMoqPreviewArchive } from "@/lib/moq-player/preview-archive";
import type { MoqRecordingState } from "@/lib/moq-player/recording";
import {
	createMoqPlayback,
	DEFAULT_MOQ_PLAYBACK_SETTINGS,
	type MoqPlaybackSettings,
	type MoqVideoQualitySelection,
} from "@/lib/moq-player/session";
import {
	type MoqPlaybackDescriptor,
	parseMoqPlaybackDescriptor,
} from "@/lib/moq-player/types";
import {
	EMPTY_MOQ_VIDEO_STATISTICS,
	type MoqVideoStatistics,
} from "@/lib/moq-player/video-statistics";
import { MOQ_ARCHIVE_SAVE_TIMEOUT_MS } from "../../../../config/moq-policy";
import { DetailSummary } from "./detail-typography";
import { MoqClientPlaybackClock } from "./moq-client-playback-clock";
import { MoqEncoderHistory } from "./moq-encoder-history";
import { type MoqArchiveSave, MoqHistoryPanel } from "./moq-history-panel";
import { MoqObservationScope } from "./moq-observation-scope";
import { MoqPlaybackControls } from "./moq-playback-controls";
import { MoqPlaybackStages } from "./moq-playback-stages";
import {
	MoqContinuityIndicator,
	MoqPlayerStatistics,
} from "./moq-player-statistics";
import { MoqRunLinks } from "./moq-run-links";
import { MoqViewerMetrics } from "./moq-viewer-metrics";
import {
	moqObservationHistoryKey,
	useMoqObservationHistory,
} from "./use-moq-observation-history";

const emptyHeartbeat: MoqHeartbeatHistory = {
	source: "live-encoder-heartbeat",
	points: [],
	truncated: false,
};

type Props = {
	channelId: string;
	runId: string;
	active: boolean;
	standalone?: boolean;
};
type Phase =
	| "idle"
	| "loading"
	| "stopping"
	| "waiting"
	| "frames"
	| "stopped"
	| "unavailable"
	| "failed";
type Attempt = {
	abort: AbortController;
	session?: ReturnType<typeof createMoqPlayback>;
	archive?: ReturnType<typeof createMoqPreviewArchive>;
	reason: "stopped" | "failed" | "ended";
	noteStage(type: MoqObservationEvent["type"]): void;
};
type PlaybackTrace = {
	attemptId: number;
	startedAt: string;
	events: readonly MoqObservationEvent[];
	latest: MoqObservationEvent;
};

export function MoqPlayerPreview(props: Props) {
	return (
		<MoqPlaybackAttempt key={`${props.channelId}:${props.runId}`} {...props} />
	);
}
function MoqPlaybackAttempt({
	channelId,
	runId,
	active,
	standalone = false,
}: Props) {
	const { t } = useT();
	const organizationId = useDocumentOrganization();
	const { operationAnalytics } = useFeatureFlags();
	const queryClient = useQueryClient();
	const observations = useMoqObservationHistory(
		channelId,
		runId,
		"live",
		active,
	);
	const liveHistory = observations.isError ? undefined : observations.data;
	const heartbeat = liveHistory?.heartbeat ?? emptyHeartbeat;
	const [samples, setSamples] = useState<readonly MoqMetricSample[]>([]);
	const host = useRef<HTMLElement>(null);
	const current = useRef<Attempt | undefined>(undefined);
	const operation =
		useRef<ReturnType<typeof trackMoqPlaybackOperation>>(undefined);
	const generation = useRef(0);
	const intent = useRef(0);
	const closing = useRef<Promise<void> | undefined>(undefined);
	const archiveGeneration = useRef(0);
	const mounted = useRef(true);
	const [recorder, setRecorder] = useState<{
		state: MoqRecordingState;
		sessionId?: string;
	}>({ state: "idle" });
	const { state: recordingState, sessionId: localSessionId } = recorder;
	const [archiveSaves, setArchiveSaves] = useState<MoqArchiveSave[]>([]);
	const [historyState, setHistoryState] = useState<
		MoqHistorySaveState | "idle"
	>("idle");
	const [analyticsState, setAnalyticsState] = useState<
		"ready" | "unavailable" | "not-configured"
	>("not-configured");
	const [phase, setPhase] = useState<Phase>("idle");
	const [trace, setTrace] = useState<PlaybackTrace>();
	const [cleanupPending, setCleanupPending] = useState(false);
	const [statistics, setStatistics] = useState<MoqVideoStatistics>(
		EMPTY_MOQ_VIDEO_STATISTICS,
	);
	const [settings, setSettings] = useState(DEFAULT_MOQ_PLAYBACK_SETTINGS);
	const latestSettings = useRef(settings);
	const [qualitySelection, setQualitySelection] =
		useState<MoqVideoQualitySelection | null>(null);
	const [configuration, setConfiguration] = useState<
		MoqPlaybackDescriptor["resource"]["metadata"] | null
	>(null);
	const [relay, setRelay] = useState<MoqPlaybackDescriptor["relay"]>();
	const cancelOperation = useCallback(() => {
		const finish = operation.current;
		operation.current = undefined;
		finish?.("CANCELED");
	}, []);
	// Settle analytics at commit so a stale media event cannot win before passive disposal.
	useLayoutEffect(() => {
		if (active) return cancelOperation;
	}, [active, cancelOperation]);
	const close = useCallback(() => {
		if (closing.current) return closing.current;
		generation.current++;
		const attempt = current.current;
		if (!attempt) return Promise.resolve();
		current.current = undefined;
		if (mounted.current) setQualitySelection(null);
		attempt.noteStage(attempt.reason);
		attempt.abort.abort();
		const disposal =
			attempt.session?.dispose() ??
			attempt.archive?.finish(attempt.reason) ??
			Promise.resolve();
		closing.current = disposal;
		if (mounted.current) setCleanupPending(true);
		void Promise.allSettled([disposal, attempt.session?.released]).then(() => {
			if (closing.current !== disposal) return;
			closing.current = undefined;
			if (mounted.current) setCleanupPending(false);
		});
		return disposal;
	}, []);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			archiveGeneration.current++;
			intent.current++;
		};
	}, []);
	useEffect(() => {
		if (!active) {
			void queryClient.cancelQueries({
				queryKey: moqObservationHistoryKey(channelId, runId, "live"),
				exact: true,
			});
			intent.current++;
			void close().catch(() => {});
			setPhase("stopped");
			setStatistics(EMPTY_MOQ_VIDEO_STATISTICS);
			setSamples([]);
		} else {
			setPhase((value) => (value === "stopped" ? "idle" : value));
		}
		return () => {
			void close().catch(() => {});
		};
	}, [active, channelId, close, queryClient, runId]);
	function updateSetting(key: keyof MoqPlaybackSettings, value: number) {
		const session = current.current?.session;
		if (phase !== "failed" && session && !session.updateSetting(key, value))
			return false;
		const next = { ...latestSettings.current, [key]: value };
		latestSettings.current = next;
		setSettings(next);
		return true;
	}
	function selectQuality(name: string) {
		const session = current.current?.session;
		if (!session?.selectVideoQuality(name)) return false;
		setQualitySelection(session.readVideoQualitySelection());
		return true;
	}
	async function play() {
		if (!active || !host.current || closing.current) return;
		const startedAt = performance.now();
		const startedWall = new Date().toISOString();
		const ownIntent = ++intent.current;
		cancelOperation();
		const finishOperation =
			operationAnalytics && organizationId
				? trackMoqPlaybackOperation(
						{ organizationId, channelId, runId },
						startedAt,
					)
				: undefined;
		operation.current = finishOperation;
		setPhase("loading");
		await close().catch(() => {});
		if (ownIntent !== intent.current || !mounted.current || !host.current) {
			finishOperation?.("CANCELED");
			return;
		}
		if (closing.current) {
			finishOperation?.("FAILED");
			setPhase("failed");
			return;
		}
		const archiveEpoch = ++archiveGeneration.current;
		const visibleArchive = () =>
			mounted.current && archiveGeneration.current === archiveEpoch;
		setStatistics(EMPTY_MOQ_VIDEO_STATISTICS);
		setSamples([]);
		setConfiguration(null);
		setRelay(undefined);
		setRecorder({ state: "idle" });
		setHistoryState("idle");
		setAnalyticsState("not-configured");
		if (typeof Reflect.get(window, "WebTransport") !== "function") {
			finishOperation?.("FAILED");
			setPhase("unavailable");
			return;
		}
		const started: MoqObservationEvent = { type: "started", elapsedMs: 0 };
		setTrace({
			attemptId: ownIntent,
			startedAt: startedWall,
			events: [started],
			latest: started,
		});
		const attempt: Attempt = {
			abort: new AbortController(),
			reason: "ended",
			noteStage(type) {
				const elapsedMs = Math.max(
					0,
					Math.round(performance.now() - startedAt),
				);
				if (type === "failed") finishOperation?.("FAILED", elapsedMs);
				if (type === "stopped" || type === "ended")
					finishOperation?.("CANCELED", elapsedMs);
				const event = { type, elapsedMs };
				if (mounted.current)
					setTrace((value) => {
						if (value?.attemptId !== ownIntent || value.latest.type === type)
							return value;
						return {
							...value,
							events: appendMoqObservationEvent(value.events, event),
							latest: event,
						};
					});
				attempt.archive?.event(type, elapsedMs);
			},
		};
		current.current = attempt;
		const owned = () =>
			current.current === attempt && !attempt.abort.signal.aborted;
		setPhase("loading");
		try {
			const raw = await apiFetch<unknown>(
				`/api/live-channels/${channelId}/runs/${runId}/moq-playback`,
				{ cache: "no-store", signal: attempt.abort.signal },
			);
			if (!owned()) return;
			const descriptor = parseMoqPlaybackDescriptor(raw, runId);
			setConfiguration(descriptor.resource.metadata);
			setRelay(descriptor.relay);
			attempt.archive = createMoqPreviewArchive({
				channelId,
				runId,
				descriptor,
				startedAt: startedWall,
				startedMonotonicMs: startedAt,
				onRecordingState: (value, issue) => {
					if (!visibleArchive()) return;
					const sessionId = attempt.archive?.id;
					setRecorder({ state: value, sessionId });
					if (!sessionId) return;
					const pending: MoqArchiveSave | undefined =
						value === "unconfirmed"
							? {
									sessionId,
									startedAt: startedWall,
									state: value,
									issue,
									confirmUntilMs:
										performance.now() + MOQ_ARCHIVE_SAVE_TIMEOUT_MS,
								}
							: value === "idle" || value === "unavailable"
								? undefined
								: { sessionId, startedAt: startedWall, state: value };
					setArchiveSaves((saves) => {
						const others = saves.filter((save) => save.sessionId !== sessionId);
						if (pending) return [...others, pending];
						return others.length === saves.length ? saves : others;
					});
				},
				onHistoryState: (value) => {
					if (visibleArchive()) setHistoryState(value);
				},
				onAnalyticsState: (value) => {
					if (visibleArchive()) setAnalyticsState(value);
				},
				onPersisted: () => {
					void queryClient.invalidateQueries({
						queryKey: moqObservationHistoryKey(channelId, runId),
					});
				},
			});
			attempt.noteStage("descriptor-ready");
			const factory = await loadMoqPlayer(organizationId);
			if (!owned() || !host.current) return;
			attempt.session = createMoqPlayback(
				factory,
				descriptor,
				host.current,
				() => {
					if (owned()) setPhase("frames");
				},
				() => {
					if (owned()) {
						attempt.reason = "failed";
						attempt.noteStage("failed");
						setPhase("failed");
						setStatistics(EMPTY_MOQ_VIDEO_STATISTICS);
						setQualitySelection(null);
						setSamples([]);
					}
				},
				{
					startedAt,
					onFirstVisibleFrame: finishOperation
						? () => {
								if (owned()) finishOperation("FIRST_FRAME");
							}
						: undefined,
					onStage: (type) => {
						if (owned()) attempt.noteStage(type);
					},
					onVideo: (video) => attempt.archive?.video(video),
					beforeDispose: () =>
						attempt.archive?.finish(attempt.reason) ?? Promise.resolve(),
					onStatistics: (value) => {
						if (owned()) {
							const elapsedMs = Math.max(
								0,
								Math.round(performance.now() - startedAt),
							);
							setStatistics(value);
							setQualitySelection(
								attempt.session?.readVideoQualitySelection() ?? null,
							);
							setSamples((series) =>
								appendMoqLiveSample(series, {
									elapsedMs,
									latencyMs:
										value.latencySeconds === null
											? null
											: value.latencySeconds * 1000,
									fps: value.fps,
									bufferSeconds: value.bufferSeconds,
									bufferSource: value.bufferSource,
									renderingSource: value.renderingSource,
								}),
							);
							attempt.archive?.statistics(value);
						}
					},
				},
				() => latestSettings.current,
			);
			await attempt.session.ready;
			if (owned()) {
				setQualitySelection(attempt.session.readVideoQualitySelection());
				setPhase((value) =>
					value === "frames" || value === "failed" ? value : "waiting",
				);
			}
		} catch (error) {
			if (!owned()) return;
			attempt.reason = "failed";
			void close().catch(() => {});
			setStatistics(EMPTY_MOQ_VIDEO_STATISTICS);
			setSamples([]);
			setPhase(
				typeof error === "object" &&
					error !== null &&
					"status" in error &&
					error.status === 503
					? "unavailable"
					: "failed",
			);
		}
	}
	async function stop() {
		if (phase === "stopping") return;
		cancelOperation();
		intent.current++;
		if (current.current) current.current.reason = "stopped";
		const disposal = close();
		setStatistics(EMPTY_MOQ_VIDEO_STATISTICS);
		setSamples([]);
		const ownGeneration = generation.current;
		setPhase("stopping");
		try {
			await disposal;
			if (generation.current === ownGeneration) setPhase("stopped");
		} catch {
			if (generation.current === ownGeneration) setPhase("failed");
		}
	}
	const busy =
		phase === "loading" ||
		phase === "stopping" ||
		phase === "waiting" ||
		phase === "frames";
	const playOverlay = active && !busy;
	const controlPending = phase === "stopping" || (!busy && cleanupPending);
	return (
		<div
			id="moq-preview"
			className="@container min-w-0 space-y-4 scroll-mt-4"
			data-moq-preview={runId}
			data-moq-phase={phase}
		>
			{!active ? (
				<MoqHistoryPanel
					key="history-ended"
					channelId={channelId}
					runId={runId}
					active={false}
					standalone={standalone}
					localSessionId={localSessionId}
					archiveSaves={archiveSaves}
				/>
			) : null}
			<details key="live" open={active} className="min-w-0">
				<DetailSummary className={active ? "hidden" : undefined}>
					MoQ / Web X · {t("moqPlayback.stopped")}
				</DetailSummary>
				<div
					data-moq-live-layout
					className="mt-2 grid min-w-0 items-start gap-5 @3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
				>
					<div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/35">
						<section
							ref={host}
							data-moq-live-host={runId}
							aria-label={t("moqPlayback.title")}
							className="col-span-full row-start-1 aspect-video w-full overflow-hidden bg-black [&_canvas]:h-full [&_canvas]:w-full [&_canvas]:object-contain [&_video]:h-full [&_video]:w-full [&_video]:object-contain"
						/>
						{/* A single control keeps focus as its label and position change. */}
						<Button
							size={playOverlay ? "default" : "sm"}
							variant={busy ? "secondary" : "default"}
							className={
								playOverlay
									? "col-span-full row-start-1 z-10 place-self-center aria-disabled:opacity-50"
									: "col-start-1 row-start-2 my-2 ml-3 self-center aria-disabled:opacity-50"
							}
							disabled={!active}
							aria-disabled={controlPending || undefined}
							onClick={() => {
								if (!active || controlPending) return;
								if (busy) void stop();
								else void play();
							}}
						>
							{busy ? (
								<Square aria-hidden className="size-3" />
							) : active ? (
								<Play aria-hidden className="size-4" />
							) : null}
							{t(busy ? "moqPlayback.stop" : "moqPlayback.play")}
						</Button>
						<div
							className={`row-start-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 ${
								playOverlay ? "col-span-full" : "col-start-2"
							}`}
						>
							<span
								role={phase === "failed" ? "alert" : "status"}
								aria-live="polite"
								className={
									phase === "failed"
										? "text-xs text-red-300"
										: "text-xs text-zinc-400"
								}
							>
								{phase === "frames" && statistics.continuity?.currentMs === null
									? t("moqPlayback.awaitingProgress")
									: t(`moqPlayback.${phase}`)}
							</span>
							{statistics.resolution ? (
								<span
									data-moq-resolution
									className="text-xs text-zinc-400 tabular-nums"
								>
									{statistics.resolution}
								</span>
							) : null}
							{active && busy && statistics.continuity ? (
								<MoqContinuityIndicator value={statistics.continuity} />
							) : null}
							{cleanupPending && !busy ? (
								<span className="text-xs text-zinc-400">
									{t("moqPlayback.cleanupPending")}
								</span>
							) : null}
							{active ? (
								<MoqRunLinks
									channelId={channelId}
									runId={runId}
									standalone={standalone}
								/>
							) : null}
							{active &&
							!liveHistory?.sessions.length &&
							!archiveSaves.length ? (
								<MoqObservationScope />
							) : null}
						</div>
						{active ? (
							<MoqPlaybackControls
								settings={settings}
								updateSetting={updateSetting}
								qualitySelection={qualitySelection}
								selectQuality={selectQuality}
							/>
						) : null}
						{active && phase === "frames" ? (
							<div className="col-span-full row-start-4 border-t border-zinc-800 px-3 py-2">
								<MoqClientPlaybackClock mode="live" active />
							</div>
						) : null}
					</div>
					{active ? (
						<div
							data-moq-live-metrics
							className="min-w-0 space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/35 p-3"
						>
							<MoqViewerMetrics
								samples={samples}
								startedAt={trace?.startedAt ?? ""}
								live
							/>
							<MoqEncoderHistory
								active
								heartbeat={heartbeat}
								failed={observations.isError}
							/>
						</div>
					) : null}
				</div>
				{trace || configuration || relay ? (
					<details className="mt-2 min-w-0 text-xs">
						<DetailSummary>{t("moqPlayback.playerDetails")}</DetailSummary>
						<div className="mt-2 space-y-2">
							{trace ? (
								<MoqPlaybackStages
									startedAt={trace.startedAt}
									events={trace.events}
									latest={trace.latest}
								/>
							) : null}
							<MoqPlayerStatistics
								statistics={statistics}
								configuration={configuration}
								relay={relay}
							/>
						</div>
					</details>
				) : null}
				<div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-500">
					{recordingState === "idle" || recordingState === "unavailable" ? (
						<p
							aria-live="polite"
							data-moq-recording={recordingState}
							hidden={recordingState === "idle"}
						>
							{t(`moqPlayback.recording.${recordingState}`)}
						</p>
					) : null}
					<p
						data-moq-history-save={historyState}
						hidden={historyState !== "failed" && historyState !== "limit"}
					>
						{t(`moqPlayback.historySave.${historyState}`)}
					</p>
					<p hidden={analyticsState !== "unavailable"}>
						{t(`moqPlayback.analyticsState.${analyticsState}`)}
					</p>
				</div>
			</details>
			{active && (liveHistory?.sessions.length || archiveSaves.length) ? (
				<MoqHistoryPanel
					key="history-active"
					channelId={channelId}
					runId={runId}
					active
					hideEncoder
					localSessionId={localSessionId}
					archiveSaves={archiveSaves}
				/>
			) : null}
		</div>
	);
}
