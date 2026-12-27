import { type ComponentProps, useState } from "react";
import type { MeasuredMediaComparison as AppComparison } from "@/app/qc/[id]/measured-media-comparison";
import { fmtScore } from "@/app/qc/vmaf-shared";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { DEMO_QUALITY_RENDITIONS as renditions } from "../demo/fixtures";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

const stills = {
	1: { ja: "草原で伸びをするウサギ", en: "A rabbit stretches in the grass" },
	3: { ja: "木の陰から顔を出すリス", en: "A squirrel peers around a tree" },
	5: { ja: "森の小道を進む3匹の動物", en: "Three animals on a forest path" },
};

/** Pages uses three representative stills. Chart positions and scores still
 * come from the active report, on each metric's own clock. */
export function MeasuredMediaComparison({
	clock: baseClock,
	frameSelection,
	initialIds,
	metric,
	scoreAt,
	renderChart,
}: ComponentProps<typeof AppComparison>) {
	const { locale, t } = useT();
	const ja = locale === "ja";
	const [pair, setPair] = useState<(typeof renditions)[number][]>([
		renditions[0],
		renditions[2],
	]);
	const [selected, setSelected] = useState<number>();
	const [left, right] = pair;
	const clock =
		frameSelection && left && right && !initialIds
			? frameSelection([left.id, right.id]).clock
			: baseClock;
	const maximum =
		clock?.kind === "frame" ? clock.max : (clock?.timestamps.length ?? 0) - 1;
	// Cross-report charts qualify rendition IDs with the job. Their synchronized
	// output panel owns the stills, so don't query a bare single-report ID here.
	if (!clock || maximum < 0 || initialIds)
		return renderChart({
			selectedPosition: selected,
			onPositionSelect: setSelected,
		});
	const index =
		selected ??
		(clock.kind === "frame"
			? Math.min(Math.floor(5.75 * clock.fps), maximum)
			: Math.max(
					0,
					clock.timestamps.findIndex((time) => time >= 7),
				));
	const position = clock.kind === "frame" ? index : clock.timestamps[index];
	if (position === undefined)
		return renderChart({ onPositionSelect: setSelected });
	const seconds =
		clock.kind === "frame"
			? clock.startSeconds + (position + 0.5) / clock.fps
			: position;
	const scene = seconds < 3 ? 1 : seconds < 6 ? 3 : 5;
	const timing = `${clock.kind === "frame" ? `#${position} · ` : ""}${seconds.toFixed(3)}${ja ? "秒" : "s"}`;
	const title = ja ? "静止画で画質を比較" : "Compare sample stills";
	const sliderLabel = t(
		clock.kind === "frame" ? "qc.previewFrame" : "banding.previewTime",
	);

	return (
		<div className="space-y-3">
			<section
				aria-label={title}
				className="grid grid-cols-2 items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 lg:grid-cols-3"
			>
				{pair.map(({ id, height }, slot) => {
					const score = scoreAt(id, position);
					return (
						<figure key={slot === 0 ? "A" : "B"} className="min-w-0">
							<img
								className="aspect-video max-h-44 w-full rounded-md bg-black object-contain"
								src={`${SITE_BASE}demo-stills/bunny-${scene}-${height}.jpg`}
								alt={`Big Buck Bunny · ${stills[scene][locale]} · ${height}p`}
							/>
							<figcaption className="mt-2 flex flex-wrap items-center justify-between gap-1 text-xs text-zinc-200">
								<SelectNative
									className="h-8 w-auto max-w-full px-2 py-1 text-xs"
									aria-label={t(slot === 0 ? "qc.previewA" : "qc.previewB")}
									value={height}
									onChange={(event) => {
										const next = renditions.find(
											(row) => row.height === Number(event.target.value),
										);
										if (next)
											setPair(
												pair.map((item, i) => (i === slot ? next : item)),
											);
									}}
								>
									{renditions.map((row) => (
										<option
											key={row.id}
											value={row.height}
											disabled={pair[1 - slot]?.id === row.id}
										>
											{row.height}p
										</option>
									))}
								</SelectNative>
								<output className="font-medium tabular-nums">
									{metric}{" "}
									{score !== undefined && Number.isFinite(score)
										? fmtScore(score)
										: t("qc.previewNoScore")}
								</output>
							</figcaption>
						</figure>
					);
				})}
				<div className="col-span-2 min-w-0 space-y-2 text-xs text-zinc-400 lg:col-span-1">
					<h2 className="font-medium text-sm text-zinc-200">{title}</h2>
					<p>
						{ja
							? "グラフやスライダーで位置を選ぶと、場面ごとの静止画とサンプルスコアを確認できます。"
							: "Select a point on the chart or slider to compare example stills and illustrative scores for each scene."}
					</p>
					<label className="grid gap-1 text-zinc-200">
						<span className="flex flex-wrap justify-between gap-x-2">
							{sliderLabel}
							<span className="tabular-nums">{timing}</span>
						</span>
						<input
							type="range"
							className="h-6 w-full min-w-0 cursor-pointer accent-emerald-500 focus-visible:outline-2 focus-visible:outline-emerald-500"
							min={0}
							max={maximum}
							step={1}
							value={index}
							aria-label={sliderLabel}
							aria-valuetext={timing}
							onChange={(event) => setSelected(event.target.valueAsNumber)}
						/>
					</label>
					<BunnyCredit />
				</div>
			</section>
			{renderChart({
				selectedPosition: position,
				onPositionSelect: (value) => {
					const next =
						clock.kind === "frame" ? value : clock.timestamps.indexOf(value);
					if (Number.isInteger(next) && next >= 0 && next <= maximum)
						setSelected(next);
				},
			})}
		</div>
	);
}
