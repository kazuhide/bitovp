"use client";

import { useT } from "@/lib/i18n/context";
import { BandingPanels } from "../[id]/banding-panel";
import { FrameComparison } from "../[id]/frame-comparison";
import { MetricEvidence, vmafSample } from "../[id]/metric-evidence";
import { AnalysisChartLayout } from "../analysis-chart-layout";
import { QualityMetricTabs } from "../quality-metric-tabs";
import type { VmafJobDetail } from "../vmaf-shared";
import { VmafViolinChart } from "../vmaf-violin";
import { bandingComparisonInitialIds } from "./banding-report-comparison";
import type { CompareSeries } from "./compare-client";
import { CompareFrameChart } from "./compare-frame-chart";
import { CompareLadderChart } from "./compare-ladder-chart";

/** Reuse the report player's media lifecycle; the comparison keeps its own chart. */
export function ReportFrameComparison({
	jobs,
	series,
	shownSeries,
}: {
	jobs: Pick<
		VmafJobDetail,
		| "id"
		| "mode"
		| "reference"
		| "subsample"
		| "execution"
		| "totalUnits"
		| "results"
	>[];
	series: CompareSeries[];
	shownSeries: CompareSeries[];
}) {
	const { t } = useT();
	const available = series.filter(
		(item) =>
			item.result.comparison?.version === 2 &&
			item.result.preview &&
			"url" in item.result.preview &&
			jobs.some((job) => job.id === item.jobId && job.mode === "VOD"),
	);
	const first = available[0];
	const second =
		available.find((item) => item.jobId !== first?.jobId) ?? available[1];
	const labels = Object.fromEntries(
		series.map((item) => [item.key, item.label]),
	);
	const results = series.map(({ key, jobId, result }) => ({
		...result,
		id: key,
		comparison:
			result.comparison &&
			jobs.some((job) => job.id === jobId && job.mode === "VOD")
				? {
						...result.comparison,
						pairs: Object.fromEntries(
							series.flatMap((other) => {
								const decision = result.comparison?.pairs[other.result.id];
								return decision ? [[other.key, decision]] : [];
							}),
						),
					}
				: undefined,
	}));
	const bandingSeries = shownSeries.filter(
		(item) => item.result.pooled.banding,
	);
	const scope = JSON.stringify([
		available.map((item) => [item.key, item.result.preview]),
		jobs.map((job) => [job.id, job.mode]),
	]);
	// Keep the static plots unchanged while the player clock advances.
	const distribution = (
		<VmafViolinChart
			series={shownSeries.map((item) => ({
				key: item.key,
				label: item.label,
				color: item.color,
				distribution: item.result.distribution,
				subsample: jobs.find((job) => job.id === item.jobId)?.subsample,
			}))}
		/>
	);
	const ladder = (
		<>
			<h2 className="font-medium text-sm text-zinc-200">
				{t("qc.qualityLadder")}
				<span className="ml-2 font-normal text-xs text-zinc-500">
					{t("ui.meanVmafVsBitrateOneCurvePer")}
				</span>
			</h2>
			<CompareLadderChart series={shownSeries} />
		</>
	);

	return (
		<QualityMetricTabs
			key={scope}
			cambi={
				bandingSeries.length ? (
					<BandingPanels
						compact
						results={bandingSeries.map((item) => ({
							...item.result,
							id: item.key,
						}))}
						labels={Object.fromEntries(
							bandingSeries.map((item) => [item.key, item.label]),
						)}
						initialIds={bandingComparisonInitialIds(
							bandingSeries.map((item) => ({
								id: item.key,
								reportId: item.jobId,
								preview: item.result.bandingPreview,
							})),
						)}
					/>
				) : undefined
			}
			vmaf={
				<div className="min-w-0 space-y-3">
					<MetricEvidence
						metric="VMAF"
						results={shownSeries.map(({ jobId, result }) =>
							vmafSample(
								result,
								jobs.find((item) => item.id === jobId),
							),
						)}
					/>
					<FrameComparison
						results={results}
						mode="VOD"
						labels={labels}
						initialIds={[first?.key ?? "", second?.key ?? ""]}
						renderChart={(selection) => (
							<AnalysisChartLayout
								frames={
									<>
										<h2 className="font-medium text-sm text-zinc-200">
											{t("qc.perFrame")}
											<span className="ml-2 font-normal text-xs text-zinc-500">
												{t("uiX.downsampledSeries", {
													shown: shownSeries.length,
													total: series.length,
												})}
											</span>
										</h2>
										<CompareFrameChart
											series={shownSeries}
											allSeries={series}
											{...selection}
										/>
									</>
								}
								distribution={distribution}
								ladder={ladder}
							/>
						)}
					/>
				</div>
			}
		/>
	);
}
