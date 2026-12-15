"use client";

import { deriveProviderLifecycle } from "@bitovp/core";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { CopyableId } from "@/components/copyable-id";
import { DeleteResourceButton } from "@/components/delete-resource-button";
import { useRestoreOperationListRow } from "@/components/operation-list-navigation";
import { useDocumentOrganization } from "@/components/providers";
import {
	ResizableTable,
	type ResizableTableColumn,
} from "@/components/resizable-table";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { Input, SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { localizedCustomerError } from "@/lib/customer-error";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import {
	LIVE_DELIVERY_FILTERS,
	type LiveDeliveryFilter,
	liveDeliveryFilter,
} from "@/lib/live-delivery";
import {
	discardOperationListReturn,
	type OperationListReturn,
	operationListLinkId,
	readOperationListReturn,
	recordOperationListOpen,
} from "@/lib/operation-list-return";
import {
	arrangeChannels,
	DEFAULT_LIVE_LIST_PREFS,
	LIVE_LIST_FILTERS,
	LIVE_LIST_SORTS,
	type LiveListFilter,
	type LiveListSort,
	readLiveListPrefs,
	writeLiveListPrefs,
} from "./channel-health";
import { HealthCell, NextEventCell, RuntimeCell } from "./channel-row-cells";
import { isActiveChannelStatus, type LiveChannelListItem } from "./live-shared";
import { LiveStatusBadge } from "./live-status-badge";

type Page = {
	items: LiveChannelListItem[];
	nextCursor?: string;
	/** The route's own clock — every age and countdown is anchored to it. */
	serverNow?: string;
};

type ListClockAnchor = {
	serverAt: Date;
	receivedWallMs: number;
	receivedMonotonicMs: number;
};

// Retain response age when the list remounts with cached query data.
const elapsedByAnchor = new WeakMap<ListClockAnchor, number>();

function sampleListClock(anchor: ListClockAnchor | null) {
	const wallMs = Date.now();
	return {
		anchor,
		wallMs,
		elapsedMs: anchor
			? Math.max(
					elapsedByAnchor.get(anchor) ?? 0,
					performance.now() - anchor.receivedMonotonicMs,
					wallMs - anchor.receivedWallMs,
				)
			: 0,
	};
}

/**
 * Channel health, schedule and runtime come from the paginated list payload.
 * Row actions share the VOD list's direct, confirmed delete control.
 */
export function ChannelsClient() {
	const { t } = useT();
	const organizationId = useDocumentOrganization();
	const columns: readonly ResizableTableColumn[] = [
		{
			id: "name",
			label: t("common.name"),
			width: 240,
			minWidth: 144,
			flex: true,
		},
		{ id: "status", label: t("common.status"), width: 132, minWidth: 120 },
		{ id: "health", label: t("live.list.health"), width: 248, minWidth: 156 },
		{
			id: "nextEvent",
			label: t("live.list.nextEvent"),
			width: 128,
			minWidth: 96,
		},
		{ id: "runtime", label: t("live.list.runtime"), width: 120, minWidth: 88 },
		{ id: "created", label: t("common.created"), width: 156, minWidth: 96 },
		{
			id: "actions",
			label: t("common.actions"),
			width: 92,
			minWidth: 88,
			align: "right",
		},
	];
	const queryClient = useQueryClient();
	const [prefs, setPrefs] = useState(DEFAULT_LIVE_LIST_PREFS);
	const [delivery, setDelivery] = useState<LiveDeliveryFilter | "">("");
	const [query, setQuery] = useState("");
	const [restore, setRestore] = useState<OperationListReturn>();
	/**
	 * Read AFTER mount, never during render: the server renders this component
	 * too, and seeding state from localStorage would hydrate-mismatch every row
	 * for any viewer whose stored filter is not the default.
	 */
	useEffect(() => {
		const state = readOperationListReturn("live", organizationId);
		const stored = readLiveListPrefs();
		const filter = LIVE_LIST_FILTERS.find(
			(value) => value === state?.filters.filter,
		);
		const sort = LIVE_LIST_SORTS.find((value) => value === state?.filters.sort);
		setPrefs({ filter: filter ?? stored.filter, sort: sort ?? stored.sort });
		setDelivery(liveDeliveryFilter(state?.filters.delivery) ?? "");
		setQuery(state?.filters.query ?? "");
		setRestore(state);
	}, [organizationId]);

	const channels = useInfiniteQuery({
		queryKey: delivery ? ["live-channels", delivery] : ["live-channels"],
		queryFn: async ({ pageParam }) => {
			const params = new URLSearchParams();
			if (delivery) params.set("delivery", delivery);
			if (pageParam) params.set("cursor", pageParam);
			const page = await apiFetch<Page>(
				`/api/live-channels${params.size ? `?${params}` : ""}`,
			);
			// Keep a distinct clock anchor for each successful fetch even if
			// the three clock readings match a preceding response.
			const serverAt = new Date(page.serverNow ?? "");
			const clock: ListClockAnchor | null = Number.isFinite(serverAt.getTime())
				? {
						serverAt,
						receivedWallMs: Date.now(),
						receivedMonotonicMs: performance.now(),
					}
				: null;
			return { ...page, clock };
		},
		initialPageParam: "",
		getNextPageParam: (last) => last.nextCursor ?? null,
		// A live channel can be on a later page after the operator loads more.
		refetchInterval: (query_) =>
			query_.state.data?.pages.some((page) =>
				page.items.some((channel) => isActiveChannelStatus(channel.status)),
			)
				? 10_000
				: 60_000,
	});
	const items = useMemo(
		() => channels.data?.pages.flatMap((p) => p.items) ?? [],
		[channels.data],
	);
	const clock =
		channels.data?.pages.findLast((page) => page.clock)?.clock ?? null;
	const [clockTick, setClockTick] = useState(() => sampleListClock(clock));
	useLayoutEffect(() => {
		// A cached response can expire on the first render, before a timer fires.
		if (clock && clockTick.anchor === clock) {
			elapsedByAnchor.set(
				clock,
				Math.max(elapsedByAnchor.get(clock) ?? 0, clockTick.elapsedMs),
			);
		}
	}, [clock, clockTick]);
	useEffect(() => {
		// Age cached evidence even when polling fails. The greatest elapsed
		// time for this response survives sleep and backward clock corrections.
		const id = setInterval(() => setClockTick(sampleListClock(clock)), 10_000);
		return () => clearInterval(id);
	}, [clock]);
	const anchoredNowMs = clock
		? clock.serverAt.getTime() +
			Math.max(
				elapsedByAnchor.get(clock) ?? 0,
				clockTick.anchor === clock ? clockTick.elapsedMs : 0,
			)
		: clockTick.wallMs;

	const rows = useMemo(
		() =>
			arrangeChannels(
				items,
				{ filter: prefs.filter, query, sort: prefs.sort },
				anchoredNowMs,
			),
		[items, prefs.filter, prefs.sort, query, anchoredNowMs],
	);
	const pageCount = channels.data?.pages.length ?? 0;
	useRestoreOperationListRow(restore, setRestore, pageCount, channels);

	const discardRestoredList = () => {
		discardOperationListReturn("live");
		setRestore(undefined);
	};
	const setFilter = (filter: LiveListFilter) => {
		discardRestoredList();
		const next = { ...prefs, filter };
		setPrefs(next);
		writeLiveListPrefs(next);
	};
	const setSort = (sort: LiveListSort) => {
		discardRestoredList();
		const next = { ...prefs, sort };
		setPrefs(next);
		writeLiveListPrefs(next);
	};

	// Per-row delete (terminal-only — disabled while PROVISIONING/RUNNING/
	// STOPPING, mirroring the route's 409 guard). Deletes the channel + its
	// feeders/heartbeats/live VMAF (LOCAL only); refetch on success.
	const remove = useMutation({
		mutationFn: (id: string) =>
			apiFetch(`/api/live-channels/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["live-channels"] });
		},
	});

	return (
		<section>
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h1 className="font-semibold text-xl text-zinc-50">
						{t("live.title")}
					</h1>
				</div>
				<RoleAccess control="live.channels.create">
					<Link
						href="/live/new"
						// #101: nowrap + shrink-0 — the ja label used to wrap to two
						// lines inside the fixed h-9 at narrow widths and burst the
						// pill; the header row wraps as a whole instead.
						className="inline-flex h-9 shrink-0 items-center whitespace-nowrap rounded-md bg-emerald-600 px-4 font-medium text-sm text-white transition-colors hover:bg-emerald-500"
					>
						{t("live.newChannel")}
					</Link>
				</RoleAccess>
			</header>

			<div className="mt-6 flex flex-wrap items-center gap-3">
				<div className="flex items-center gap-2 text-xs text-zinc-400">
					<label htmlFor="live-list-delivery">{t("liveDelivery.filter")}</label>
					<InfoHint
						labelFor={t("liveDelivery.filter")}
						text={t("liveDelivery.filterHelp")}
					/>
					<SelectNative
						id="live-list-delivery"
						value={delivery}
						className="w-48"
						onChange={(e) => {
							discardRestoredList();
							setDelivery(liveDeliveryFilter(e.target.value) ?? "");
						}}
					>
						<option value="">{t("live.list.filterAll")}</option>
						{LIVE_DELIVERY_FILTERS.map((key) => (
							<option key={key} value={key}>
								{t(`liveDelivery.${key}`)}
							</option>
						))}
					</SelectNative>
				</div>
				<div className="flex items-center gap-2 text-xs text-zinc-400">
					<label htmlFor="live-list-filter">{t("live.list.filter")}</label>
					<InfoHint
						labelFor={t("live.list.filter")}
						text={t("live.list.filterErrorHint")}
					/>
					<SelectNative
						id="live-list-filter"
						className="w-44"
						value={prefs.filter}
						onChange={(e) => setFilter(e.target.value as LiveListFilter)}
					>
						<option value="all">{t("live.list.filterAll")}</option>
						<option value="active">{t("live.list.filterActive")}</option>
						<option value="error">{t("live.list.filterError")}</option>
						<option value="soon">{t("live.list.filterSoon")}</option>
					</SelectNative>
				</div>
				<div className="flex items-center gap-2 text-xs text-zinc-400">
					<label htmlFor="live-list-sort">{t("live.list.sort")}</label>
					<SelectNative
						id="live-list-sort"
						className="w-44"
						value={prefs.sort}
						onChange={(e) => setSort(e.target.value as LiveListSort)}
					>
						<option value="created">{t("live.list.sortCreated")}</option>
						<option value="anomaly">{t("live.list.sortAnomaly")}</option>
					</SelectNative>
				</div>
				<div className="flex items-center gap-2 text-xs text-zinc-400">
					<label htmlFor="live-list-search">{t("common.name")}</label>
					<Input
						id="live-list-search"
						className="w-48"
						placeholder={t("live.list.searchPlaceholder")}
						value={query}
						onChange={(e) => {
							discardRestoredList();
							setQuery(e.target.value);
						}}
					/>
				</div>
				{prefs.filter !== "all" || query || delivery ? (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							setFilter("all");
							setDelivery("");
							setQuery("");
						}}
					>
						{t("common.clear")}
					</Button>
				) : null}
			</div>
			{/* Honest about scope: sorting and filtering see the LOADED rows,
			    not the whole table — the route pages by createdAt. */}
			{channels.hasNextPage ? (
				<p className="mt-2 text-xs text-zinc-500">
					{t("live.list.scopeNote", { count: items.length })}
				</p>
			) : null}

			{remove.isError ? (
				<p role="alert" className="mt-3 text-red-400 text-sm">
					{localizedCustomerError(t, remove.error, "live.deleteFailed")}
				</p>
			) : null}

			{channels.isError ? (
				<div className="mt-6 space-y-2">
					<p role="alert" className="text-red-400 text-sm">
						{t("live.loadFailed")}
					</p>
					<Button
						variant="secondary"
						size="sm"
						disabled={channels.isFetching}
						onClick={() =>
							channels.isFetchNextPageError
								? channels.fetchNextPage()
								: channels.refetch()
						}
					>
						{t("common.retry")}
					</Button>
				</div>
			) : null}
			{!channels.isError || channels.data ? (
				<div className="mt-4 overflow-x-auto rounded-lg border border-zinc-800">
					<ResizableTable
						storageKey="ovp-live-channel-column-widths"
						columns={columns}
					>
						<tbody className="divide-y divide-zinc-800/70">
							{rows.map(({ item: channel, health }) => (
								<tr key={channel.id} className="hover:bg-zinc-900/40">
									<td className="px-3 py-2 align-top">
										<Link
											id={operationListLinkId("live", channel.id)}
											href={`/live/${channel.id}`}
											onNavigate={() =>
												recordOperationListOpen(
													"live",
													organizationId,
													channel.id,
													{ ...prefs, query, ...(delivery && { delivery }) },
													pageCount,
												)
											}
											title={channel.name}
											className="block truncate text-zinc-200 hover:text-emerald-400"
										>
											{channel.name}
										</Link>
										{channel.origin === "AISA_IMPORTED" ? (
											<p className="mt-0.5 text-xs text-zinc-500">
												{t("aisaLive.importedRun")}
											</p>
										) : null}
										{/* Demoted from its own column : identity, not a
										 * monitoring value — one click from the clipboard,
										    and no longer competing with Health for width. */}
										{channel.bitmovinEncodingId ? (
											<CopyableId
												value={channel.bitmovinEncodingId}
												label={t("live.encodingId")}
												className="mt-0.5"
											/>
										) : null}
									</td>
									<td className="wrap-anywhere px-3 py-2 align-top [&>span]:max-w-full [&>span]:whitespace-normal">
										<LiveStatusBadge
											status={channel.status}
											providerLifecycle={deriveProviderLifecycle(
												channel.health?.provider ?? null,
												anchoredNowMs,
											)}
										/>
									</td>
									<td className="wrap-anywhere px-3 py-2 align-top [&_[data-health-facet]]:whitespace-normal">
										<HealthCell health={health} />
									</td>
									<td className="wrap-anywhere px-3 py-2 align-top">
										<NextEventCell
											nextSchedule={channel.nextSchedule}
											nowMs={anchoredNowMs}
										/>
									</td>
									<td className="wrap-anywhere px-3 py-2 align-top">
										<RuntimeCell health={health} />
									</td>
									<td className="wrap-anywhere px-3 py-2 align-top text-xs text-zinc-400">
										{formatDateTime(channel.createdAt)}
									</td>
									<td className="px-3 py-2 text-right align-top">
										<RoleAccess control="live.channels.delete">
											<DeleteResourceButton
												resourceLabel={channel.name}
												disabled={isActiveChannelStatus(channel.status)}
												disabledReason={t("live.stopBeforeDeleting")}
												confirmTitle={t("live.deleteNamed", {
													name: channel.name,
												})}
												confirmDescription={t("live.deleteConfirm")}
												pending={
													remove.isPending && remove.variables === channel.id
												}
												onConfirm={() => remove.mutate(channel.id)}
											/>
										</RoleAccess>
									</td>
								</tr>
							))}
							{!channels.isLoading && items.length === 0 ? (
								<tr>
									<td
										colSpan={columns.length}
										className="px-3 py-10 text-center text-sm text-zinc-500"
									>
										{t("live.emptyHint")}
									</td>
								</tr>
							) : null}
							{items.length > 0 && rows.length === 0 ? (
								<tr>
									<td
										colSpan={columns.length}
										className="px-3 py-10 text-center text-sm text-zinc-500"
									>
										{t("live.list.matchNone")}
									</td>
								</tr>
							) : null}
						</tbody>
					</ResizableTable>
					{channels.hasNextPage ? (
						<div className="border-zinc-800 border-t p-2">
							<Button
								variant="secondary"
								size="sm"
								disabled={channels.isFetching}
								onClick={() => channels.fetchNextPage()}
							>
								{channels.isFetchingNextPage
									? t("common.loading")
									: t("live.loadMore")}
							</Button>
						</div>
					) : null}
				</div>
			) : null}
		</section>
	);
}
