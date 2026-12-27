"use client";

import { VMAF_SCORING_VERSION } from "@bitovp/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { DeleteResourceButton } from "@/components/delete-resource-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InfoHint } from "@/components/ui/info-hint";
import { activityQuery } from "@/lib/activity-query";
import { ApiError, apiFetch } from "@/lib/api";
import { RoleAccess } from "@/lib/auth/use-role-access";
import { useT } from "@/lib/i18n/context";
import { AnalysisChartLayout } from "../analysis-chart-layout";
import { CloudProgress } from "../cloud-progress";
import { QualityMetricTabs } from "../quality-metric-tabs";
import {
	comparableRows,
	isActiveVmafStatus,
	type QcJobDetail,
	renditionColor,
	renditionLabel,
	reportRows,
	shortJobId,
	sortedRenditions,
	type VmafJobDetail,
	type VmafResultDetail,
} from "../vmaf-shared";
import { VmafViolinChart } from "../vmaf-violin";
import { BandingPanels, BandingReport } from "./banding-panel";
import { FrameChart } from "./frame-chart";
import { FrameComparison } from "./frame-comparison";
import { HdrMeasurementSummary } from "./hdr-measurement-summary";
import { LadderScatter } from "./ladder-scatter";
import { LivePanels, LiveQualityWarnings } from "./live-panels";
import { MetricEvidence, vmafSample } from "./metric-evidence";
import { PooledTable } from "./pooled-table";
import { ReferencePreparationSummary } from "./reference-preparation-summary";
import {
	BackToVmafLab,
	QcReportHeader,
	QcReportRunDetails,
} from "./report-header";
import { VmafContextBanner } from "./vmaf-context-banner";

/**
 * VMAF report detail (/qc/[id]). Composes the pooled summary table, the
 * overlaid per-frame time series and the quality-vs-bitrate ladder scatter,
 * plus full-data export. Polls while PENDING/RUNNING (the worker fills
 * results), surfaces job.error on ERROR. The downsampled per-frame series
 * comes straight from the detail route — no client-side decoding.
 */
export function VmafReport({ id }: { id: string }) {
	const { t } = useT();
	const queryClient = useQueryClient();
	const router = useRouter();
	const report = useQuery({
		queryKey: ["vmaf-job", id],
		queryFn: () =>
			apiFetch<QcJobDetail>(`/api/vmaf-jobs/${id}`, {
				headers: { "x-bitovp-vmaf": "2" },
			}),
		...activityQuery("qc"),
	});

	// Delete (terminal-only): removes the report + its frame results (LOCAL
	// only). On success, leave for the lab index. Disabled while PENDING/RUNNING.
	const remove = useMutation({
		mutationFn: () => apiFetch(`/api/vmaf-jobs/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["vmaf-jobs"] });
			router.push("/qc");
		},
	});

	const [cancelOpen, setCancelOpen] = useState(false);
	const [expandedSummaryId, setExpandedSummaryId] = useState<string>();
	const cancel = useMutation({
		mutationFn: () =>
			apiFetch<{ id: string; cancelRequested: boolean; stopped: false }>(
				`/api/vmaf-jobs/${id}/cancel`,
				{ method: "POST" },
			),
		onSuccess: () => {
			setCancelOpen(false);
			queryClient.invalidateQueries({ queryKey: ["vmaf-job", id] });
			queryClient.invalidateQueries({ queryKey: ["vmaf-jobs"] });
		},
	});

	if (report.isLoading) {
		return (
			<div
				role="status"
				aria-label={t("qc.loadingReport")}
				className="space-y-2"
			>
				{[0, 1, 2].map((i) => (
					<div key={i} className="h-16 animate-pulse rounded-md bg-zinc-900" />
				))}
			</div>
		);
	}
	const loadError = report.isError ? (
		<p role="alert" className="text-red-400 text-sm">
			{t("qc.reportLoadFailed")}{" "}
			<Button
				size="sm"
				variant="secondary"
				disabled={report.isFetching}
				onClick={() => report.refetch()}
			>
				{t("common.retry")}
			</Button>
		</p>
	) : null;
	if (!report.data) {
		return (
			<section className="space-y-3">
				<BackToVmafLab />
				<h1 className="font-semibold text-xl text-zinc-50">
					{t("qc.reportTitle")}
				</h1>
				{loadError}
			</section>
		);
	}

	const job = report.data;
	const running = isActiveVmafStatus(job.status);
	const deleteAction = (
		<RoleAccess control="qc.report.delete">
			<DeleteResourceButton
				resourceLabel={t(
					job.kind === "BANDING" ? "banding.report" : "qc.reportTitle",
				)}
				disabled={running || job.requiredForQc}
				disabledReason={t(
					job.requiredForQc
						? "qc.requiredForDelivery"
						: "ui.waitForTheReportToFinishBefore",
				)}
				confirmTitle={t("qc.deleteTitle")}
				confirmDescription={t("qc.deleteConfirmOne")}
				pending={remove.isPending}
				error={
					remove.isError
						? remove.error instanceof ApiError
							? remove.error.message
							: t("qc.deleteFailed")
						: null
				}
				onConfirm={() => remove.mutate()}
			/>
		</RoleAccess>
	);
	if (job.kind === "BANDING")
		return (
			<BandingReport job={job} loadError={loadError} actions={deleteAction} />
		);
	const hasResults =
		(job.mode === "LIVE" ? (job.liveResults ?? job.results) : job.results)
			.length > 0;
	const title = job.encodingName ?? shortJobId(job.id);
	const cancelAction =
		job.mode === "VOD" && running ? (
			<RoleAccess control="qc.jobs">
				<Button
					size="sm"
					variant="destructive"
					disabled={cancel.isPending}
					onClick={() => setCancelOpen(true)}
				>
					{t("qc.cancelMeasurement")}
				</Button>
				<Dialog
					open={cancelOpen}
					onOpenChange={setCancelOpen}
					title={t("qc.cancelMeasurementTitle")}
					description={t(
						job.execution?.backend === "CLOUD"
							? "qc.cancelCloudConfirm"
							: "qc.cancelLocalConfirm",
						{ name: title },
					)}
				>
					<div className="flex justify-end gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={cancel.isPending}
							onClick={() => setCancelOpen(false)}
						>
							{t("common.cancel")}
						</Button>
						<Button
							size="sm"
							variant="destructive"
							disabled={cancel.isPending}
							onClick={() => cancel.mutate()}
						>
							{t("qc.cancelMeasurement")}
						</Button>
					</div>
					{cancel.isError ? (
						<p role="alert" className="mt-2 text-xs text-red-400">
							{cancel.error instanceof ApiError
								? cancel.error.message
								: t("qc.cancelFailed")}
						</p>
					) : null}
				</Dialog>
			</RoleAccess>
		) : null;
	return (
		<section className="min-w-0">
			{loadError}
			<QcReportHeader
				job={job}
				actions={
					<>
						{cancelAction}
						{deleteAction}
					</>
				}
			/>
			{cancel.data?.id === id && cancel.data.cancelRequested ? (
				<p role="status" className="mt-2 text-xs text-zinc-400">
					{t("qc.cancelRequested")}
				</p>
			) : null}
			{job.error ? (
				<p role="alert" className="mt-3 break-words text-red-400 text-sm">
					{job.error}
				</p>
			) : null}

			{!running && job.computeTasks?.some((task) => !task.cleanedAt) ? (
				<p className="mt-3 text-sm text-amber-600 dark:text-amber-400">
					{t("qc.computeCleanupPending")}
				</p>
			) : null}

			{running ? (
				<div className="mt-6 space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-5 text-sm text-zinc-400">
					<div className="flex items-center gap-3">
						<span
							aria-hidden="true"
							className="h-3 w-3 animate-pulse rounded-full bg-emerald-500"
						/>
						{t("prose.vmafRunning")}
					</div>
					<VmafProgress
						done={job.doneUnits}
						total={job.totalUnits}
						active={true}
					/>
					<VmafResourcesLine job={job} />
					{job.computeTasks?.length ? (
						<CloudProgress tasks={job.computeTasks} />
					) : null}
				</div>
			) : null}

			{hasResults ? (
				<div className="mt-4">
					<QualityMetricTabs
						key={job.id}
						cambi={
							job.banding ? (
								<BandingPanels results={job.results} compact reportDetail />
							) : undefined
						}
						vmaf={
							<VmafResults
								job={job}
								summaryOpen={expandedSummaryId === job.id}
								onSummaryToggle={(open) =>
									setExpandedSummaryId(open ? job.id : undefined)
								}
							/>
						}
					/>
				</div>
			) : job.status === "FINISHED" ? (
				<p className="mt-6 text-sm text-zinc-500">
					{t("ui.thisReportFinishedWithNoRenditionResults")}
				</p>
			) : null}

			<QcReportRunDetails job={job}>
				{job.execution ? (
					<p>
						{t("qc.executionTarget")}:{" "}
						{job.execution.backend === "CLOUD"
							? t("qc.executionCloudReport", {
									profile: job.execution.profileId,
									budget: job.execution.budgetUsd,
								})
							: t("qc.executionLocal")}
					</p>
				) : null}
				{job.status === "FINISHED" &&
				(job.totalUnits > 0 || job.cores != null) ? (
					<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500">
						{job.totalUnits > 0 ? (
							<span>
								{t(
									job.totalUnits === 1
										? "uiX.scoredUnitsOne"
										: "uiX.scoredUnitsOther",
									{ done: job.doneUnits, total: job.totalUnits },
								)}
							</span>
						) : null}
						<VmafResourcesLine job={job} />
					</div>
				) : null}
				{job.computeTasks?.length ? (
					<div>
						<h2 className="font-medium text-zinc-300">
							{t("qc.computeTasks")}
						</h2>
						<ul className="mt-2 space-y-1">
							{job.computeTasks.map((task) => (
								<li key={task.id}>
									<span className="font-mono">{task.id.slice(0, 8)}</span> ·{" "}
									{task.state} ·{" "}
									{t("qc.computeReserved", {
										amount: task.reservedUsd.toFixed(2),
									})}{" "}
									·{" "}
									{t(
										task.cleanedAt
											? "qc.computeCleaned"
											: "qc.computeCleanupPending",
									)}
									{task.error ? (
										<span className="ml-1 text-amber-600 dark:text-amber-400">
											{t("qc.computeAttention")}
										</span>
									) : null}
								</li>
							))}
						</ul>
					</div>
				) : null}
			</QcReportRunDetails>
		</section>
	);
}

function VmafResults({
	job,
	summaryOpen,
	onSummaryToggle,
}: {
	job: VmafJobDetail;
	summaryOpen: boolean;
	onSummaryToggle: (open: boolean) => void;
}) {
	const { t } = useT();
	const rows = reportRows(job);
	const scores =
		job.mode === "LIVE"
			? rows.filter((row): row is VmafResultDetail => row.pooled !== null)
			: job.results;
	const ranked = comparableRows(job);
	const samples = scores.map((result) => vmafSample(result, job));
	const firstHeight = samples[0]?.referenceHeight;
	const commonHeight = samples.every(
		(item) => item.referenceHeight === firstHeight,
	)
		? firstHeight
		: undefined;
	const maxFrameCount = scores.reduce((m, r) => Math.max(m, r.frameCount), 0);
	// Keep the static plots unchanged while the player clock advances.
	const distribution = (
		<VmafViolinChart
			series={sortedRenditions(scores).map(({ result, index }) => ({
				key: result.id,
				label: renditionLabel(
					result.renditionRef,
					index,
					t("common.renditionNumbered", { n: index + 1 }),
				),
				color: renditionColor(index),
				distribution: result.distribution,
				subsample: job.subsample,
			}))}
		/>
	);
	const ladder = (
		<>
			<h2 className="font-medium text-sm text-zinc-200">
				{t("qc.qualityLadder")}
				<span className="ml-2 font-normal text-xs text-zinc-500">
					{t("ui.meanVmafVsBitrate")}
				</span>
			</h2>
			<LadderScatter results={ranked} />
		</>
	);

	const summaryTitle = t(
		job.mode === "LIVE" ? "qc.windowedVmaf" : "qc.pooledSummary",
	);
	return (
		<div className="space-y-3">
			<div className="space-y-2">
				<MetricEvidence metric="VMAF" results={samples} />
				<HdrMeasurementSummary results={scores} />
				<ReferencePreparationSummary results={scores} />
				<VmafContextBanner
					results={ranked}
					model={job.model}
					referenceHeight={commonHeight}
				/>
				{(job.scoringVersion ?? 1) < VMAF_SCORING_VERSION ? (
					<Badge tone="error">
						{t("qc.staleScoringGeneration", {
							version: String(job.scoringVersion ?? 1),
						})}
					</Badge>
				) : null}
				{job.subsample !== null && job.subsample > 1 ? (
					<Badge tone="neutral">
						{t("qc.subsampledBadge", { stride: String(job.subsample) })}
					</Badge>
				) : null}
			</div>
			{job.mode === "LIVE" ? <LiveQualityWarnings results={rows} /> : null}
			{job.banding ? (
				<details
					open={summaryOpen}
					onToggle={(event) => onSummaryToggle(event.currentTarget.open)}
					className="rounded-lg border border-zinc-800 px-3 py-2"
				>
					<summary className="cursor-pointer text-sm text-zinc-200 focus-visible:outline-2 focus-visible:outline-emerald-500">
						<h2 className="inline font-medium">{summaryTitle}</h2>
					</summary>
					<PooledTable results={rows} />
				</details>
			) : (
				<div>
					<h2 className="font-medium text-sm text-zinc-200">{summaryTitle}</h2>
					<PooledTable results={rows} />
				</div>
			)}
			<FrameComparison
				results={scores}
				mode={job.mode}
				renderChart={(selection) => (
					<AnalysisChartLayout
						frames={
							<>
								<div className="flex items-center gap-2">
									<h2 className="font-medium text-sm text-zinc-200">
										{t("uiX.perFrameVmaf")}
									</h2>
									{maxFrameCount > 0 ? (
										<InfoHint
											labelFor={t("uiX.perFrameVmaf")}
											text={t("uiX.downsampledExportFull", {
												frames: maxFrameCount.toLocaleString(),
											})}
										/>
									) : null}
								</div>
								<FrameChart results={scores} {...selection} />
							</>
						}
						distribution={distribution}
						ladder={ladder}
					/>
				)}
			/>
			{job.mode === "LIVE" && rows.some((result) => result.live) ? (
				<details className="rounded-lg border border-zinc-800 p-4">
					<summary className="cursor-pointer text-sm text-zinc-300 focus-visible:outline-2 focus-visible:outline-emerald-500">
						<h2 className="inline font-medium">
							{t("qc.alignmentDiagnostics")}
						</h2>
						<span className="ml-2 text-xs text-zinc-500">
							{t("ui.loopOffsetConfidenceDrift")}
						</span>
					</summary>
					<LivePanels results={rows} showWarnings={false} />
				</details>
			) : null}
		</div>
	);
}

/**
 * doneUnits/totalUnits → a small bar + "done/total (XX%)" label. totalUnits=0
 * (older jobs, or the worker hasn't built the work list yet) ⇒ an indeterminate
 * "starting…" state rather than NaN%. Mirrors the encoding-job JobProgress.
 */
function VmafProgress({
	done,
	total,
	active,
}: {
	done: number;
	total: number;
	active: boolean;
}) {
	const { t } = useT();
	if (total <= 0) {
		return (
			<div
				className="flex items-center gap-2 text-xs text-zinc-500"
				role="status"
			>
				<div className="h-1.5 w-32 overflow-hidden rounded-full bg-zinc-800">
					<div
						className={`h-full w-1/3 rounded-full bg-emerald-600/70 ${
							active ? "animate-pulse" : ""
						}`}
					/>
				</div>
				<span>{t("ui.starting")}</span>
			</div>
		);
	}
	const pct = Math.min(100, Math.round((done / total) * 100));
	return (
		<div
			className="flex items-center gap-2 text-xs text-zinc-400"
			title={`${done}/${total} units`}
			role="status"
		>
			<div className="h-1.5 w-32 overflow-hidden rounded-full bg-zinc-800">
				<div
					className="h-full rounded-full bg-emerald-500 transition-[width]"
					style={{ width: `${pct}%` }}
				/>
			</div>
			<span className="tabular-nums">
				{done}/{total} ({pct}%)
			</span>
		</div>
	);
}

/**
 * "Running on N cores · T libvmaf threads × C concurrent" — the execution
 * profile recorded at run time. Each piece is omitted when null (jobs created
 * before the observability migration); renders nothing if none are known.
 */
function VmafResourcesLine({
	job,
}: {
	job: Pick<VmafJobDetail, "cores" | "threads" | "concurrency">;
}) {
	const { t } = useT();
	const parts: string[] = [];
	if (job.cores != null) {
		parts.push(
			t(job.cores === 1 ? "uiX.coresCountOne" : "uiX.coresCountOther", {
				count: job.cores,
			}),
		);
	}
	if (job.threads != null) {
		parts.push(
			t(
				job.threads === 1 ? "uiX.libvmafThreadsOne" : "uiX.libvmafThreadsOther",
				{ count: job.threads },
			),
		);
	}
	if (job.concurrency != null) {
		parts.push(t("uiX.concurrentCount", { count: job.concurrency }));
	}
	if (parts.length === 0) {
		return null;
	}
	return (
		<span className="text-xs text-zinc-500">
			{t("uiX.runningOn", { parts: parts.join(" · ") })}
		</span>
	);
}
