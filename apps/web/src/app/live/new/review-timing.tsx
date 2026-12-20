"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import {
	localToDate,
	type ScheduleAutoShutdown,
	type ScheduleDraft,
	ScheduleSection,
	scheduleFromDraft,
} from "./schedule-section";

export function ReviewTiming({
	draft,
	onPatch,
	shutdown,
	onCap,
}: {
	draft: ScheduleDraft;
	onPatch: (patch: Partial<ScheduleDraft>) => void;
	shutdown?: ScheduleAutoShutdown | null;
	onCap?: () => void;
}) {
	const { t } = useT();
	const verdict = scheduleFromDraft(draft, shutdown);
	const limit = shutdown?.streamTimeoutMinutes;
	const [now, tick] = useState(Date.now);
	useEffect(() => {
		if (!draft.enabled || !limit) return;
		const timer = setInterval(() => tick(Date.now()), 15000);
		return () => clearInterval(timer);
	}, [limit, draft.enabled]);
	const end = draft.enabled ? localToDate(draft.programEndLocal) : null;
	const tooShort =
		end && limit && limit > 0 && end.valueOf() >= now + limit * 60000;
	const slot = verdict.ok ? verdict.schedule : null;
	return (
		<section
			id="lw-schedule"
			aria-label={t("liveWizard.stepScheduleActions")}
			className="space-y-3 border-zinc-800 border-t pt-4"
		>
			<ScheduleSection
				noticeAtSubmit
				draft={draft}
				onPatch={onPatch}
				autoShutdown={shutdown}
			/>
			{slot ? (
				<p className="text-sm text-zinc-300">
					{t("schedule.reviewLine", {
						up: formatDateTime(slot.streamUpAt),
						start: formatDateTime(slot.programStartAt),
						end: formatDateTime(slot.programEndAt),
						slate: slot.slate ? t("schedule.reviewSlateSuffix") : "",
					})}
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
				<span>
					{limit
						? t("liveEvaluation.limit", { minutes: limit })
						: t(
								draft.enabled
									? "wizardGuide.encoderLimit"
									: "liveEvaluation.unlimited",
							)}
				</span>
				{onCap ? (
					<Button variant="ghost" size="sm" onClick={onCap}>
						{t("wizardGuide.editCap")}
					</Button>
				) : tooShort ? (
					<span className="text-xs">{t("wizardGuide.editJSON")}</span>
				) : null}
			</div>
			{tooShort && verdict.ok ? (
				<p role="status" className="text-amber-400 text-sm">
					{t("wizardGuide.wallTime")}
				</p>
			) : null}
			{!draft.enabled &&
			(shutdown?.bytesReadTimeoutSeconds ||
				shutdown?.waitingForFirstConnectTimeoutMinutes) ? (
				<p className="text-xs text-zinc-400">{t("wizardGuide.noInput")}</p>
			) : null}
		</section>
	);
}
