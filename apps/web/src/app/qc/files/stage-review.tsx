"use client";

import type { FileQcReportGate } from "@bitovp/core";
import { InfoHint } from "@/components/ui/info-hint";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { FileQcListItem } from "./file-qc-shared";

const reasons: Record<FileQcReportGate, readonly [string, string]> = {
	PASSED: [
		"このファイルの検査条件を満たしています",
		"This report meets the file checks",
	],
	INCOMPLETE: ["検査が終わるまで保留", "Waiting for the inspection"],
	INSPECTION_ONLY: ["全編の検査が必要", "Run a full inspection"],
	FAILED: [
		"検査できなかった原因を確認し、もう一度実行してください",
		"Resolve the inspection issue and run QC again",
	],
	REVIEW_REQUIRED: [
		"警告を確認し、判断の理由を記録してください",
		"Review the warnings and record a reason",
	],
	UNVERSIONED: [
		"バージョン管理を有効にして再検査",
		"Recheck an immutable file version",
	],
	EVIDENCE_MISSING: [
		"測定できなかった項目を確認してください",
		"Check missing measurements",
	],
	OUTDATED: ["現在の検査条件で再検査", "Recheck with the current settings"],
};
export function GateStatus({
	gate,
	direction,
	status,
	verdict,
}: {
	gate: FileQcReportGate;
	status?: FileQcListItem["status"];
	verdict?: FileQcListItem["verdict"];
	direction: FileQcListItem["direction"];
}) {
	const ja = useT().locale === "ja";
	const stage =
		direction === "INTAKE"
			? ja
				? "エンコード前"
				: "Before encoding"
			: ja
				? "納品前"
				: "Before delivery";
	return (
		<div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
			<span className="font-medium text-zinc-300">{stage}</span>
			<span
				className={gate === "PASSED" ? "text-emerald-300" : "text-amber-200"}
			>
				{gate !== "PASSED" && (
					<strong className="mr-2 font-medium">
						{direction === "INTAKE"
							? ja
								? "エンコード保留"
								: "Encoding on hold"
							: ja
								? "納品保留"
								: "Delivery on hold"}
					</strong>
				)}
				<span>
					{gate === "FAILED" && status === "FINISHED" && verdict === "FAIL"
						? ja
							? "エラー箇所を確認し、修正後に再検査してください"
							: "Check the errors, correct the file and run QC again"
						: gate === "FAILED" &&
								status === "FINISHED" &&
								verdict === "NEEDS_REMEDIATION"
							? ja
								? "前処理後のファイルを再検査してください"
								: "Run QC on the corrected file"
							: reasons[gate][ja ? 0 : 1]}
				</span>
			</span>
			<InfoHint
				labelFor={stage}
				text={
					ja
						? "検査した時点のファイルに対する判定です。実行時にファイルのバージョンと他の必須項目を確認します。"
						: "This applies only to the file version in the report. Execution also checks the storage version and required evidence."
				}
			/>
		</div>
	);
}

export const lanes = [
	"ALL",
	"ISSUES",
	"FAILURE",
	"REPAIR",
	"REVIEW",
	"PROCESSING",
	"FAST",
	"PASSED",
] as const;
export type Lane = (typeof lanes)[number];

export function laneFor(j: FileQcListItem): Exclude<Lane, "ALL"> {
	if (j.status === "ERROR" || j.status === "CANCELED" || j.cancelRequestedAt)
		return "ISSUES";
	if (j.status !== "FINISHED") return "PROCESSING";
	if (j.mode === "FAST_STRUCTURAL") return "FAST";
	switch (j.verdict) {
		case "PASS":
			return "PASSED";
		case "FAIL":
			return "FAILURE";
		case "NEEDS_REMEDIATION":
			return "REPAIR";
		case "PASS_WITH_WARNINGS":
			return "REVIEW";
		default:
			return "ISSUES";
	}
}
export type QueueFilter = {
	lane: Lane;
	direction: "INTAKE" | "OUTPUT" | "ALL";
	name: string;
};
export const allFiles: QueueFilter = {
	lane: "ALL",
	direction: "ALL",
	name: "",
};
export function visibleJobs(rows: FileQcListItem[], filters: QueueFilter) {
	const search = filters.name.trim().toLowerCase();
	return rows.filter(
		(row) =>
			(filters.lane === "ALL" || laneFor(row) === filters.lane) &&
			(filters.direction === "ALL" || filters.direction === row.direction) &&
			(!search ||
				[
					row.objectKey,
					row.id,
					row.bucket,
					row.encodingJobId,
					row.referenceQcJobId,
					row.queueSummary?.ruleId,
				].some((value) => value?.toLowerCase().includes(search))),
	);
}

export function QueueFilters({
	filter,
	change,
	rows,
	visible,
	more,
}: {
	filter: QueueFilter;
	change: (f: QueueFilter) => void;
	rows: FileQcListItem[];
	visible: number;
	more: boolean;
}) {
	const { locale, t } = useT();
	const ja = locale === "ja";
	const names = ja
		? [
				"すべて",
				"エラー・中断・未判定",
				"Failure",
				"要修正",
				"Pass with warnings",
				"処理中",
				"簡易検査",
				"Pass",
			]
		: [
				"All results",
				"Error, interruption or no verdict",
				"Failure",
				"Needs repair",
				"Pass with warnings",
				"Processing",
				"Quick checks",
				"Pass",
			];
	const stage = ja ? "工程" : "Stage",
		status = ja ? "検査結果" : "Result";
	const labels = ja
		? "ファイル名・ジョブ ID・検査項目"
		: "File, job ID or rule";
	const cls = "h-8 w-auto flex-1 py-0 text-xs";
	return (
		<div className="flex flex-wrap items-center gap-2">
			<div className="flex min-w-36 grow items-center gap-1 sm:grow-0">
				<SelectNative
					aria-label={stage}
					className={cls}
					value={filter.direction}
					onChange={(e) => {
						const direction = e.target.value;
						if (
							direction === "INTAKE" ||
							direction === "OUTPUT" ||
							direction === "ALL"
						)
							change({ ...filter, direction });
					}}
				>
					<option value="ALL">{ja ? "入力と出力" : "Input and output"}</option>
					<option value="INTAKE">{t("fileQc.direction.INTAKE")}</option>
					<option value="OUTPUT">{t("fileQc.direction.OUTPUT")}</option>
				</SelectNative>
				<InfoHint
					labelFor={stage}
					text={
						ja
							? "エンコード前の素材は入力、納品前のファイルは出力を選びます。"
							: "Choose input for source files or output for encoded deliverables."
					}
				/>
			</div>
			<div className="flex min-w-40 grow items-center gap-1 sm:grow-0">
				<SelectNative
					aria-label={status}
					className={cls}
					value={filter.lane}
					onChange={(e) => {
						const lane = lanes.find((l) => l === e.target.value);
						if (lane) change({ ...filter, lane });
					}}
				>
					{lanes.map((lane, i) => (
						<option key={lane} value={lane}>
							{names[i]} (
							{lane === "ALL"
								? rows.length
								: rows.filter((row) => laneFor(row) === lane).length}
							)
						</option>
					))}
				</SelectNative>
				<InfoHint
					labelFor={status}
					text={
						ja
							? "読み込み済みの検査結果で絞り込みます。確認した警告も件数に含みます。納品前の判定は詳細で確認できます。"
							: "Filters the reports already loaded, including reviewed warnings. Open a report to check the stage decision."
					}
				/>
			</div>
			<Input
				type="search"
				aria-label={labels}
				placeholder={labels}
				className="h-8 w-full text-sm sm:max-w-xs"
				value={filter.name}
				onChange={(e) => change({ ...filter, name: e.target.value })}
			/>
			<span role="status" className="text-xs text-zinc-400 tabular-nums">
				{visible} / {rows.length}
				{more ? (ja ? " 件を読み込み済み" : " loaded") : ""}
			</span>
			{(filter.lane !== "ALL" || filter.direction !== "ALL" || filter.name) && (
				<button
					type="button"
					className="text-xs text-emerald-300 hover:underline"
					onClick={() => change(allFiles)}
				>
					{ja ? "絞り込みを解除" : "Clear filters"}
				</button>
			)}
		</div>
	);
}
