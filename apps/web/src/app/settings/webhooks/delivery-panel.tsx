"use client";

import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { activityQuery } from "@/lib/activity-query";
import { apiFetch } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import {
	type DeliveryOverview,
	type LatencySummary,
	latencySummary,
} from "@/lib/webhook-delivery";
import { DeliveryComparison } from "./delivery-comparison";

export function useDeliveryOverview() {
	return useQuery({
		queryKey: ["webhook-delivery"],
		queryFn: async () => {
			const report = await apiFetch<DeliveryOverview>(
				"/api/webhook-events?view=delivery",
			);
			// During a rolling deployment an older API can return the paged list.
			if (
				!report?.asOf ||
				!Array.isArray(report.recent) ||
				!Array.isArray(report.registrations)
			)
				throw new Error("Delivery data unavailable");
			return report;
		},
		refetchInterval: 15_000,
		...activityQuery("webhooks"),
	});
}

function Latencies({
	report,
	display,
}: {
	report: DeliveryOverview;
	display: LatencySummary | null;
}) {
	const { t } = useT();
	const rows = [
		[t("webhookReg.delivery.toReceiver"), report.delivery],
		[t("webhookReg.delivery.toProcessor"), report.processing],
		[t("webhookReg.delivery.toDisplay"), display],
	] as const;
	const title = t("webhookReg.delivery.latency");
	return (
		<div className="min-w-0">
			<div className="flex items-center gap-2">
				<h3 className="font-medium text-xs text-zinc-200">{title}</h3>
				<HelpOverlay labelFor={title}>
					{t("webhookReg.delivery.latencyHint")}
				</HelpOverlay>
			</div>
			<div className="mt-2 overflow-x-auto">
				<table
					aria-label={title}
					className="w-full text-right text-xs text-zinc-300 tabular-nums"
				>
					<thead>
						<tr className="text-zinc-400">
							<th scope="col" className="text-left font-normal">
								<span className="sr-only">{t("webhookReg.colKind")}</span>
							</th>
							<th scope="col" className="px-1 py-1.5 font-normal sm:px-2">
								{t("webhookReg.delivery.samples")}
							</th>
							{["P50", "P95", "P99"].map((p) => (
								<th
									scope="col"
									key={p}
									className="px-1 py-1.5 font-normal sm:px-2"
								>
									{p}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map(([label, summary]) => (
							<tr key={label} className="border-zinc-800 border-t">
								<th scope="row" className="py-2 text-left font-normal">
									{label}
								</th>
								<td className="px-1 text-zinc-400 sm:px-2">
									{summary?.n ?? 0}
								</td>
								<td className="px-1 sm:px-2">{summary?.p50 ?? "—"}</td>
								<td className="px-1 sm:px-2">{summary?.p95 ?? "—"}</td>
								<td className="px-1 sm:px-2">{summary?.p99 ?? "—"}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</div>
	);
}

const counterKeys = [
	"accepted",
	"duplicates",
	"signatureRejected",
	"limited",
	"invalid",
	"failed",
	"processingFailures",
] as const;

function ReceiverCounts({
	counters,
}: {
	counters: DeliveryOverview["counters"];
}) {
	const { t } = useT();
	const title = t("webhookReg.delivery.receiver");
	return (
		<div>
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="font-medium text-xs text-zinc-200">{title}</h3>
				<HelpOverlay labelFor={title}>
					{t("webhookReg.delivery.counterHint")}
				</HelpOverlay>
				{counters ? (
					<time className="text-xs text-zinc-400" dateTime={counters.since}>
						{t("webhookReg.delivery.since", {
							when: formatDateTime(counters.since),
						})}
					</time>
				) : null}
			</div>
			{counters ? (
				<dl className="mt-2 grid gap-x-5 text-xs @sm:grid-cols-2">
					{counterKeys.map((key) => {
						const warn =
							counters[key] > 0 && key !== "accepted" && key !== "duplicates";
						return (
							<div
								key={key}
								className="flex items-center justify-between gap-2 border-zinc-800 border-b py-2"
							>
								<dt className="text-zinc-400">
									{t(`webhookReg.delivery.${key}`)}
								</dt>
								<dd
									className={
										warn
											? "text-amber-300 tabular-nums"
											: "text-zinc-200 tabular-nums"
									}
								>
									{counters[key]}
								</dd>
							</div>
						);
					})}
				</dl>
			) : (
				<p className="mt-2 text-xs text-zinc-400">
					{t("webhookReg.delivery.counterMissing")}
				</p>
			)}
		</div>
	);
}

export function DeliveryPanel({
	overview,
	delays,
	refreshHistory,
}: {
	overview: ReturnType<typeof useDeliveryOverview>;
	delays: ReadonlyMap<string, number>;
	refreshHistory: () => void;
}) {
	const { t } = useT();
	const id = useId();
	const title = t("webhookReg.delivery.title");
	const data =
		overview.isError || overview.isPaused ? undefined : overview.data;
	return (
		<section
			aria-labelledby={id}
			className="@container mt-6 space-y-4 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 sm:p-5"
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<h2 id={id} className="font-medium text-sm text-zinc-200">
					{title}
				</h2>
				<HelpOverlay labelFor={title}>
					{t("webhookReg.delivery.scope")}
				</HelpOverlay>
				{data?.truncated ? (
					<Badge>{t("webhookReg.delivery.sample")}</Badge>
				) : null}
				{data ? (
					<time
						dateTime={data.asOf}
						className="order-last w-full text-xs text-zinc-400 @xl:order-none @xl:ml-auto @xl:w-auto"
					>
						{t("webhookReg.delivery.updated", {
							when: formatDateTime(data.asOf),
						})}
					</time>
				) : null}
				{!overview.isLoading ? (
					<Button
						size="sm"
						className="ml-auto @xl:ml-0"
						variant="secondary"
						disabled={overview.isFetching}
						onClick={() => {
							void overview.refetch();
							refreshHistory();
						}}
					>
						{data ? (
							<>
								<RefreshCw aria-hidden="true" className="size-3.5 @xl:hidden" />
								<span className="sr-only @xl:not-sr-only">
									{t("webhookReg.delivery.refresh")}
								</span>
							</>
						) : (
							t("settingsForms.retry")
						)}
					</Button>
				) : null}
			</div>
			{overview.isLoading ? (
				<p role="status" className="text-xs text-zinc-400">
					{t("settings.loading")}
				</p>
			) : !data ? (
				<p role="alert" className="text-red-400 text-sm">
					{t("webhookReg.delivery.unavailable")}
				</p>
			) : (
				<>
					<dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
						<div className="flex items-baseline gap-2">
							<dt className="text-xs text-zinc-400">
								{t("webhookReg.delivery.verified")}
							</dt>
							<dd className="font-medium tabular-nums">{data.verified}</dd>
						</div>
						<div className="flex items-baseline gap-2">
							<dt className="text-xs text-zinc-400">
								{t("webhookReg.delivery.processed")}
							</dt>
							<dd className="font-medium tabular-nums">
								{data.processed}
								{data.verified ? (
									<span className="ml-2 text-xs text-zinc-400">
										{((100 * data.processed) / data.verified).toFixed(1)}%
									</span>
								) : null}
							</dd>
						</div>
						<div className="flex items-baseline gap-2">
							<dt className="text-xs text-zinc-400">
								{t("webhookReg.delivery.pending")}
							</dt>
							<dd className="font-medium tabular-nums">
								{data.verified - data.processed}
							</dd>
						</div>
					</dl>
					<div className="grid gap-5 @4xl:grid-cols-2">
						<Latencies
							report={data}
							display={latencySummary([...delays.values()])}
						/>
						<ReceiverCounts counters={data.counters} />
					</div>
					<DeliveryComparison rows={data.registrations} />
				</>
			)}
		</section>
	);
}
