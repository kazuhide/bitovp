import { type ComponentProps, useEffect, useState } from "react";
import { outputSides } from "@/app/vod/compare/output-selection";
import type { SynchronizedPlayback as AppPlayback } from "@/app/vod/compare/synchronized-playback";
import { Button } from "@/components/ui/button";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { demoVmafReport } from "../demo/fixtures";
import { BunnyCredit } from "../demo/still-credit";
import { SITE_BASE } from "../site-config";

// Derive the example ladder from the same illustrative frame series as the lab.
const renditions = demoVmafReport(0).results.map(
	({ renditionRef, pooled }) => ({
		...renditionRef,
		vmaf: pooled.mean,
		psnr: pooled.psnr?.mean,
	}),
);

// The same tick drives all columns. Never load an output URL in Pages.
export function SynchronizedPlayback({
	outputs,
}: ComponentProps<typeof AppPlayback>) {
	const { locale, t } = useT();
	const [seconds, seek] = useState(0);
	const [playing, play] = useState(false);
	const [heights, select] = useState<number[]>(renditions.map((r) => r.height));
	const sides = outputSides(outputs.length);
	const scene = seconds < 3 ? 1 : seconds < 6 ? 3 : 5;
	useEffect(() => {
		if (!playing) return;
		if (seconds >= 10) {
			play(false);
			return;
		}
		const timer = setTimeout(() => seek(seconds + 1), 1000);
		return () => clearTimeout(timer);
	}, [playing, seconds]);
	return (
		<div data-testid="synchronized-outputs" className="mt-4 space-y-3">
			<p className="text-sm text-zinc-400">
				{locale === "ja"
					? "同じ時刻のサンプル静止画と、解像度ごとの参考スコアを比較できます。"
					: "Compare synchronized sample stills and example scores across resolutions."}
			</p>
			<div
				className={`grid gap-4 ${outputs.length === 3 ? "lg:grid-cols-3" : "lg:grid-cols-2"}`}
			>
				{outputs.map((output, index) => {
					const side = sides[index] ?? "right";
					const height = heights[index];
					const scores = renditions.find((r) => r.height === height);
					return (
						<section
							key={output.jobId}
							data-testid={`output-${side}`}
							className="min-w-0 space-y-2"
						>
							{output.heading}
							<img
								alt={`Big Buck Bunny · ${height}p`}
								src={`${SITE_BASE}demo-stills/bunny-${scene}-${height}.jpg`}
								className="aspect-video max-h-72 w-full object-contain"
							/>
							<label
								className="flex items-center gap-2 text-xs"
								htmlFor={`demo-quality-${side}`}
							>
								{t("outputCompare.quality")}
								<SelectNative
									id={`demo-quality-${side}`}
									aria-label={`${t("outputCompare.quality")} ${t(`outputCompare.${side}`)}`}
									value={height}
									onChange={(event) =>
										select(
											heights.map((h, i) =>
												i === index ? Number(event.target.value) : h,
											),
										)
									}
								>
									{renditions.map(({ height }) => (
										<option key={height} value={height}>
											{height}p
										</option>
									))}
								</SelectNative>
							</label>
							{scores && (
								<p className="flex flex-wrap gap-x-3 text-xs text-zinc-300 tabular-nums">
									<span>{(scores.bitrate / 1e6).toFixed(2)} Mb/s</span>
									<span>VMAF {scores.vmaf.toFixed(2)}</span>
									{scores.psnr !== undefined && (
										<span>PSNR {scores.psnr.toFixed(2)} dB</span>
									)}
								</p>
							)}
						</section>
					);
				})}
			</div>
			<div className="flex items-center gap-3">
				<Button
					size="sm"
					onClick={() => {
						if (seconds === 10) seek(0);
						play(!playing);
					}}
				>
					{t(playing ? "outputCompare.pauseAll" : "outputCompare.playAll")}
				</Button>
				<input
					type="range"
					min={0}
					max={10}
					step={1}
					value={seconds}
					aria-label={t("outputCompare.seek")}
					className="min-w-0 flex-1 accent-emerald-500"
					onChange={(event) => seek(Number(event.target.value))}
				/>
				<span className="text-xs tabular-nums">{seconds} / 10 s</span>
			</div>
			<BunnyCredit />
		</div>
	);
}
