"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import type {
	AisaLiveClipPage,
	AisaLiveClipRender,
} from "@/lib/aisa-live/clips";
import type { AisaPlaybackMoment } from "@/lib/aisa-live/playback";
import { ApiError, apiFetch } from "@/lib/api";
import { useSession } from "@/lib/auth/use-session";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";

const PAGE_SIZE = 25;
type Run = {
	bitmovinAccountId: string;
	analysisId: string;
	encodingId: string;
	enabled?: boolean;
};
type Scope = {
	base: string;
	query: string;
	analysisId: string;
	organizationId: string;
};
type SourceActions = {
	canOpenSource?: (range: AisaPlaybackMoment) => boolean;
	onOpenSource?: (range: AisaPlaybackMoment) => void;
};

function useClipScope({
	bitmovinAccountId,
	analysisId,
	encodingId,
}: Run): Scope | null {
	const session = useSession();
	if (
		session.status !== "success" ||
		!session.data.configured ||
		!session.data.authenticated
	)
		return null;
	const organizationId = session.data.organizationId;
	if (!organizationId) return null;
	return {
		base: `/api/live/analyses/${encodeURIComponent(analysisId)}/clips`,
		query: new URLSearchParams({
			bitmovinAccountId,
			encodingId,
			expectedOrganizationId: organizationId,
		}).toString(),
		analysisId,
		organizationId,
	};
}

function useClipPage(
	scope: Scope | null,
	offset: number,
	enabled: boolean,
	poll = false,
) {
	return useQuery({
		queryKey: ["aisa-live-clips", scope?.base, scope?.query, offset],
		enabled: Boolean(scope && enabled),
		queryFn: async ({ signal }) => {
			if (!scope) throw new Error("Live clip scope not available");
			const data = await apiFetch<AisaLiveClipPage>(
				`${scope.base}?${scope.query}&offset=${offset}&limit=${PAGE_SIZE}`,
				{ signal, cache: "no-store" },
			);
			if (
				data.offset !== offset ||
				data.items.some((clip) => clip.analysisId !== scope.analysisId)
			)
				throw new Error("Unexpected Live clip scope");
			return data;
		},
		retry: false,
		staleTime: 5_000,
		refetchInterval: poll ? 5_000 : false,
	});
}

export function useAisaLiveClipsAvailability({ enabled = true, ...run }: Run) {
	const page = useClipPage(useClipScope(run), 0, enabled);
	return enabled && Boolean(page.data);
}

export function AisaLiveClips({
	canOpenSource,
	onOpenSource,
	...run
}: Run & SourceActions) {
	const scope = useClipScope(run);
	return scope && run.enabled !== false ? (
		<ClipList
			key={`${scope.base}?${scope.query}`}
			{...{ scope, canOpenSource, onOpenSource }}
		/>
	) : null;
}

function formatTime(seconds: number) {
	const whole = Math.floor(seconds);
	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function ClipList({
	scope,
	canOpenSource,
	onOpenSource,
}: { scope: Scope } & SourceActions) {
	const { t } = useT();
	const [offset, setOffset] = useState(0);
	const [selectedId, setSelectedId] = useState<string>();
	const page = useClipPage(scope, offset, true, true);
	const items = page.data?.items ?? [];
	const selected = items.find((clip) => clip.clipId === selectedId) ?? items[0];
	return (
		<div className="space-y-3">
			{page.isError ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("aisaLive.clipsUnavailable")}
				</p>
			) : null}
			{page.isPending ? (
				<p className="text-sm text-zinc-400">{t("aisaLive.previewLoading")}</p>
			) : null}
			{page.isSuccess && page.data.totalCount === 0 ? (
				<p className="text-sm text-zinc-400">{t("aisaLive.clipsEmpty")}</p>
			) : null}
			{selected ? (
				<div className="grid gap-4 sm:grid-cols-[minmax(0,13rem)_1fr]">
					<ClipPreview
						key={`${selected.clipId}:${selected.initialRenderId}`}
						{...{ scope, selected, canOpenSource, onOpenSource }}
					/>
					<ul className="space-y-1">
						{items.map((clip) => (
							<li key={clip.clipId}>
								<button
									type="button"
									aria-pressed={selected.clipId === clip.clipId}
									className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-zinc-800 aria-pressed:bg-zinc-800"
									onClick={() => setSelectedId(clip.clipId)}
								>
									<span className="min-w-0 break-words">{clip.summary}</span>
									{clip.renderStatus === "FINISHED" ? null : (
										<span className="shrink-0 text-xs text-zinc-400">
											{t(
												clip.renderStatus === "ERROR"
													? "aisaLive.clipFailed"
													: "aisaLive.clipPreparing",
											)}
										</span>
									)}
								</button>
							</li>
						))}
					</ul>
				</div>
			) : null}
			{offset > 0 || (page.data?.totalCount ?? 0) > PAGE_SIZE ? (
				<div className="flex gap-2">
					<Button
						variant="secondary"
						size="sm"
						disabled={offset === 0}
						onClick={() => setOffset(offset - PAGE_SIZE)}
					>
						{t("aisaLive.clipPrevious")}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						disabled={(page.data?.totalCount ?? 0) <= offset + PAGE_SIZE}
						onClick={() => setOffset(offset + PAGE_SIZE)}
					>
						{t("aisaLive.clipNext")}
					</Button>
				</div>
			) : null}
		</div>
	);
}

function retentionRemaining(render: AisaLiveClipRender | undefined) {
	return render?.availableUntil
		? Date.parse(render.availableUntil) - Date.now()
		: Infinity;
}

function canRetryClipRead(error: Error | null) {
	return (
		!(error instanceof ApiError) ||
		error.status === 408 ||
		error.status === 429 ||
		error.status >= 500
	);
}

function ClipPreview({
	scope,
	selected,
	canOpenSource,
	onOpenSource,
}: {
	scope: Scope;
	selected: AisaLiveClipPage["items"][number];
} & SourceActions) {
	const { t } = useT();
	const [mediaFailed, setMediaFailed] = useState(false);
	const path = `${scope.base}/${encodeURIComponent(selected.clipId)}/renders/${encodeURIComponent(selected.initialRenderId)}`;
	const detail = useQuery({
		queryKey: ["aisa-live-clip-render", path, scope.query],
		queryFn: async ({ signal }) => {
			const data = await apiFetch<AisaLiveClipRender>(
				`${path}?${scope.query}`,
				{ signal, cache: "no-store" },
			);
			if (
				data.analysisId !== scope.analysisId ||
				data.clipId !== selected.clipId ||
				data.renderId !== selected.initialRenderId
			)
				throw new Error("Unexpected Live clip version");
			return data;
		},
		retry: false,
		refetchInterval: (query) => {
			const { data: render, error } = query.state;
			const remaining = retentionRemaining(render);
			if (
				(render?.status ?? selected.renderStatus) === "ERROR" ||
				!canRetryClipRead(error)
			)
				return false;
			if (render?.sourceAvailability === "pending")
				return remaining > 0 ? Math.min(remaining + 100, 5_000) : 5_000;
			if (remaining <= 0) return false;
			if (!render?.mediaReady || error) return Math.min(remaining + 100, 5_000);
			return Number.isFinite(remaining)
				? Math.min(remaining + 100, 60_000)
				: false;
		},
	});
	const render = detail.data;
	const expired = retentionRemaining(render) <= 0;
	const failed = (render?.status ?? selected.renderStatus) === "ERROR";
	const canRetry = !expired && !failed && canRetryClipRead(detail.error);
	const unavailable =
		detail.isError || (render?.status === "FINISHED" && !render.mediaReady);
	const mediaUrl =
		render?.mediaReady && canRetry
			? bindPassiveRequestUrl(
					`${path}/media?${scope.query}`,
					scope.organizationId,
				)
			: null;
	const ranges =
		render?.sourceRanges.filter((range) => canOpenSource?.(range)) ?? [];
	const status = expired
		? "aisaLive.clipExpired"
		: failed
			? "aisaLive.clipFailed"
			: mediaFailed || unavailable
				? "aisaLive.clipPlaybackUnavailable"
				: "aisaLive.clipPreparing";
	return (
		<div className="min-w-0 space-y-2">
			{mediaUrl && !mediaFailed ? (
				// biome-ignore lint/a11y/useMediaCaption: Live clip renders expose a muxed MP4 without supplemental captions.
				<video
					aria-label={selected.summary}
					className="aspect-[9/16] max-h-80 w-full rounded-md bg-black"
					controls
					playsInline
					preload="metadata"
					src={mediaUrl}
					onError={() => {
						setMediaFailed(true);
						void detail.refetch();
					}}
				/>
			) : (
				<p role="status" className="text-sm text-zinc-400">
					{t(status)}
				</p>
			)}
			{render?.durationInSeconds !== undefined ? (
				<p className="text-xs text-zinc-400">
					{formatTime(render.durationInSeconds)}
				</p>
			) : null}
			<div className="flex flex-wrap gap-2">
				{mediaUrl ? (
					<a
						className={buttonVariants({ variant: "secondary", size: "sm" })}
						href={`${mediaUrl}&download=1`}
						download
					>
						{t("aisaLive.clipDownload")}
					</a>
				) : null}
				{canRetry && (mediaFailed || unavailable) ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={detail.isFetching}
						onClick={() => {
							setMediaFailed(false);
							void detail.refetch();
						}}
					>
						{t("aisaLive.clipRetry")}
					</Button>
				) : null}
				{onOpenSource
					? ranges.map((range, index) => (
							<Button
								key={`${index}:${range.startInSeconds}:${range.endInSeconds}`}
								variant="secondary"
								size="sm"
								onClick={() => onOpenSource(range)}
							>
								{ranges.length === 1
									? t("aisaLive.clipSource")
									: t("aisaLive.clipSourceAt", {
											time: formatTime(range.startInSeconds),
										})}
							</Button>
						))
					: null}
			</div>
		</div>
	);
}
