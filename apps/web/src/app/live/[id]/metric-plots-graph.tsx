import { memo, useId } from "react";
import { useT } from "@/lib/i18n/context";
import { plotTime } from "./metric-plots-model";
import type { plotPaths } from "./metric-plots-paths";

// Margins are inherited from the left chart when the panels stack.
export const plotMargins =
	"ml-[var(--metric-left,47px)] mr-[var(--metric-right,24px)]";

const ticks = [0, 1, 2, 3, 4, 5, 6] as const;
export function TimeAxis({ fromMs, toMs }: { fromMs: number; toMs: number }) {
	const { locale } = useT();
	const changeDay =
		new Date(fromMs).toDateString() !== new Date(toMs).toDateString();
	const short = toMs - fromMs < 6000;
	return (
		<div
			aria-hidden="true"
			className={`relative mt-1 pb-3 text-[11px] text-zinc-400 ${plotMargins} ${changeDay ? "h-11" : "h-7"}`}
		>
			{ticks.map((i) => {
				const edge = i === 0 || i === 6;
				if (!edge && short) return null;
				const ms = fromMs + Math.round(((toMs - fromMs) * i) / 6);
				const date =
					changeDay && edge
						? new Date(ms).toLocaleDateString(locale, {
								month: "2-digit",
								day: "2-digit",
							})
						: null;
				const label =
					plotTime(ms) +
					(short ? `.${String(ms % 1000).padStart(3, "0")}` : "");
				return (
					<span
						key={i}
						className={`absolute text-center ${i === 6 ? "-translate-x-2/3" : "-translate-x-1/2"} ${i % 3 === 0 ? "" : "hidden @min-[520px]/metrics:block"}`}
						style={{ left: `${(100 * i) / 6}%` }}
					>
						{label}
						{date && <span className="block">{date}</span>}
					</span>
				);
			})}
		</div>
	);
}

// The grid and paths stay still while the shared time selection moves.
export const MetricGraph = memo(function MetricGraph({
	paths,
}: {
	paths: ReturnType<typeof plotPaths>;
}) {
	const id = useId();
	const { locale } = useT();
	const { top, line, area, dots, bars, zeros, gaps } = paths;
	const label =
		top < 0.01
			? top.toExponential(1)
			: top.toLocaleString(locale, {
					notation: top >= 100_000 ? "compact" : "standard",
				});
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0">
			<span className="absolute top-0 -left-11 w-10 -translate-y-1/2 text-right text-[10px] text-zinc-400">
				{label}
			</span>
			<span className="absolute bottom-0 -left-11 w-10 translate-y-1/2 text-right text-[10px] text-zinc-400">
				0
			</span>
			<div className="absolute inset-0 border-zinc-800 border-y">
				{ticks.map((i) => (
					<i
						key={i}
						className="absolute inset-y-0 border-zinc-800 border-l border-dashed"
						style={{ left: `${(100 * i) / 6}%` }}
					/>
				))}
				<i className="absolute inset-x-0 top-1/2 border-zinc-800 border-t border-dashed" />
			</div>
			<svg
				aria-hidden="true"
				viewBox="0 0 1000 100"
				preserveAspectRatio="none"
				className="relative h-full w-full overflow-visible"
			>
				<defs>
					<linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
						<stop stopColor="currentColor" stopOpacity=".24" />
						<stop offset="1" stopColor="currentColor" stopOpacity=".02" />
					</linearGradient>
					<pattern
						id={`${id}-gap`}
						patternUnits="userSpaceOnUse"
						width="15"
						height="15"
					>
						<path
							d="M0 15L15 0"
							stroke="var(--color-zinc-700)"
							strokeWidth="2"
						/>
					</pattern>
				</defs>
				{gaps && <path data-gaps="" d={gaps} fill={`url(#${id}-gap)`} />}
				{area && <path d={area} fill={`url(#${id})`} />}
				{bars && (
					<path
						d={bars}
						fill="currentColor"
						fillOpacity=".85"
						stroke="currentColor"
						strokeWidth=".45"
						vectorEffect="non-scaling-stroke"
					/>
				)}
				{zeros && (
					<path
						d={zeros}
						stroke="currentColor"
						vectorEffect="non-scaling-stroke"
						strokeWidth="2"
					/>
				)}
				{line && (
					<path
						d={line}
						fill="none"
						stroke="currentColor"
						vectorEffect="non-scaling-stroke"
						strokeWidth="1.65"
						strokeLinejoin="round"
					/>
				)}
				{dots && (
					<path
						d={dots}
						stroke="currentColor"
						strokeWidth="4"
						strokeLinecap="round"
						vectorEffect="non-scaling-stroke"
					/>
				)}
			</svg>
		</div>
	);
});
