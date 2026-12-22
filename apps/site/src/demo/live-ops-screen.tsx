import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ChannelDetail } from "@/app/live/[id]/channel-detail";
import { parseHeartbeatCorrelation } from "@/app/live/[id]/heartbeat-correlation";
import { activityQuery } from "@/lib/activity-query";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import type { DemoLiveChanges } from "./live-ops-routes";

// Observe the same query as the production console. Its data is kept intact
// because the input-copy guard compares the current response by identity.
export default function LiveOpsScreen({
	id,
	search,
}: {
	id: string;
	search: URLSearchParams;
}) {
	const { locale } = useT();
	const ja = locale === "ja";
	const client = useQueryClient();
	const { data } = useQuery({
		queryKey: ["live-channel", id],
		queryFn: () =>
			apiFetch<{
				demoOperations?: DemoLiveChanges;
				currentRun?: { id: string };
				health?: { activeFeeders: number };
				nextSchedule?: { id: string } | null;
			}>(`/api/live-channels/${id}`),
		// Both observers share query metadata, including on a hardware switch.
		...activityQuery("live", {
			channelId: id,
			kinds: ["channel", "heartbeat"],
		}),
		enabled: false,
	});
	const changes = data?.demoOperations;
	// An empty feeder list does not poll. Refresh it on the first scheduled
	// start, a switch (same active count), and when a stop closes the input.
	useEffect(() => {
		if (data?.health?.activeFeeders === undefined) return;
		for (const key of ["feeder-sessions", "live-scheduled-content"])
			void client.invalidateQueries({ queryKey: [key, id] });
	}, [client, id, data?.health?.activeFeeders, data?.nextSchedule?.id]);
	// The console polls conversions every ten seconds in production. Refresh the
	// same queries at the end of the much shorter, simulated conversion.
	useEffect(() => {
		if (!changes) return;
		for (const key of ["live-insertable-content", "live-slate-normalizations"])
			void client.invalidateQueries({ queryKey: [key, id] });
	}, [client, id, changes?.normalizing]);
	return (
		<>
			{changes ? (
				<aside
					id="demo-live-changes"
					aria-live="polite"
					aria-label={ja ? "デモの配信結果" : "Demo broadcast results"}
					className="mb-4 min-w-0 space-y-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-sm text-zinc-300"
				>
					<div className="flex flex-wrap items-center gap-x-5 gap-y-1">
						<span className="font-medium text-zinc-100">
							{ja ? "配信シミュレーション" : "Broadcast simulation"}
						</span>
						<span className="text-xs text-zinc-400">
							{ja
								? "送出先は架空です。コマンドは表示例です。"
								: "Ingest addresses and commands are examples only."}
						</span>
						{data?.currentRun?.id ? (
							<Link
								className="text-emerald-400 underline"
								href={`/live/${id}/runs/${data.currentRun.id}/metrics`}
							>
								{ja ? "配信指標を見る" : "View run metrics"}
							</Link>
						) : null}
						{changes.streamUpAt ? (
							<span>
								{ja ? "配信準備" : "Stream up"}{" "}
								<time dateTime={changes.streamUpAt}>
									{new Date(changes.streamUpAt).toLocaleString(
										ja ? "ja-JP" : "en-US",
									)}
								</time>
							</span>
						) : null}
						{changes.pointIndexes ? (
							<span>
								RTMP · {ja ? "選択した入力" : "Selected inputs"}{" "}
								{changes.pointIndexes.map((index) => index + 1).join(", ")}
							</span>
						) : null}
						{changes.resets ? (
							<span>
								DVR · {ja ? "リセット" : "Resets"} {changes.resets.count}{" "}
								{changes.resets.archive
									? ja
										? "（MP4 の開始位置も移動）"
										: "(MP4 start shifted)"
									: ""}
							</span>
						) : null}
						{changes.esamSignals ? (
							<span>
								ESAM · {ja ? "直近の信号数" : "Signals in last point"}{" "}
								{changes.esamSignals}
							</span>
						) : null}
						{changes.vodId ? (
							<Link
								className="text-emerald-400 underline"
								href={`/vod/jobs/${changes.vodId}`}
							>
								{ja ? "作成した VOD ジョブを見る" : "View created VOD job"}
							</Link>
						) : null}
					</div>
					{changes.cue ? (
						<div className="grid min-w-0 gap-3 border-t border-zinc-800 pt-2 sm:grid-cols-2">
							<div>
								<p className="text-xs text-zinc-400">
									{ja ? "手動キュー" : "Manual cue"} · {changes.cue.cueDuration}{" "}
									s ·{" "}
									{changes.cue.manifestIds?.join(", ") ??
										(ja ? "全マニフェスト" : "All manifests")}
								</p>
								{changes.hlsSelected ? (
									<pre className="mt-1 whitespace-pre-wrap text-xs text-emerald-300">{`#EXT-X-CUE-OUT:${changes.cue.cueDuration}\n#EXT-X-CUE-IN`}</pre>
								) : (
									<p>{ja ? "HLS は対象外です。" : "HLS was not targeted."}</p>
								)}
							</div>
							{changes.hasHls ? (
								<div>
									<p className="text-xs text-zinc-400">
										{ja
											? "入力に埋め込んだ信号の例（手動キューとは別）"
											: "Separate example with a signal embedded in the input"}
									</p>
									<code className="mt-1 block wrap-anywhere text-xs text-sky-300">
										{
											'#EXT-X-DATERANGE:ID="sample",START-DATE="2026-01-01T00:00:00Z",SCTE35-OUT=0x…'
										}
									</code>
								</div>
							) : null}
						</div>
					) : null}
				</aside>
			) : null}
			<ChannelDetail
				id={id}
				initialHeartbeatCorrelation={parseHeartbeatCorrelation(search)}
			/>
		</>
	);
}
