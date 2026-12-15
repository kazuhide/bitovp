"use client";

import type { LiveChannelStatus } from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { activityQuery } from "@/lib/activity-query";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import type { HeartbeatReceiptPage } from "@/lib/server/heartbeat-receipt-value";
import { broadcastTime } from "./broadcast-clock";
import { DetailSummary, DetailTitle } from "./detail-typography";
import { incomingMbps } from "./heartbeat";
import {
	type HeartbeatWindow,
	heartbeatWindowContains,
} from "./heartbeat-correlation";
import { SectionHelp } from "./section-card";
import { UploadOutliers } from "./upload-outliers";

const RECEIPTS_API = "/api/live-channels/[id]/runs/[runId]/heartbeat-receipts";
const ended = (status: string | undefined) =>
	status === "STOPPED" || status === "ERROR";

/** Mounted only inside the existing OPERATOR-gated heartbeat log. */
export function PushHeartbeatLog({
	channelId,
	runId,
	currentRunId,
	currentRunActive,
	currentRunEnded = false,
	currentRunStatus,
	open,
	timeWindow,
	utc = true,
}: {
	channelId: string;
	runId: string;
	currentRunId: string | null;
	currentRunActive: boolean;
	currentRunEnded?: boolean;
	currentRunStatus?: LiveChannelStatus;
	open: boolean;
	timeWindow?: HeartbeatWindow;
	utc?: boolean;
}) {
	const { t } = useT();
	const [cursor, setCursor] = useState<string>();
	const [inspection, setInspection] = useState<{
		page: HeartbeatReceiptPage;
		drawers: Set<string>;
	} | null>(null);
	const [visible, setVisible] = useState(
		() =>
			typeof document !== "undefined" && document.visibilityState === "visible",
	);
	useEffect(() => {
		const update = () => setVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	const eligible =
		!timeWindow &&
		open &&
		visible &&
		!cursor &&
		currentRunActive &&
		!currentRunEnded &&
		runId === currentRunId;
	const log = useQuery({
		queryKey: [
			"live-run-heartbeat-receipts",
			channelId,
			runId,
			cursor,
			// One snapshot per current-run state change, even after fast polling stops.
			// Historical selections/pages stay fixed; inspected rows remain frozen below.
			runId === currentRunId && !cursor ? currentRunStatus : null,
		],
		enabled: open,
		...(eligible && !inspection
			? activityQuery("live", {
					channelId,
					runId,
					kinds: ["heartbeat"],
					watch: (data) =>
						!ended((data as HeartbeatReceiptPage | undefined)?.run.status),
				})
			: {}),
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: async () => {
			const path = RECEIPTS_API.replace("[id]", channelId).replace(
				"[runId]",
				runId,
			);
			const query = new URLSearchParams({ limit: "100" });
			if (cursor) query.set("cursor", cursor);
			const value = await apiFetch<HeartbeatReceiptPage>(`${path}?${query}`);
			if (timeWindow && value.run?.id !== runId)
				throw new Error("Heartbeat correlation unavailable");
			return value;
		},
	});
	// Receipt order, not provider sample order; never force the reader's scroll.
	// Freeze inspection even if a read already in flight completes after opening.
	const page = inspection?.page ?? log.data;
	function inspect(drawer: string, expanded: boolean) {
		if (!page) return;
		setInspection((current) => {
			const drawers = new Set(current?.drawers);
			if (expanded) drawers.add(drawer);
			else drawers.delete(drawer);
			return drawers.size ? { page: current?.page ?? page, drawers } : null;
		});
	}
	const loadedRows = page?.rows ?? [];
	const rows = timeWindow
		? loadedRows.filter((row) =>
				heartbeatWindowContains(timeWindow, row.receivedAt),
			)
		: loadedRows;
	const canResume = eligible && !ended(log.data?.run.status);
	const history =
		runId !== currentRunId || currentRunEnded || ended(log.data?.run.status);
	const title = t("pushLog.title");
	return (
		<section className="space-y-2">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<DetailTitle>{title}</DetailTitle>
				<SectionHelp title={title} help={t("pushLog.hint")} />
				<span className="ml-auto text-xs text-zinc-400">
					{t(
						history
							? "pushLog.history"
							: !canResume
								? "pushLog.paused"
								: inspection
									? "pushLog.inspecting"
									: "pushLog.auto",
					)}
				</span>
			</div>
			{log.isError ? (
				<div role="status" className="text-amber-300 text-xs">
					{t("status.readUnavailable")}{" "}
					<Button variant="secondary" size="sm" onClick={() => log.refetch()}>
						{t("pushLog.retry")}
					</Button>
				</div>
			) : null}
			{rows.length === 0 ? (
				<p className="text-sm text-zinc-500">
					{log.isError
						? null
						: log.isPending
							? t("heartbeatLog.loading")
							: t(
									timeWindow ? "moqPlayback.correlationEmpty" : "pushLog.empty",
								)}
				</p>
			) : (
				<section
					aria-label={title}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll to columns before the first disclosure.
					tabIndex={0}
					className="@container max-h-96 overflow-auto rounded-md border border-zinc-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
				>
					<table className="w-full whitespace-nowrap text-xs">
						<thead>
							<tr className="text-left text-zinc-500">
								{(
									[
										"pushLog.sampledAt",
										"pushLog.receivedAt",
										"heartbeatLog.ingest",
										"heartbeatLog.incomingMbps",
										"heartbeatLog.fps",
										"heartbeatLog.segmentMean",
										"pushLog.details",
									] as const
								).map((key) => (
									<th key={key} className="px-2 py-1.5 font-medium">
										{t(key)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => {
								const ingest = row.value.ingest;
								const video = ingest?.streams?.find(
									(stream) => stream.mediaType?.toUpperCase() === "VIDEO",
								);
								return (
									<tr
										key={row.id}
										data-receipt-id={row.id}
										className="border-zinc-800 border-t text-zinc-300"
									>
										<td className="whitespace-nowrap px-2 py-1.5 font-mono">
											{broadcastTime(row.sampledAt ?? undefined, utc)}
										</td>
										<td className="whitespace-nowrap px-2 py-1.5 font-mono">
											{broadcastTime(row.receivedAt, utc)}
										</td>
										<td className="px-2 py-1.5">
											{ingest?.status && ingest.status !== "UNKNOWN"
												? ingest.status
												: "—"}
										</td>
										<td className="px-2 py-1.5">
											{incomingMbps(video?.incomingBitrate)}
										</td>
										<td className="px-2 py-1.5">{video?.rate ?? "—"}</td>
										<td className="px-2 py-1.5">
											{row.value.output?.segments?.totalProcessingStatsMs
												?.mean ?? "—"}
											<UploadOutliers
												uploads={row.uploadOutliers}
												utc={utc}
												onOpenChange={(open) =>
													inspect(`uploads:${row.id}`, open)
												}
											/>
										</td>
										<td className="px-2 py-1.5">
											<details
												onToggle={(event) =>
													inspect(`raw:${row.id}`, event.currentTarget.open)
												}
											>
												<DetailSummary>{t("pushLog.details")}</DetailSummary>
												{inspection?.drawers.has(`raw:${row.id}`) ? (
													<pre className="mt-1 max-h-80 max-w-xl overflow-auto rounded bg-zinc-950 p-2">
														{JSON.stringify(row, null, 2)}
													</pre>
												) : null}
											</details>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</section>
			)}
			<div className="flex flex-wrap items-center gap-3">
				{rows.length > 0 ? (
					<span className="text-xs text-zinc-500">
						{t("heartbeatLog.rowsLoaded", { count: rows.length })}
					</span>
				) : null}
				{page?.nextCursor ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={log.isFetching}
						onClick={() => {
							setInspection(null);
							setCursor(page?.nextCursor);
						}}
					>
						{t("pushLog.older")}
					</Button>
				) : null}
				{cursor ? (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => {
							setInspection(null);
							setCursor(undefined);
						}}
					>
						{t("pushLog.latest")}
					</Button>
				) : null}
			</div>
		</section>
	);
}
