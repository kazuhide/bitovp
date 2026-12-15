"use client";

import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { MOQ_OBSERVATION_LIMITS as limits } from "@/lib/moq-player/observations";

export function MoqObservationScope({
	historyLabel,
}: {
	historyLabel?: string;
}) {
	const { t } = useT();
	const scope = t("moqPlayback.scope", {
		minutes: limits.durationMs / 60_000,
		seconds: limits.archiveDurationMs / 1_000,
	});
	return (
		<span className="inline-flex flex-wrap items-center gap-x-1 text-xs text-zinc-400">
			{scope}
			<InfoHint
				labelFor={historyLabel ?? scope}
				text={`${t("moqPlayback.historyClock")} ${t(
					"moqPlayback.recordedScope",
					{
						sessions: limits.sessions,
						megabytes: limits.archiveBytes / (1024 * 1024),
					},
				)}`}
			/>
		</span>
	);
}
