import { skipToken, useQuery } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { FileQcRemediationPanel as AppPanel } from "@/app/qc/files/[id]/file-qc-remediation-panel";
import { useLocalGpuEnabled } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import type { FileQcComparison } from "../demo/file-qc-operations";

export function FileQcRemediationPanel(props: ComponentProps<typeof AppPanel>) {
	const gpu = useLocalGpuEnabled();
	const { t, locale } = useT();
	const ja = locale === "ja";
	// Observe the application's history query without making a second request.
	const { data } = useQuery<{ comparison?: FileQcComparison }>({
		queryKey: ["file-qc-remediations", props.id],
		queryFn: skipToken,
	});
	const comparison = data?.comparison;
	const units = {
		loudness: "LUFS",
		peak: "dBTP",
		dimensions: "px",
		fps: "fps",
		timecode: ja ? "タイムコード" : "Timecode",
		codec: ja ? "映像" : "Video",
		audio: ja ? "音声" : "Audio",
	};
	return (
		<div className="space-y-3">
			<AppPanel key={String(gpu)} {...props} />
			{comparison && (
				<table className="w-full table-fixed text-left text-sm text-zinc-200 tabular-nums">
					<caption className="py-2 text-left font-medium">
						{ja ? "最新の修正結果（デモ）" : "Latest correction (demo)"} ·{" "}
						{t(`fileQc.remediation.recipe.${comparison.recipe}`)}
					</caption>
					<thead className="text-xs text-zinc-400">
						<tr>
							<th scope="col">{ja ? "項目" : "Metric"}</th>
							<th scope="col">{ja ? "修正前" : "Before"}</th>
							<th scope="col">{ja ? "修正後" : "After"}</th>
						</tr>
					</thead>
					<tbody>
						{(Object.keys(units) as (keyof typeof units)[]).map((key) => {
							const changed = comparison.before[key] !== comparison.after[key];
							if (!changed && key !== "loudness" && key !== "peak") return null;
							return (
								<tr
									key={key}
									className="wrap-anywhere border-zinc-800 border-t"
								>
									<th scope="row" className="py-2 font-normal">
										{units[key]}
									</th>
									<td>{comparison.before[key]}</td>
									<td className={changed ? "font-semibold" : ""}>
										{comparison.after[key]}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
		</div>
	);
}
