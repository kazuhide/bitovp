import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { Metric } from "./review-comparison";
import type { useReviewReference } from "./review-reference";

export function ReviewCompareTools({
	compare,
	metrics,
	displayed,
	setMetric,
}: {
	compare: ReturnType<typeof useReviewReference>;
	metrics: Metric[];
	displayed: Metric;
	setMetric: (m: Metric) => void;
}) {
	const { t } = useT();
	return (
		<div className="mb-3 flex flex-wrap items-center gap-2 border-zinc-800 border-y bg-zinc-900/60 px-2 py-2 text-xs">
			{compare.tracks && compare.tracks.length > 1 ? (
				<SelectNative
					className="h-8 w-auto max-w-full py-0 text-xs"
					aria-label={t("fileQc.compare.track")}
					value={compare.ordinal ?? ""}
					onChange={(e) => compare.choose(Number(e.target.value))}
				>
					<option value="" disabled>
						{t("fileQc.compare.choose")}
					</option>
					{compare.tracks.map((row) => (
						<option key={row.ordinal} value={row.ordinal}>
							{t("fileQc.compare.input")} ·{" "}
							{t("fileQc.studio.trackNumber", { stream: row.stream })}
						</option>
					))}
				</SelectNative>
			) : null}
			{compare.pending ? (
				<span role="status" className="text-zinc-300">
					{t("common.loading")}
				</span>
			) : null}
			{compare.error ? (
				<>
					<span className="text-amber-300" role="alert">
						{t("fileQc.compare.failed")}
					</span>
					<Button size="sm" variant="secondary" onClick={compare.retry}>
						{t("fileQc.compare.retry")}
					</Button>
				</>
			) : null}
			{compare.audio ? (
				<>
					{compare.tracks?.length === 1 ? (
						<span className="text-sky-200">
							{t("fileQc.compare.input")} ·{" "}
							{t("fileQc.studio.trackNumber", {
								stream: compare.audio.streamIndex,
							})}
						</span>
					) : null}
					{compare.audio.partial ? (
						<Badge tone="warn">{t("fileQc.compare.partial")}</Badge>
					) : null}
					<span className="text-zinc-400">{t("fileQc.compare.scope")}</span>
					<div className="flex flex-wrap gap-1 sm:ml-auto">
						{metrics.map((m) => (
							<Button
								variant="ghost"
								size="sm"
								key={m}
								aria-pressed={displayed === m}
								className="px-2 aria-pressed:bg-zinc-700 aria-pressed:text-zinc-50"
								onClick={() => setMetric(m)}
							>
								{t(`fileQc.studio.${m}`)}
							</Button>
						))}
					</div>
				</>
			) : null}
		</div>
	);
}
