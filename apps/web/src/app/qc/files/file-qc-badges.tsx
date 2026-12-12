"use client";

import { Badge } from "@/components/ui/badge";
import { useT } from "@/lib/i18n/context";
import type { FileQcListItem } from "./file-qc-shared";

export function FileQcState({
	status,
	verdict,
	cancelRequestedAt,
	mode,
}: Pick<FileQcListItem, "status" | "verdict" | "cancelRequestedAt" | "mode">) {
	const { t } = useT();
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Badge tone={status === "ERROR" ? "error" : "neutral"}>
				{t(`fileQc.status.${status}`)}
			</Badge>
			{mode === "FAST_STRUCTURAL" ? (
				<Badge tone="neutral">{t("fileQc.structureOnly")}</Badge>
			) : (
				<Badge
					tone={
						verdict === "PASS" ? "ok" : verdict === "FAIL" ? "error" : "warn"
					}
				>
					{verdict ? t(`fileQc.verdict.${verdict}`) : t("fileQc.unresolved")}
				</Badge>
			)}
			{cancelRequestedAt &&
			status !== "CANCELED" &&
			status !== "ERROR" &&
			status !== "FINISHED" ? (
				<Badge tone="warn">{t("fileQc.cancelPending")}</Badge>
			) : null}
		</div>
	);
}
