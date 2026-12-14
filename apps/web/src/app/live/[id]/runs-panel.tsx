"use client";

import type { LiveChannelStatus } from "@bitovp/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LIVE_STATUS_TONE } from "@/app/live/live-shared";
import { CopyableId } from "@/components/copyable-id";
import { ProviderResources } from "@/components/provider-resources";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import {
	BroadcastClock,
	BroadcastLink,
	broadcastTime,
} from "./broadcast-clock";
import { DetailSummary } from "./detail-typography";

type RunRow = {
	id: string;
	seq: number;
	status: LiveChannelStatus;
	bitmovinEncodingId: string | null;
	aisaAnalysisId?: string | null;
	aisaStatus?: string | null;
	aisaObservedAt?: string | null;
	outputPrefix: string;
	runningSince: string | null;
	endedAt: string | null;
	/**  PR1 — Bitmovin queue time for THIS run's provision. */
	queueSeconds: number | null;
	programStartAt: string | null;
	programEndAt: string | null;
	error: string | null;
	createdAt: string;
	lastHeartbeatAt?: string | null;
};

export type AisaRunSelection = RunRow & {
	bitmovinEncodingId: string;
	aisaAnalysisId: string;
};

/**
 * The channel's run history : the visibility a
 * 1:1 model never had — today's step log used to be OVERWRITTEN by the next
 * airing. Newest first; each row is one Bitmovin encoding's lifetime.
 */
export function RunsPanel({
	channelId,
	grafanaDashboard,
	currentRunId,
	currentRunStatus,
	selectedAisaRunId,
	onSelectAisaRun,
}: {
	channelId: string;
	grafanaDashboard?: string;
	currentRunId?: string | null;
	currentRunStatus?: LiveChannelStatus;
	selectedAisaRunId?: string;
	onSelectAisaRun?: (run: AisaRunSelection) => void;
}) {
	const { t } = useT();
	const [utc, setUtc] = useState(false);
	const formatDateTime = (iso: string) => broadcastTime(iso, utc);
	const runs = useQuery({
		queryKey: ["live-channel-runs", channelId, currentRunId, currentRunStatus],
		queryFn: () =>
			apiFetch<{ runs: RunRow[] }>(`/api/live-channels/${channelId}/runs`),
	});

	const items = runs.data?.runs ?? [];
	if (runs.isPending) {
		return <p className="text-xs text-zinc-500">{t("runs.loading")}</p>;
	}
	if (runs.isError) {
		return (
			<div className="space-y-2">
				<p role="alert" className="text-red-400 text-sm">
					{t("runs.loadFailed")}
				</p>
				<Button
					variant="secondary"
					size="sm"
					disabled={runs.isFetching}
					onClick={() => runs.refetch()}
				>
					{t("common.retry")}
				</Button>
			</div>
		);
	}
	if (items.length === 0) {
		return <p className="text-sm text-zinc-500">{t("runs.empty")}</p>;
	}
	return (
		<div className="space-y-2">
			<BroadcastClock utc={utc} onChange={setUtc} />
			<ul className="space-y-2">
				{items.map((run) => (
					<li
						key={run.id}
						className="flex flex-col gap-1 rounded-md border border-zinc-800 bg-zinc-950 p-3"
					>
						<div className="flex flex-wrap items-center gap-2">
							<span className="font-medium text-sm text-zinc-100">
								{t("runs.seq", { n: run.seq })}
							</span>
							<Badge tone={LIVE_STATUS_TONE[run.status]}>{run.status}</Badge>
							{run.error && run.status !== "ERROR" ? (
								<Badge tone="error">{t("live.runErrorRecorded")}</Badge>
							) : null}
							<span className="ml-auto text-xs text-zinc-500">
								{formatDateTime(run.createdAt)}
							</span>
						</div>
						<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
							<span>
								{t("runs.window", {
									from: formatDateTime(run.runningSince ?? run.createdAt),
									to:
										run.endedAt &&
										(run.status === "STOPPED" || run.status === "ERROR")
											? formatDateTime(run.endedAt)
											: "—",
								})}
							</span>
							<BroadcastLink
								base={grafanaDashboard}
								channelId={channelId}
								run={run}
							/>
							{run.bitmovinEncodingId ? (
								<CopyableId
									value={run.bitmovinEncodingId}
									label={t("live.encodingId")}
								/>
							) : null}
							{typeof run.queueSeconds === "number" ? (
								<span>{t("runs.queueSeconds", { s: run.queueSeconds })}</span>
							) : null}
						</div>
						<ProviderResources
							endpoint={`/api/live-channels/${channelId}/runs/${run.id}/resources`}
							detailSummary={DetailSummary}
						/>
						{run.outputPrefix ? (
							// #155: where THIS run's segments/manifests live — the
							// per-run subtree a re-air writes under. Empty means the
							// plan's own paths (seq 1, or a pre-#155 run) and stays
							// silent: no location claim beats a wrong one.
							<p className="break-all font-mono text-xs text-zinc-500">
								{run.outputPrefix}
							</p>
						) : null}
						{onSelectAisaRun && run.aisaAnalysisId && run.bitmovinEncodingId ? (
							<div>
								<Button
									variant="secondary"
									size="sm"
									aria-pressed={selectedAisaRunId === run.id}
									onClick={() =>
										onSelectAisaRun({
											...run,
											aisaAnalysisId: run.aisaAnalysisId as string,
											bitmovinEncodingId: run.bitmovinEncodingId as string,
										})
									}
								>
									{t("aisaLive.viewRunResults", { n: run.seq })}
								</Button>
							</div>
						) : null}
					</li>
				))}
			</ul>
		</div>
	);
}
