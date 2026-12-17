import { notFound } from "next/navigation";
import { z } from "zod";
import { localizedTitle } from "@/lib/i18n/metadata";
import { getServerContext } from "@/lib/server/context";
import {
	canReadRunMetrics,
	findMetricRun,
	hasHls,
	metricWindowEnd,
} from "@/lib/server/run-metrics-access";
import { metricPageAccess } from "../../../metric-page-access";
import { MetricWindow } from "../../../metric-standalone";
import { parseMetricView } from "../../../metric-window";

export const generateMetadata = localizedTitle("live.metrics.monitor");

export default async function RunMetricsPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string; runId: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { id, runId } = await params;
	const view = parseMetricView(await searchParams);
	if (
		!z.uuid().safeParse(id).success ||
		!z.uuid().safeParse(runId).success ||
		!view
	)
		notFound();
	const ctx = await getServerContext();
	const access = metricPageAccess(ctx.tenant);
	if (!access) notFound();
	const run = await findMetricRun(ctx, id, runId);
	if (
		!run ||
		run.id !== runId ||
		run.liveChannelId !== id ||
		!canReadRunMetrics(ctx.tenant, run.liveChannel.plan, run.liveChannel, run)
	)
		notFound();
	const now = Date.now();
	const start = (run.runningSince ?? run.createdAt).getTime();
	const end = (await metricWindowEnd(ctx, run, now))?.getTime();
	if (
		view.pin &&
		(view.pin.at < start ||
			view.pin.at > (end ?? now + 1000) ||
			view.pin.end > now + 1000)
	)
		notFound();
	return (
		<MetricWindow
			key={JSON.stringify([id, runId, access.scope, view])}
			channelId={id}
			runId={runId}
			name={run.liveChannel.name}
			seq={run.seq}
			status={run.status}
			start={start}
			end={end}
			now={now}
			hls={hasHls(run.liveChannel.plan)}
			initial={view}
			access={{
				...access,
				available: access.available && !!run.bitmovinEncodingId,
			}}
		/>
	);
}
