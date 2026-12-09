"use client";

import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import { originPlaylistReadings, summarizeOrigin } from "./delivery-status";

/**
 * Origin observation panel  — what bitovp ITSELF read
 * from the origin's media playlists, rendered as the second opinion beside
 * Bitmovin's heartbeat. Unavailability renders with its reason, never as
 * silence — an unobserved channel must say so ("we were quite blind" is
 * the incident this feature answers).
 */

export function OriginPanel({ observation }: { observation: unknown }) {
	const { t } = useT();
	const summary = summarizeOrigin(observation);
	if (summary.lastFetchAtMs === null && summary.state === "none") {
		return <p className="text-xs text-zinc-500">{t("origin.noneYet")}</p>;
	}
	const verdicts = originPlaylistReadings(observation);
	return (
		<div className="space-y-2">
			<p className="text-xs text-zinc-500">
				{t("origin.explainer")}
				{summary.lastFetchAtMs !== null ? (
					<span className="ml-2 font-mono">
						{t("origin.lastFetch", {
							at: formatDateTime(new Date(summary.lastFetchAtMs).toISOString()),
						})}
					</span>
				) : null}
			</p>
			{summary.state === "unavailable" ? (
				<p className="text-amber-400 text-xs">{t("origin.unavailable")}</p>
			) : null}
			{summary.state === "awaiting" && verdicts.length === 0 ? (
				<p className="text-xs text-zinc-400">{t("origin.awaiting")}</p>
			) : null}
			{summary.state === "stale" && verdicts.length === 0 ? (
				<p className="text-xs text-amber-400">{t("origin.stale")}</p>
			) : null}
			{verdicts.length > 0 ? (
				<ul className="space-y-1">
					{verdicts.map(
						({
							key,
							hasSegment,
							hasObservedProgress,
							stale,
							endlist,
							edgeDelaySeconds,
						}) => {
							const stalled =
								endlist ||
								(hasSegment && stale) ||
								(!hasSegment && summary.state === "stale");
							const advancing = hasSegment && hasObservedProgress;
							const label = stalled
								? "origin.stale"
								: advancing
									? "origin.advancing"
									: summary.state === "awaiting"
										? "origin.awaiting"
										: "status.unknown";
							return (
								<li
									key={key}
									className="flex flex-wrap items-center gap-2 rounded-md border border-zinc-800 px-3 py-1.5 text-xs"
								>
									<span className="break-all font-mono text-zinc-400">
										{key.split("/").at(-1)}
									</span>
									<Badge
										tone={stalled ? "error" : advancing ? "ok" : "neutral"}
									>
										{t(label)}
									</Badge>
									{endlist ? <Badge tone="error">ENDLIST</Badge> : null}
									{hasSegment && edgeDelaySeconds !== null ? (
										<span className="text-zinc-500">
											{t("origin.edgeDelay", { s: edgeDelaySeconds })}
										</span>
									) : null}
								</li>
							);
						},
					)}
				</ul>
			) : null}
		</div>
	);
}
