"use client";

import {
	ACTIVE_VOD_CLIP_STATES,
	type VodClipDestinationInput,
	type VodClipDestinationOptions,
	type VodClipReceiptView,
	type VodClipWorkspaceView,
	vodClipObjectKey,
} from "@bitovp/core";
import {
	type InfiniteData,
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";
import { useDocumentOrganization } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { ApiError, apiFetch } from "@/lib/api";
import { useMutationAccess } from "@/lib/auth/use-role-access";
import { useSession } from "@/lib/auth/use-session";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { draftIdentity } from "@/lib/wizard-draft";
import { ClipProjects } from "./clip-projects";
import { vodClipCopy } from "./vod-clip-copy";
import { VodClipDestinationFields } from "./vod-clip-destination-fields";

function isTransientHistoryStatus(status: number) {
	return status === 408 || status === 429 || status >= 500;
}

function isTransientHistoryError(error: unknown) {
	return !(error instanceof ApiError) || isTransientHistoryStatus(error.status);
}

export function useVodClipHistory(
	contentId: string,
	enabled: boolean,
	analysisId?: string,
) {
	const organization = useDocumentOrganization();
	const queryClient = useQueryClient();
	const queryKey = [
		"vod-clips",
		organization,
		contentId,
		...(analysisId ? [analysisId] : []),
	] as const;
	const path = `/api/library/${contentId}/clip-analyses`;
	const canRead = enabled && Boolean(organization);
	const query = useInfiniteQuery({
		queryKey,
		enabled: canRead,
		initialPageParam: null as string | null,
		queryFn: ({ client, queryKey, signal, pageParam }) => {
			const cache = client.getQueryCache();
			const scope = { queryKey, exact: true };
			const entry = cache.find(scope);
			const snapshot = entry?.state;
			const params = new URLSearchParams();
			if (pageParam) params.set("before", pageParam);
			if (analysisId) params.set("analysisId", analysisId);
			return apiFetch<VodClipWorkspaceView>(
				bindPassiveRequestUrl(
					params.size ? `${path}?${params}` : path,
					organization ?? "",
				),
				{
					signal,
					onErrorStatus: (status) => {
						if (
							isTransientHistoryStatus(status) ||
							!entry ||
							!snapshot?.data ||
							cache.find(scope) !== entry ||
							entry.state.data !== snapshot.data ||
							entry.state.dataUpdateCount !== snapshot.dataUpdateCount
						)
							return;
						// A manual cache write survives cancellation and its rollback.
						client.setQueryData<InfiniteData<VodClipWorkspaceView>>(queryKey, {
							pages: [],
							pageParams: [],
						});
					},
				},
			);
		},
		retry: (failureCount, error) =>
			failureCount < 1 && isTransientHistoryError(error),
		getNextPageParam: (page) => page.nextCursor,
		select: ({ pages: [first, ...older] }) => {
			if (!first) return null;
			const receipts = new Map(first.receipts.map((row) => [row.id, row]));
			for (const page of older)
				for (const row of page.receipts)
					if (!receipts.has(row.id)) receipts.set(row.id, row);
			return { ...first, receipts: [...receipts.values()] };
		},
		refetchOnMount: "always",
		refetchInterval: (query) =>
			query.state.data?.pages[0]?.providerEnabled &&
			query.state.data.pages.some((page) =>
				page.receipts.some((row) => ACTIVE_VOD_CLIP_STATES.includes(row.state)),
			)
				? 5_000
				: false,
	});
	const data =
		canRead && (!query.isError || isTransientHistoryError(query.error))
			? query.data
			: undefined;
	const refreshFailed = Boolean(data) && query.isRefetchError;
	const isFetchInProgress = query.fetchStatus !== "idle";
	return {
		data,
		isPending: canRead && !data && !query.isError,
		isError: canRead && query.isError && !data,
		refreshFailed,
		earlierPageFailed: Boolean(data) && query.isFetchNextPageError,
		hasNextPage: Boolean(data) && query.hasNextPage,
		isFetchInProgress,
		loadMoreDisabled: isFetchInProgress || refreshFailed,
		fetchNextPage: () => {
			// Reconnection can settle a full refresh before React updates the button.
			const latest =
				queryClient.getQueryState<InfiniteData<VodClipWorkspaceView>>(queryKey);
			if (
				!canRead ||
				latest?.fetchStatus !== "idle" ||
				!latest.data?.pages.at(-1)?.nextCursor ||
				(latest.status === "error" &&
					(latest.fetchMeta?.fetchMore?.direction !== "forward" ||
						!isTransientHistoryError(latest.error)))
			)
				return;
			void query.fetchNextPage({ cancelRefetch: false });
		},
		refetch: query.refetch,
	};
}

export function VodClipHistoryNotice({
	history,
}: {
	history: ReturnType<typeof useVodClipHistory>;
}) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	if (!history.isError && !history.refreshFailed) return null;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<p
				role={history.isError ? "alert" : "status"}
				className="text-sm text-amber-300"
			>
				{history.isError ? copy.historyFailed : copy.refreshFailed}
			</p>
			<Button
				type="button"
				variant="secondary"
				size="sm"
				disabled={history.isFetchInProgress}
				onClick={() => void history.refetch()}
			>
				{t("editing.refresh")}
			</Button>
		</div>
	);
}

export function isVisibleVodClipReceipt(
	receipt: VodClipReceiptView,
	paused: boolean,
) {
	return (
		receipt.kind === "CLIP" ||
		Boolean(receipt.metadataUrl) ||
		(paused && ACTIVE_VOD_CLIP_STATES.includes(receipt.state))
	);
}

export function VodClipResults({
	receipts,
	paused = false,
	onLoadMore,
	loadMoreDisabled,
	earlierPageFailed,
}: {
	receipts: VodClipReceiptView[];
	paused?: boolean;
	onLoadMore?: () => void;
	loadMoreDisabled?: boolean;
	earlierPageFailed?: boolean;
}) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	const [selected, setSelected] = useState<string>();
	return (
		<ul className="space-y-2">
			{receipts
				.filter((receipt) => isVisibleVodClipReceipt(receipt, paused))
				.map((receipt) => (
					<li
						key={receipt.id}
						className="space-y-2 rounded-md border border-zinc-800 p-2 text-sm"
					>
						<div className="flex justify-between gap-2">
							<span>{new Date(receipt.createdAt).toLocaleString(locale)}</span>
							{receipt.metadataUrl ? (
								<a
									className="rounded text-emerald-400 underline"
									href={receipt.metadataUrl}
								>
									{t("jobDetail.standaloneAnalysisJson")}
								</a>
							) : (
								<span role="status" className="text-zinc-400">
									{paused && ACTIVE_VOD_CLIP_STATES.includes(receipt.state)
										? t("jobDetail.standaloneAnalysisPaused")
										: receipt.state === "FINISHED" &&
												receipt.renders.length === 0
											? copy.noClips
											: copy.states[receipt.state]}
								</span>
							)}
						</div>
						{receipt.renders.map((render) => (
							<div
								key={render.renderId}
								className="space-y-2 border-zinc-800 border-t pt-2"
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="min-w-0 flex-1 break-words">
										{render.title || copy.clip}
									</span>
									<span className="text-xs text-zinc-400">
										{render.kind === "INITIAL" ? copy.initial : copy.edited}
										{render.durationInSeconds !== undefined &&
											` · ${Math.round(render.durationInSeconds)}s`}
										{render.width && render.height
											? ` · ${render.width}×${render.height}`
											: ""}
									</span>
									<Button
										type="button"
										variant="secondary"
										size="sm"
										aria-expanded={selected === render.mediaUrl}
										onClick={() =>
											setSelected(
												selected === render.mediaUrl
													? undefined
													: render.mediaUrl,
											)
										}
									>
										{copy.preview}
									</Button>
									<a
										className="rounded text-emerald-400 underline"
										href={render.downloadUrl}
									>
										{copy.download}
									</a>
								</div>
								{selected === render.mediaUrl && (
									// biome-ignore lint/a11y/useMediaCaption: The provider may burn captions into the selected render version.
									<video
										aria-label={render.title || copy.clip}
										className="max-h-80 max-w-full"
										controls
										preload="metadata"
										src={render.mediaUrl}
									/>
								)}
							</div>
						))}
					</li>
				))}
			{onLoadMore && (
				<li className="space-y-1">
					{earlierPageFailed && (
						<p className="text-xs text-amber-300" role="status">
							{copy.olderFailed}
						</p>
					)}
					<Button
						type="button"
						variant="secondary"
						size="sm"
						disabled={loadMoreDisabled}
						onClick={onLoadMore}
					>
						{copy.older}
					</Button>
				</li>
			)}
		</ul>
	);
}

export function ClipMethodBadge({ method }: { method: "LOCAL" | "BITMOVIN" }) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	return (
		<p className="flex flex-wrap gap-2 text-xs text-zinc-400">
			<span>{copy.method}</span>
			<span className="text-zinc-200">
				{method === "LOCAL" ? copy.local : copy.provider}
			</span>
			<Link
				href="/settings/clip-editing"
				className="underline underline-offset-2"
			>
				{t("clipDiagnostics.title")}
			</Link>
		</p>
	);
}

export function VodClipWorkspace({ contentId }: { contentId: string }) {
	const organization = useDocumentOrganization();
	return (
		<ScopedVodClipWorkspace
			key={`${organization ?? ""}:${contentId}`}
			contentId={contentId}
			organization={organization}
		/>
	);
}

function ScopedVodClipWorkspace({
	contentId,
	organization,
}: {
	contentId: string;
	organization?: string;
}) {
	const { t, locale } = useT();
	const copy = vodClipCopy[locale];
	const [analysisId, setAnalysisId] = useState<string>();
	const query = useVodClipHistory(contentId, true, analysisId);
	const canMutate = useMutationAccess("library.edits.vod-clip");
	const session = useSession();
	const identity = !session.isFetching ? draftIdentity(session.data) : null;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [prompt, setPrompt] = useState("");
	const [subtitles, setSubtitles] = useState(false);
	const [destinationDraft, setDestinationDraft] = useState<{
		contentRevision: number;
		value: VodClipDestinationInput;
	} | null>(null);
	const submission = useRef(false);
	const request = useRef<{ payload: string; key: string } | null>(null);
	const data = query.data;
	const active = data?.receipts.find(
		(row) => row.id === data.currentAnalysisId,
	);
	const path = `/api/library/${contentId}/clip-analyses`;
	const isWriter =
		data?.providerEnabled &&
		data.method === "BITMOVIN" &&
		!query.refreshFailed &&
		canMutate &&
		Boolean(organization) &&
		identity?.[0] === organization;
	const canReadDestinations = Boolean(isWriter && data?.canPrepare);
	const destinationQuery = useQuery({
		queryKey: [
			"vod-clip-destinations",
			organization,
			contentId,
			data?.settingsVersion,
			data?.contentRevision,
		],
		enabled: canReadDestinations,
		queryFn: ({ signal }) =>
			apiFetch<VodClipDestinationOptions>(
				bindPassiveRequestUrl(`${path}/destinations`, organization ?? ""),
				{ signal },
			),
		retry: false,
	});
	const options =
		canReadDestinations && !destinationQuery.isError
			? destinationQuery.data
			: undefined;
	const draftRevisionChanged =
		data &&
		destinationDraft &&
		data.contentRevision !== destinationDraft.contentRevision;
	if (draftRevisionChanged) setDestinationDraft(null);
	const draftDestination = draftRevisionChanged
		? null
		: (destinationDraft?.value ?? null);
	const currentDestination = data?.destination ?? null;
	const selectedDestination = draftDestination ?? currentDestination;
	const prefix = selectedDestination?.prefix;
	const normalizedPrefix = prefix?.trim() ? vodClipObjectKey(prefix) : null;
	const destinationChanged = Boolean(
		draftDestination &&
			(draftDestination.id !== currentDestination?.id ||
				draftDestination.kind !== currentDestination.kind ||
				draftDestination.credentialId !== currentDestination.credentialId ||
				normalizedPrefix !== currentDestination.prefix),
	);
	const matchingOptions =
		options?.outputs.some(
			({ id, kind }) =>
				id === selectedDestination?.id && kind === selectedDestination.kind,
		) &&
		options.credentials.some(
			({ id, kind }) =>
				id === selectedDestination?.credentialId &&
				kind === selectedDestination.kind,
		);
	const destination =
		selectedDestination &&
		normalizedPrefix &&
		(!destinationChanged || matchingOptions)
			? { ...selectedDestination, prefix: normalizedPrefix }
			: null;
	const showPrepare =
		!active ||
		active.state === "FAILED" ||
		(active.state === "READY" && destinationChanged);
	const retryAnalysisId =
		!destinationChanged && active?.state === "FAILED" ? active.id : null;
	const showGenerate = active?.state === "READY" && !destinationChanged;
	const canSubmit = isWriter && !busy;
	const canPrepare =
		canSubmit && showPrepare && data?.canPrepare && destination !== null;
	const canGenerate =
		canSubmit && showGenerate && data?.canGenerate && Boolean(prompt.trim());
	async function submit(generate: boolean) {
		if (!data?.settingsVersion || !identity || submission.current) return;
		if (generate ? !canGenerate : !canPrepare) return;
		submission.current = true;
		setBusy(true);
		setError("");
		const headers = { [CREATE_SESSION_HEADER]: JSON.stringify(identity) };
		try {
			if (generate && active) {
				const payload = JSON.stringify([
					active.id,
					data.settingsVersion,
					prompt.trim(),
					subtitles,
				]);
				const key =
					request.current?.payload === payload
						? request.current.key
						: crypto.randomUUID();
				request.current = { payload, key };
				await apiFetch<unknown>(`${path}/${active.id}/clipping-jobs`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						settingsVersion: data.settingsVersion,
						requestKey: key,
						prompt: prompt.trim(),
						subtitles,
					}),
				});
				request.current = null;
			} else if (destination) {
				const receipt = await apiFetch<VodClipReceiptView>(path, {
					method: "POST",
					headers,
					body: JSON.stringify({
						settingsVersion: data.settingsVersion,
						contentRevision: data.contentRevision,
						destination,
						...(retryAnalysisId
							? { retryAnalysisTaskId: retryAnalysisId }
							: {}),
					}),
				});
				if (receipt.id && receipt.id !== analysisId) {
					setAnalysisId(receipt.id);
					return;
				}
			}
			await query.refetch();
		} catch (failure) {
			setError(
				failure instanceof ApiError &&
					(failure.details as { code?: unknown })?.code ===
						"CLIP_METHOD_CHANGED"
					? copy.changed
					: copy.startFailed,
			);
			await query.refetch();
		} finally {
			submission.current = false;
			setBusy(false);
		}
	}
	return (
		<div className="mx-auto max-w-4xl space-y-4">
			<Link
				className="text-sm text-emerald-400 underline"
				href={`/library/${contentId}`}
			>
				{t("library.title")}
			</Link>
			<h1 className="font-semibold text-xl">{t("editing.projects")}</h1>
			<ClipMethodBadge method={data?.method ?? "BITMOVIN"} />
			{query.isPending && <p role="status">{t("common.loading")}</p>}
			<VodClipHistoryNotice history={query} />
			{error && (
				<p role="alert" className="text-sm text-amber-300">
					{error}
				</p>
			)}
			{data && (!data.providerEnabled || data.method !== "BITMOVIN") && (
				<p role="status">
					{data.method === "LOCAL" ? copy.changed : copy.unavailable}
				</p>
			)}
			{data?.providerEnabled && data.method === "BITMOVIN" && (
				<>
					<section className="space-y-2 rounded-lg border border-zinc-800 p-4">
						<h2 className="font-semibold">{copy.prepare}</h2>
						{data.sourceName && (
							<p className="text-sm text-zinc-300">
								{copy.source} <strong>{data.sourceName}</strong>
							</p>
						)}
						{!options?.outputs.length && data.outputPath && (
							<p className="break-words text-sm text-zinc-400">
								{copy.destination} {data.outputPath}
							</p>
						)}
						{options && options.outputs.length > 0 && (
							<VodClipDestinationFields
								options={options}
								value={selectedDestination}
								disabled={
									busy ||
									Boolean(
										active &&
											active.state !== "READY" &&
											active.state !== "FAILED",
									)
								}
								onChange={(value) =>
									setDestinationDraft({
										contentRevision: data.contentRevision,
										value,
									})
								}
							/>
						)}
						{options?.outputs.length === 0 && (
							<p role="status" className="text-sm text-zinc-400">
								{copy.noDestinations}
							</p>
						)}
						{canReadDestinations && destinationQuery.isError && (
							<div className="flex flex-wrap items-center gap-2">
								<p role="status" className="text-sm text-zinc-400">
									{copy.destinationsFailed}
								</p>
								<Button
									type="button"
									size="sm"
									variant="secondary"
									disabled={destinationQuery.isFetching}
									onClick={() => void destinationQuery.refetch()}
								>
									{t("editing.refresh")}
								</Button>
							</div>
						)}
						{canReadDestinations && destinationQuery.isPending && (
							<p role="status" className="text-sm text-zinc-400">
								{t("common.loading")}
							</p>
						)}
						{!data.canPrepare && !data.canGenerate && !active && (
							<p role="status" className="text-sm text-zinc-400">
								{copy.sourceUnavailable}
							</p>
						)}
						{active && !destinationChanged && (
							<p role="status" className="text-sm text-zinc-300">
								{copy.states[active.state]}
							</p>
						)}
						{canMutate && showPrepare && (
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									variant="secondary"
									disabled={!canPrepare}
									onClick={() => void submit(false)}
								>
									{retryAnalysisId ? copy.retry : copy.start}
								</Button>
								{destinationChanged && currentDestination && (
									<Button
										type="button"
										variant="ghost"
										disabled={busy}
										onClick={() => setDestinationDraft(null)}
									>
										{copy.resetDestination}
									</Button>
								)}
							</div>
						)}
					</section>
					{canMutate && showGenerate && (
						<form
							className="space-y-3 rounded-lg border border-zinc-800 p-4"
							onSubmit={(event) => {
								event.preventDefault();
								void submit(true);
							}}
						>
							<label className="block text-sm">
								{copy.prompt}
								<textarea
									value={prompt}
									onChange={(event) => setPrompt(event.target.value)}
									maxLength={4000}
									required
									rows={3}
									className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 p-2"
								/>
							</label>
							<label className="flex items-center gap-2 text-sm">
								<input
									type="checkbox"
									checked={subtitles}
									onChange={(event) => setSubtitles(event.target.checked)}
								/>
								{copy.subtitles}
							</label>
							<Button type="submit" disabled={!canGenerate}>
								{copy.generate}
							</Button>
						</form>
					)}
				</>
			)}
			{data && (
				<VodClipResults
					receipts={data.receipts}
					paused={!data.providerEnabled}
					onLoadMore={query.hasNextPage ? query.fetchNextPage : undefined}
					loadMoreDisabled={query.loadMoreDisabled}
					earlierPageFailed={query.earlierPageFailed}
				/>
			)}
			<ClipProjects contentId={contentId} readOnly showCreate={false} />
		</div>
	);
}
