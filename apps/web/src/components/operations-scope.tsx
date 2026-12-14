"use client";

import Link from "next/link";
import { type Translator, useT } from "@/lib/i18n/context";
import {
	type OperationsFilter,
	operationsListPath,
	operationsStatus,
} from "@/lib/operations-filter";

function cohort(filter: OperationsFilter, t: Translator) {
	switch (filter.ops) {
		case "submitted":
			return t("vodSupplements.opSubmitted");
		case "terminal":
			return t("vodSupplements.opTerminal");
		case "finished":
			return t("vodSupplements.opFinished");
		case "status":
			return [
				operationsStatus(filter.opFilter),
				t("vodSupplements.opSubmitted"),
			].join(" · ");
		case "priority":
			return t("vodSupplements.opPriority", {
				value:
					filter.opFilter === "Unspecified"
						? t("vodSupplements.opUnspecified")
						: filter.opFilter,
			});
		case "qc":
			return [
				t(
					(
						{
							"VMAF gate": "vodSupplements.opGate",
							"File QC intake": "vodSupplements.opIntake",
							"File QC output": "vodSupplements.opOutput",
						} as const
					)[filter.opFilter],
				),
				t(
					(
						{
							all: "vodSupplements.opAllChecks",
							observed: "vodSupplements.opObserved",
							missing: "vodSupplements.opMissing",
							pass: "fileQc.verdict.PASS",
							fail: "fileQc.verdict.FAIL",
							warnings: "fileQc.verdict.PASS_WITH_WARNINGS",
							remediation: "fileQc.verdict.NEEDS_REMEDIATION",
						} as const
					)[filter.opResult],
				),
				t("vodSupplements.opSubmitted"),
			].join(" · ");
	}
}

function utc(ms: string) {
	return new Date(Number(ms))
		.toISOString()
		.replace("T", " ")
		.replace(/(\.000)?Z$/u, "");
}

export function OperationsScope({
	filter,
	unavailable,
	empty,
}: {
	filter: OperationsFilter;
	unavailable: boolean;
	empty?: boolean;
}) {
	const { t } = useT();
	const path = operationsListPath(filter);
	return (
		<div className="mt-3 flex flex-wrap items-center gap-2 border-zinc-800 border-y py-2 text-xs text-zinc-300">
			<div className="min-w-0 flex-1 basis-72 space-y-1">
				<div className="font-medium">
					{cohort(filter, t)}{" "}
					<span className="tabular-nums">
						{utc(filter.opFrom)} – {utc(filter.opTo)} UTC
					</span>
				</div>
				<div className="text-zinc-400">
					{t(
						(
							{
								all: "vodSupplements.opAll",
								exclude: "vodSupplements.opExclude",
								only: "vodSupplements.opOnly",
							} as const
						)[filter.opSample],
					)}
					{path === "/qc/files" ? (
						<> · {t("vodSupplements.opStandAlone")}</>
					) : null}
				</div>
				{unavailable ? (
					<p role="status" className="text-amber-300">
						{t("vodSupplements.opFailed")}
					</p>
				) : empty ? (
					<p role="status">{t("vodSupplements.opNoChecks")}</p>
				) : null}
			</div>
			<Link
				className="rounded-sm text-emerald-400 underline underline-offset-4 focus-visible:outline-2"
				href={path}
			>
				{t("vodSupplements.opClear")}
			</Link>
		</div>
	);
}
