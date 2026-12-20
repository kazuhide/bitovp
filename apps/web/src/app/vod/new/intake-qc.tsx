"use client";

import {
	type IntakeQcLookup,
	type IntakeQcSelection,
	intakeQcSchema,
	intakeQcSourceSchema,
} from "@bitovp/core";
import { useMutation } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { FileQcStartDialog } from "@/app/storage/file-qc-start-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { useQcVmafEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import type { WizardState } from "./build-plan";

const messages = {
	en: {
		title: "Input QC before encoding",
		off: "Off",
		required: "Require a pass",
		check: "Check latest report",
		help: "Checks the latest full intake report before encoding. Requires a versioned S3 or Generic S3 video up to 4 GiB and a configured input gateway. Delivery is separate.",
		start: "Run file QC",
		report: "Open report",
		selected: "Report selected",
		pending: "Select a report",
		disabled: "QC disabled",
		PASSED: "Input verified",
		FAILED: "Input failed QC",
		INSPECTION_ONLY: "Run full QC",
		INCOMPLETE: "QC is still in progress",
		REVIEW_REQUIRED: "Review warnings",
		UNVERSIONED: "Enable object versioning and rerun QC",
		EVIDENCE_MISSING: "Required measurements missing",
		OUTDATED: "Run QC with current settings",
		NOT_FOUND: "No full intake report",
		CHANGED: "Input changed. Run QC again.",
		GATEWAY_UNAVAILABLE: "Configure the input gateway",
		UNSUPPORTED: "Use one supported video file",
		UNAVAILABLE: "Unable to verify input. Check access and retry.",
	},
	ja: {
		title: "エンコード前の入力 QC",
		off: "なし",
		required: "Pass を必須にする",
		check: "最新の結果を確認",
		help: "エンコード前に最新の全編検査を照合します。対象はバージョン管理を有効にした S3 または Generic S3 の動画 1 本（4 GiB 以下）です。入力ゲートウェイの設定が必要です。納品の可否は別に判定します。",
		start: "ファイル QC を実行",
		report: "結果を開く",
		selected: "検査結果を選択済み",
		pending: "検査結果を選択してください",
		disabled: "QC が無効です",
		PASSED: "入力を確認済み",
		FAILED: "入力 QC で Failure。結果を確認してください",
		INSPECTION_ONLY: "全編を検査してください",
		INCOMPLETE: "検査中",
		REVIEW_REQUIRED: "警告を確認してください",
		UNVERSIONED: "バージョン管理を有効にして再検査してください",
		EVIDENCE_MISSING: "必要な測定値がありません",
		OUTDATED: "現在の設定で再検査してください",
		NOT_FOUND: "入力の全編検査がありません",
		CHANGED: "入力が変わりました。再検査してください。",
		GATEWAY_UNAVAILABLE: "入力ゲートウェイを設定してください",
		UNSUPPORTED: "対象の動画を 1 本選んでください",
		UNAVAILABLE: "入力を確認できません。権限を確認して再試行してください。",
	},
} as const;

export const pendingIntakeQc = { reportId: "", targetDigest: "" };

export function IntakeQcControl({
	state,
	onChange,
}: {
	state: Pick<
		WizardState,
		"inputFiles" | "inputTimeline" | "intakeQc" | "audioFile"
	>;
	onChange(value: IntakeQcSelection | undefined): void;
}) {
	const id = "wz-input-qc";
	const { locale, t } = useT();
	const labels = messages[locale];
	const enabled = useQcVmafEnabled();
	const [start, setStart] = useState(false);
	const file = state.inputFiles[0];
	const source =
		!state.inputTimeline &&
		!state.audioFile &&
		state.inputFiles.length === 1 &&
		file
			? intakeQcSourceSchema.safeParse({
					kind: file.kind,
					credentialId: file.credentialId,
					bucket: file.bucket,
					objectKey: file.path.replace(/^\//u, ""),
				}).data
			: undefined;
	const lookup = useMutation({
		mutationFn: (body: string) =>
			apiFetch<IntakeQcLookup>("/api/file-qc/encoding-input", {
				method: "POST",
				body,
			}),
	});
	const selected = intakeQcSchema.safeParse(state.intakeQc).data;
	const result = lookup.data;
	function check() {
		onChange(pendingIntakeQc);
		if (source && enabled)
			lookup.mutate(JSON.stringify(source), {
				onSuccess(data) {
					if (
						data?.status === "PASSED" &&
						data.selection?.reportId === data.reportId &&
						intakeQcSchema.safeParse(data.selection).success
					)
						onChange(data.selection);
				},
			});
	}
	if ((!enabled || state.audioFile) && !state.intakeQc) return null;
	const reportId = result?.reportId ?? selected?.reportId;
	const status = !enabled
		? labels.disabled
		: !source
			? labels.UNSUPPORTED
			: lookup.isPending
				? t("common.loading")
				: lookup.isError
					? labels.UNAVAILABLE
					: result?.status && result.status !== "PASSED"
						? labels[result.status]
						: selected
							? result
								? labels.PASSED
								: labels.selected
							: labels.pending;
	const canInspect =
		source &&
		enabled &&
		!lookup.isPending &&
		!selected &&
		result?.status !== "INCOMPLETE" &&
		result?.status !== "REVIEW_REQUIRED" &&
		result?.status !== "GATEWAY_UNAVAILABLE";
	return (
		<Collapsible
			id="wz-intake-qc"
			summary={
				state.intakeQc
					? t("wizardVod.setting", { title: labels.title, value: status })
					: t("wizardVod.optional", { title: labels.title })
			}
			initialOpen={!!state.intakeQc}
			expandOnError={
				!!state.intakeQc &&
				(!selected ||
					!enabled ||
					!source ||
					(!!result && result.status !== "PASSED"))
			}
		>
			<div className="flex min-w-0 flex-wrap items-start gap-3">
				<Field label={labels.title} htmlFor={id} tooltip={labels.help}>
					<SelectNative
						id={id}
						disabled={lookup.isPending}
						value={state.intakeQc ? "required" : "off"}
						onChange={(event) => {
							if (event.target.value === "off") {
								lookup.reset();
								onChange(undefined);
							} else check();
						}}
					>
						<option value="off">{labels.off}</option>
						<option value="required" disabled={!enabled}>
							{labels.required}
						</option>
					</SelectNative>
				</Field>
				{state.intakeQc ? (
					<>
						<Button
							variant="secondary"
							size="sm"
							disabled={!source || !enabled || lookup.isPending}
							onClick={check}
						>
							{labels.check}
						</Button>
						<div
							role="status"
							className="flex min-h-8 min-w-0 flex-wrap items-center gap-2 text-sm"
						>
							<span
								className={
									selected && enabled && source
										? result?.status === "PASSED"
											? "text-emerald-200"
											: "text-zinc-300"
										: "text-amber-200"
								}
							>
								{status}
							</span>
							{reportId ? (
								<Link
									href={`/qc/files/${reportId}`}
									target="_blank"
									rel="noopener noreferrer"
									className="text-sky-200 underline"
								>
									{labels.report}
								</Link>
							) : null}
						</div>
						{canInspect ? (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => setStart(true)}
							>
								{labels.start}
							</Button>
						) : null}
						{start && source ? (
							<FileQcStartDialog
								target={{
									credentialId: source.credentialId,
									bucket: source.bucket,
									objectKey: source.objectKey,
								}}
								onClose={() => setStart(false)}
							/>
						) : null}
					</>
				) : null}
			</div>
		</Collapsible>
	);
}
