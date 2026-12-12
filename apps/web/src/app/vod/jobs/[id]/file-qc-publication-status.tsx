"use client";

import Link from "next/link";
import type { FileQcPublicationSummary } from "@/app/api/encoding-jobs/[id]/route";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/lib/i18n/context";

const statusLabels = {
	ADMITTED: "jobDetail.fileQcPreparing",
	AWAITING_FILE_QC: "jobDetail.fileQcWaiting",
	PROMOTING: "jobDetail.fileQcVerifying",
	PUBLISHED: "jobDetail.fileQcPublished",
	BLOCKED: "jobDetail.fileQcBlocked",
	CANCELED: "jobDetail.fileQcCanceled",
} as const;

export function FileQcPublicationStatus({
	phase,
	reportId,
}: FileQcPublicationSummary) {
	const { t } = useT();
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
			<div role="status" className="flex flex-wrap items-center gap-2">
				<span className="text-zinc-300">{t("fileQc.title")}</span>
				<Badge
					tone={
						phase === "PUBLISHED"
							? "ok"
							: phase === "BLOCKED"
								? "error"
								: "neutral"
					}
				>
					{t(statusLabels[phase])}
				</Badge>
			</div>
			{reportId ? (
				<Link
					href={`/qc/files/${reportId}`}
					className="rounded text-emerald-400 text-sm underline underline-offset-2 hover:text-emerald-300 focus-visible:outline-2 focus-visible:outline-emerald-500 focus-visible:outline-offset-2"
				>
					{t("jobDetail.fileQcReport")}
				</Link>
			) : null}
		</div>
	);
}
