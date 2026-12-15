import { LocateFixed } from "lucide-react";
import { memo, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import type { FileQcAudioSeries } from "../file-qc-series";
import { reviewDelta } from "../review-delta";
import { IntegratedBand } from "./channel-band";
import { clock, type Domain, observedAt } from "./review-clock";
import { compareMeasurements, type Metric } from "./review-comparison";
import { Scrubber } from "./review-scrubber";

const Lines = memo(function Lines({ a, b }: { a: string; b: string }) {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 1000 100"
			preserveAspectRatio="none"
			className="absolute inset-0 size-full overflow-visible"
			fill="none"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path
				d={b}
				className="stroke-emerald-300"
				strokeWidth={2}
				vectorEffect="non-scaling-stroke"
			/>
			<path
				d={a}
				className="stroke-sky-300"
				strokeDasharray="5 5"
				strokeWidth={2}
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
});

export function ReviewOverlay({
	profile,
	input,
	output,
	metric,
	domain,
	cursor,
	seek,
}: {
	profile?: unknown;
	input: FileQcAudioSeries;
	output: FileQcAudioSeries;
	metric: Metric;
	domain: Domain;
	cursor: number;
	seek: (ms: number) => void;
}) {
	const { t } = useT();
	const { a, b, inputPath, outputPath, peak, low, high } = useMemo(
		() => compareMeasurements(input, output, metric, domain),
		[input, output, metric, domain],
	);
	const first = observedAt(a, cursor) ?? null;
	const second = observedAt(b, cursor) ?? null;
	const diff = reviewDelta(first, second);
	const phase = metric === "phase";
	const scale = phase ? 1000 : 100;
	function display(value: number | null | undefined, delta = false) {
		if (value == null) return "—";
		return `${delta && value > 0 ? "+" : ""}${(value / scale).toFixed(phase ? 3 : 2)}${phase ? "" : delta ? " LU" : " LUFS"}`;
	}
	return (
		<>
			<div className="relative z-20 flex flex-wrap items-center gap-x-5 gap-y-2 border-zinc-800 border-t bg-zinc-950 py-2 text-xs tabular-nums">
				{[first, second].map((row, i) => (
					<div
						key={i === 0 ? "input" : "output"}
						className="flex flex-col gap-0.5"
					>
						<span className="flex items-center gap-1.5 text-zinc-200">
							<i
								aria-hidden
								className={
									i === 0
										? "w-4 border-sky-300 border-t-2 border-dashed"
										: "w-4 border-emerald-300 border-t-2"
								}
							/>
							{t(i === 0 ? "fileQc.compare.input" : "fileQc.compare.output")}
							<b className={i === 0 ? "text-sky-200" : "text-emerald-200"}>
								{display(row?.value)}
							</b>
						</span>
						<span className="text-zinc-400">
							{row?.value != null
								? t("fileQc.studio.sampleTime", { time: clock(row.atMs) })
								: t("fileQc.studio.unmeasured")}
						</span>
					</div>
				))}
				<div className="flex flex-col gap-0.5">
					<span className="text-zinc-300">
						{t("fileQc.compare.delta")}{" "}
						<b className="text-zinc-50">{display(diff, true)}</b>
					</span>
					<span className="text-zinc-400">
						{diff !== null
							? t("fileQc.compare.atSameTime")
							: first?.value != null && second?.value != null
								? t("fileQc.compare.offset")
								: t("fileQc.compare.missing")}
					</span>
				</div>
				{!phase && domain.to > domain.from ? (
					<IntegratedBand profile={profile} high={high} low={low} legend />
				) : null}
				{peak && peak.delta !== 0 ? (
					<Button
						size="sm"
						variant="secondary"
						className="max-w-full whitespace-normal sm:ml-auto"
						onClick={() => seek(peak.atMs)}
					>
						<LocateFixed size={14} aria-hidden />
						{t("fileQc.compare.largest", {
							delta: display(peak.delta, true),
							time: clock(peak.atMs),
						})}
					</Button>
				) : null}
			</div>
			{domain.to > domain.from ? (
				<Scrubber domain={domain} seek={seek}>
					<div className="relative h-32 border-zinc-800 border-y">
						{!phase ? (
							<IntegratedBand profile={profile} high={high} low={low} />
						) : null}
						{[25, 50, 75].map((y) => (
							<span
								key={y}
								className="absolute inset-x-0 border-zinc-800 border-t border-dashed"
								style={{ top: `${y}%` }}
							/>
						))}
						{inputPath || outputPath ? (
							<Lines a={inputPath} b={outputPath} />
						) : (
							<span className="absolute inset-0 grid place-items-center text-xs text-zinc-400">
								{t("fileQc.studio.noSamples")}
							</span>
						)}
						<span className="absolute top-0 right-0 bg-zinc-950/80 px-1 text-xs text-zinc-400">
							{high / scale}
						</span>
						<span className="absolute right-0 bottom-0 bg-zinc-950/80 px-1 text-xs text-zinc-400">
							{low / scale}
						</span>
					</div>
				</Scrubber>
			) : null}
		</>
	);
}
