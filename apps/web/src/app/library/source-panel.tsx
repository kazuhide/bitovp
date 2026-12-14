"use client";
import {
	isLibraryFileKind,
	type LibrarySourceView,
	type PlayerClientConfig,
} from "@bitovp/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
	PlaybackSurface,
	type VideoPreviewGeometry,
} from "@/app/vod/jobs/[id]/playback-surface";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import type { LibrarySceneSelection } from "@/lib/library-scenes";
import { AisaInsights } from "./aisa-insights";
import { AnalysisData, AnalysisHighlights } from "./analysis-data";
import { AnalysisView } from "./analysis-view";
import { ContentCredits } from "./content-credits";
import { SceneTimeline } from "./scene-timeline";
export function SourcePanel({
	source,
	player = { provider: "native" },
	initialLocale,
	initialScene,
	catalogReference,
	embeddedPlayback,
}: {
	source: LibrarySourceView;
	player?: PlayerClientConfig;
	initialLocale?: string;
	initialScene?: LibrarySceneSelection;
	catalogReference?: { title: string; description: string };
	embeddedPlayback?: {
		locale: string;
		onLocaleChange: (locale: string) => void;
		onSeek?: (seconds: number) => void;
	};
}) {
	const { t, locale: language } = useT();
	const id = useId();
	const canRetry = useMutationAccess("library.source.retry");
	const client = useQueryClient();
	const locales = [
		...new Set([
			...source.locales,
			...source.analyses.map((item) => item.locale),
		]),
	];
	const [localLocale, setLocalLocale] = useState(
		initialScene?.locale ??
			(initialLocale && locales.includes(initialLocale)
				? initialLocale
				: (source.analyses[0]?.locale ?? source.locales[0] ?? "en")),
	);
	const locale = embeddedPlayback?.locale ?? localLocale;
	const setLocale = embeddedPlayback?.onLocaleChange ?? setLocalLocale;
	const hasAnalysis = locales.length > 0;
	const [seekRequest, setSeekRequest] = useState<{
		seconds: number;
		requestId: number;
	}>();
	const analysis = source.analyses.find((item) => item.locale === locale);

	const [mediaTime, setMediaTime] = useState<number | null>(0);
	const playable = source.snapshot.playbackLinks.filter(
		(link) =>
			link.url &&
			(link.kind === "HLS" ||
				link.kind === "DASH" ||
				isLibraryFileKind(link.kind)),
	);
	const hasPrivateOutput = source.snapshot.playbackLinks.some(
		(item) =>
			!item.url && item.reason?.code === "NOT_PUBLIC" && item.kind !== "SMOOTH",
	);
	const [selectedLink, setSelectedLink] = useState("");
	const [failedFile, setFailedFile] = useState<string | null>(null);
	const link =
		playable.find((item) => item.key === selectedLink) ?? playable[0];
	const previewKey = link
		? JSON.stringify([link.key, link.kind, link.url])
		: null;
	const filePreview = isLibraryFileKind(link?.kind);
	const onFilePreviewFailed = useCallback(
		(failed: boolean) => {
			setFailedFile(failed ? previewKey : null);
		},
		[previewKey],
	);
	const fileFailed = filePreview && failedFile === previewKey;
	const [videoGeometry, setVideoGeometry] = useState<{
		previewKey: string;
		geometry: VideoPreviewGeometry;
	} | null>(null);
	const updateVideoGeometry = useCallback(
		(geometry: VideoPreviewGeometry | null) => {
			setVideoGeometry(
				previewKey && geometry ? { previewKey, geometry } : null,
			);
		},
		[previewKey],
	);
	const previewGeometry =
		filePreview &&
		!fileFailed &&
		videoGeometry?.previewKey === previewKey &&
		videoGeometry.geometry.analysisRevisionId === analysis?.id
			? videoGeometry.geometry
			: undefined;
	const seek = useCallback(
		(seconds: number) => {
			setMediaTime(seconds);
			if (link)
				setSeekRequest((previous) => ({
					seconds,
					requestId: (previous?.requestId ?? 0) + 1,
				}));
		},
		[link],
	);
	const appliedScene = useRef(false);
	useEffect(() => {
		if (!initialScene || appliedScene.current || embeddedPlayback) return;
		const pinnedAnalysis = source.analyses.find(
			(item) =>
				item.locale === initialScene.locale &&
				item.id === initialScene.analysisRevisionId,
		);
		const scene = pinnedAnalysis?.document.scenes.find(
			(item) => item.id === initialScene.sceneId,
		);
		if (
			!scene ||
			!Number.isFinite(scene.startInSeconds) ||
			scene.endInSeconds <= scene.startInSeconds
		)
			return;
		appliedScene.current = true;
		setLocalLocale(initialScene.locale);
		seek(scene.startInSeconds);
	}, [initialScene, source.analyses, embeddedPlayback, seek]);
	const retry = useMutation({
		mutationFn: () =>
			apiFetch(`/api/library/sources/${source.id}/retry`, { method: "POST" }),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: ["library"] });
			void client.invalidateQueries({ queryKey: ["job-analysis"] });
		},
	});
	return (
		<section className="@container/source-panel space-y-4">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-zinc-400">
				{!embeddedPlayback && (
					<h2 className="font-semibold text-sm">
						{t(hasAnalysis ? "library.analysis" : "library.playback")}{" "}
						<InfoHint
							text={t("library.identity")}
							labelFor={t("library.analysis")}
						/>
					</h2>
				)}
				{hasAnalysis && (
					<p role="status" className="text-sm">
						{t(
							(
								{
									PENDING: "library.pending",
									RUNNING: "library.running",
									READY: "library.ready",
									ERROR: "library.error",
								} as const
							)[source.state],
						)}
					</p>
				)}
				{analysis && (
					<span className="break-words text-xs">
						AISA {analysis.document.providerVersion}
					</span>
				)}
				{source.error && (
					<p role="alert" className="break-words text-sm">
						{source.error}
					</p>
				)}
				{hasAnalysis && source.state === "ERROR" && canRetry && (
					<Button disabled={retry.isPending} onClick={() => retry.mutate()}>
						{t("library.retry")}
					</Button>
				)}
				{retry.error && <p role="alert">{retry.error.message}</p>}
				{source.jobId && !embeddedPlayback && (
					<Link
						href={`/vod/jobs/${source.jobId}`}
						className="text-emerald-400 text-sm underline"
					>
						{t("library.openJob")}
					</Link>
				)}
			</div>
			<div
				className={
					embeddedPlayback || !hasAnalysis
						? "space-y-4"
						: "grid items-start gap-5 @min-[48rem]/source-panel:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)]"
				}
			>
				{!embeddedPlayback && (
					<div className="order-1 min-w-0 space-y-4 @min-[48rem]/source-panel:col-start-1 @min-[48rem]/source-panel:row-start-1">
						{link ? (
							<>
								<SelectNative
									id={`${id}-preview`}
									aria-label={t("library.playback")}
									value={link.key}
									onChange={(e) => {
										setSelectedLink(e.target.value);
										setFailedFile(null);
										setSeekRequest(undefined);
										setMediaTime(null);
										setVideoGeometry(null);
									}}
								>
									{playable.map((item) => (
										<option key={item.key} value={item.key}>
											{item.label}
										</option>
									))}
								</SelectNative>
								<PlaybackSurface
									url={link.url}
									previewId={link.key}
									kind={
										isLibraryFileKind(link.kind)
											? link.kind
											: link.kind === "DASH"
												? "DASH"
												: "HLS"
									}
									player={player}
									seekRequest={seekRequest}
									sceneAnalysis={analysis?.document}
									sceneAnalysisRevisionId={analysis?.id}
									onTimeChange={setMediaTime}
									onFilePreviewFailed={onFilePreviewFailed}
									onVideoGeometry={analysis ? updateVideoGeometry : undefined}
								/>
								{fileFailed && (
									<div className="flex flex-wrap items-center gap-2 text-sm text-zinc-400">
										<p>
											{language === "ja"
												? "保存先のファイルと読み取り権限を確認してください。"
												: "Check the file in storage and its read access."}
										</p>
										{playable.length > 1 && (
											<Button
												type="button"
												variant="secondary"
												size="sm"
												onClick={() =>
													document.getElementById(`${id}-preview`)?.focus()
												}
											>
												{language === "ja"
													? "別の映像を選ぶ"
													: "Choose another preview"}
											</Button>
										)}
									</div>
								)}
							</>
						) : (
							<p className="text-sm text-zinc-400" role="status">
								{t(
									hasPrivateOutput
										? "playback.reasonNotPublic"
										: "library.noPlayback",
								)}
							</p>
						)}
						{analysis && (
							<SceneTimeline
								key={analysis.id}
								document={analysis.document}
								time={mediaTime}
								onSeek={seek}
							/>
						)}
					</div>
				)}
				<div
					className={
						!hasAnalysis
							? "hidden"
							: embeddedPlayback
								? "space-y-4"
								: "order-2 min-w-0 space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 @min-[48rem]/source-panel:sticky @min-[48rem]/source-panel:top-4 @min-[48rem]/source-panel:col-start-2 @min-[48rem]/source-panel:row-start-1 @min-[48rem]/source-panel:row-span-2 @min-[48rem]/source-panel:max-h-[calc(100vh-2rem)] @min-[48rem]/source-panel:overflow-y-auto"
					}
				>
					{hasAnalysis && !embeddedPlayback && (
						<h2 className="font-semibold">{t("library.currentScene")}</h2>
					)}
					{hasAnalysis && (
						<label htmlFor={`${id}-locale`} className="block space-y-1 text-sm">
							{t("library.locale")}
							<SelectNative
								value={locale}
								id={`${id}-locale`}
								onChange={(e) => setLocale(e.target.value)}
							>
								{[...new Set([locale, ...locales])].map((item) => (
									<option key={item} value={item}>
										{item}
									</option>
								))}
							</SelectNative>
						</label>
					)}
					{hasAnalysis &&
						(analysis ? (
							<AnalysisView
								key={analysis.id}
								document={analysis.document}
								providerAnalysis={analysis.providerAnalysis}
								mode={embeddedPlayback ? "all" : "current"}
								currentTime={mediaTime}
								onSeek={embeddedPlayback ? embeddedPlayback.onSeek : seek}
							/>
						) : (
							<p>{t("library.missingLocale")}</p>
						))}
				</div>
				{analysis && !embeddedPlayback && (
					<section className="order-3 min-w-0 space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 @min-[48rem]/source-panel:col-start-1 @min-[48rem]/source-panel:row-start-2">
						<h3 className="font-semibold">{t("library.globalMetadata")}</h3>
						<p className="break-words font-medium">
							{analysis.document.title || t("library.unreported")}
						</p>
						<p className="whitespace-pre-wrap break-words text-sm text-zinc-300">
							{analysis.document.description || t("library.unreported")}
						</p>
						<div className="flex flex-wrap gap-1">
							{analysis.document.keywords.map((keyword) => (
								<span
									key={keyword}
									className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400"
								>
									{keyword}
								</span>
							))}
						</div>
						{[
							...analysis.document.sensitiveTopics,
							...analysis.document.iabSensitiveTopicTaxonomies,
						].length > 0 && (
							<p className="break-words text-sm">
								{t("library.classification")}:{" "}
								{[
									...analysis.document.sensitiveTopics,
									...analysis.document.iabSensitiveTopicTaxonomies,
								].join(" · ")}
							</p>
						)}
						<AnalysisHighlights providerAnalysis={analysis.providerAnalysis} />
						<ContentCredits credits={analysis.document.credits} />
						<AisaInsights
							key={`insights:${analysis.id}`}
							document={analysis.document}
							filePreview={filePreview}
							fileUnavailable={
								fileFailed
									? "failed"
									: !playable.some((item) => isLibraryFileKind(item.kind))
										? "absent"
										: undefined
							}
							geometry={previewGeometry}
							previewKey={previewKey ?? undefined}
							reference={catalogReference}
							onSeek={link ? seek : undefined}
						/>
						<AnalysisData
							key={`data:${analysis.id}`}
							document={analysis.document}
							providerAnalysis={analysis.providerAnalysis}
						/>
					</section>
				)}
			</div>
			{source.contents.length > 0 && embeddedPlayback && (
				<div>
					<h3 className="font-medium">{t("library.linked")}</h3>
					<ul>
						{source.contents.map((content) => (
							<li key={content.id}>
								<Link
									href={`/library/${content.id}`}
									className="text-emerald-400 text-sm underline"
								>
									{content.title}
									{content.archived ? ` · ${t("library.archived")}` : ""}
								</Link>
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
