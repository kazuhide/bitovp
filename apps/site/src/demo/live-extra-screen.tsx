import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { z } from "zod";
import { MetricWindow } from "@/app/live/[id]/metric-standalone";
import { parseMetricView } from "@/app/live/[id]/metric-window";
import { MoqStandalone } from "@/app/live/[id]/moq-standalone";
import { apiFetch } from "@/lib/api";
import { useSession } from "@/lib/auth/use-session";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import { useRouter } from "../shims/navigation";
import {
	DEMO_ACCOUNT_ID,
	DEMO_LIVE_CHANNEL_ID,
	DEMO_ORGANIZATION_ID,
	initialDemoRunId,
} from "./fixtures";
import { metricScope } from "./live-metrics";

type Broadcast = {
	id: string;
	seq: number;
	status: string;
	createdAt: string;
	runningSince?: string | null;
	endedAt?: string | null;
	stepLog?: { kind: string }[];
};
type Channel = {
	name: string;
	serverNow: string;
	plan: { outputs: { kind: string }[] };
};
function Missing() {
	const { locale } = useT();
	return (
		<section className="space-y-2 text-zinc-200">
			<h1 className="font-semibold text-xl">
				{locale === "ja"
					? "デモの配信記録が見つかりません"
					: "Demo broadcast not found"}
			</h1>
			<Link className="text-emerald-400 underline" href="/live">
				{locale === "ja" ? "チャンネル一覧へ" : "Back to channels"}
			</Link>
		</section>
	);
}
function RunScreen({
	id,
	runId,
	url,
	moq,
}: {
	id: string;
	runId: string;
	url: URL;
	moq: boolean;
}) {
	const { locale } = useT();
	const session = useSession();
	const result = useQuery({
		queryKey: ["demo-broadcast", id, runId],
		retry: false,
		queryFn: async () => {
			const path = `/api/live-channels/${id}`;
			const [channel, history] = await Promise.all([
				apiFetch<Channel>(path),
				apiFetch<{ runs: Broadcast[] }>(`${path}/runs`),
			]);
			const run = history.runs.find((r) => r.id === runId);
			return { channel, run };
		},
	});
	if (result.isPending || session.isPending)
		return <p role="status">{locale === "ja" ? "読み込み中…" : "Loading…"}</p>;
	const user = session.data;
	if (!result.data?.run || !user?.authenticated || !user.configured)
		return <Missing />;
	const { channel, run } = result.data;
	if (moq)
		return channel.plan.outputs.some((output) => output.kind === "MOQ") ? (
			<MoqStandalone channelId={id} runId={runId} />
		) : (
			<Missing />
		);
	const view = parseMetricView(Object.fromEntries(url.searchParams));
	const start = Date.parse(run.runningSince ?? run.createdAt);
	const now = Date.parse(channel.serverNow);
	const end = run.endedAt ? Date.parse(run.endedAt) : undefined;
	if (
		!view ||
		url.searchParams.size !== new Set(url.searchParams.keys()).size ||
		(view.pin &&
			(view.pin.at < start ||
				view.pin.at > (end ?? now + 1000) ||
				view.pin.end > now + 1000))
	)
		return <Missing />;
	return (
		<div className="space-y-4">
			<nav className="flex flex-wrap gap-4 text-sm text-zinc-300">
				<Link href={`/live/${id}`} className="text-emerald-400 underline">
					{locale === "ja" ? "チャンネルに戻る" : "Back to channel"}
				</Link>
				<span>
					{locale === "ja"
						? "配信と視聴の指標はデモ用のサンプル値です。"
						: "Broadcast and playback metrics show sample values."}
				</span>
			</nav>
			<MetricWindow
				key={url.href}
				channelId={id}
				runId={runId}
				name={channel.name}
				seq={run.seq}
				status={run.status}
				start={start}
				end={end}
				now={now}
				hls={!!run.stepLog?.some((s) => s.kind === "CREATE_MANIFEST_HLS")}
				initial={view}
				access={{
					scope: metricScope,
					actor: user.actorUserId ?? null,
					user: user.effectiveUserId ?? null,
					role: user.role ?? "VIEWER",
					organizationId: user.organizationId ?? DEMO_ORGANIZATION_ID,
					available: true,
					intervalSeconds: 60,
				}}
			/>
		</div>
	);
}

function AnalysisShortcut({ url }: { url: URL }) {
	// The application keeps these legacy URLs as redirects. The public demo
	// has no live analysis service, so only its own sample can resolve.
	const router = useRouter();
	const runId = initialDemoRunId(DEMO_LIVE_CHANNEL_ID);
	const destination =
		url.pathname === "/live/analyses"
			? "/live"
			: url.pathname === `/live/analyses/${runId}` &&
					url.searchParams.get("bitmovinAccountId") === DEMO_ACCOUNT_ID
				? `/live/${DEMO_LIVE_CHANNEL_ID}?runId=${runId}`
				: undefined;
	useEffect(() => {
		if (destination) router.replace(destination);
	}, [destination, router]);
	return destination ? null : <Missing />;
}

export default function LiveExtraScreen({ url }: { url: URL }) {
	if (url.pathname.startsWith("/live/analyses"))
		return <AnalysisShortcut url={url} />;
	const [, id, runId, view] =
		/^\/live\/([^/]+)\/runs\/([^/]+)\/(metrics|moq)$/.exec(url.pathname) ?? [];
	if (
		!id ||
		!runId ||
		!z.uuid().safeParse(id).success ||
		!z.uuid().safeParse(runId).success
	)
		return <Missing />;
	return <RunScreen id={id} runId={runId} url={url} moq={view === "moq"} />;
}
