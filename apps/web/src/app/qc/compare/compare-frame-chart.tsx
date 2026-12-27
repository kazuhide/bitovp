"use client";

import { useMemo } from "react";
import {
	Brush,
	CartesianGrid,
	Line,
	LineChart,
	ReferenceLine,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";
import { useT } from "@/lib/i18n/context";
import { frameAxis } from "../vmaf-frame-axis";
import { VMAF_AXIS_MAX, type VmafResultDetail } from "../vmaf-shared";
import type { CompareSeries } from "./compare-client";

/**
 * One x-position (frameNum) carrying each visible series' VMAF under its key.
 * Series are downsampled independently and have different lengths, so the x
 * axis is the union of every series' frame numbers with gaps left undefined —
 * Recharts connects each line across the nulls (connectNulls).
 */
type MergedPoint = { frameNum: number } & Record<string, number | undefined>;

/** A Live sample can start inside a VOD frame. Keep the chart's fractional
 * position and seek the player to the frame containing that instant. */
export function comparisonSeekFrame(label: unknown) {
	if (typeof label !== "number" && (typeof label !== "string" || !label.trim()))
		return undefined;
	const position = Number(label);
	return Number.isFinite(position) && position >= 0
		? Math.floor(position)
		: undefined;
}

type FrameSeries = {
	key: string;
	result: Pick<VmafResultDetail, "frames" | "live" | "comparison">;
};

/** Hidden series must not change the grid for those still visible. */
export function mergeComparisonFrames(
	series: readonly FrameSeries[],
	allSeries: readonly FrameSeries[] = series,
	playbackFps?: number,
): MergedPoint[] {
	const position = frameAxis(
		allSeries.map((item) => item.result),
		playbackFps,
	);
	const byFrame = new Map<number, MergedPoint>();
	for (const item of series) {
		for (const frame of item.result.frames) {
			const frameNum = position(item.result, frame.frameNum);
			let point = byFrame.get(frameNum);
			if (!point) {
				point = { frameNum };
				byFrame.set(frameNum, point);
			}
			point[item.key] = frame.vmaf;
		}
	}
	return [...byFrame.values()].sort((a, b) => a.frameNum - b.frameNum);
}

/**
 * Per-frame VMAF overlay across reports: one VMAF line per (job × rendition)
 * series, coloured to match the legend, over the route's downsampled series.
 * Generalises the single-report FrameChart to the comparison case — series come
 * from different jobs and differ in length, which the union axis handles. The
 * left y-axis is locked to 0–100 so every encode is read on the same scale; a
 * Brush gives pan/zoom. VMAF-only (no PSNR overlay) — the comparison is about
 * relative VMAF across encodes.
 */
export function CompareFrameChart({
	series,
	allSeries = series,
	playbackFps,
	selectedFrame,
	onFrameSelect,
}: {
	series: CompareSeries[];
	allSeries?: CompareSeries[];
	playbackFps?: number;
	selectedFrame?: number;
	onFrameSelect?: (frame: number) => void;
}) {
	const { t } = useT();
	const withFrames = useMemo(
		() => series.filter((s) => s.result.frames.length > 0),
		[series],
	);

	const data = useMemo(
		() => mergeComparisonFrames(withFrames, allSeries, playbackFps),
		[withFrames, allSeries, playbackFps],
	);

	if (series.length === 0) {
		return (
			<p className="mt-2 text-sm text-zinc-500">{t("qc.noSeriesFrame")}</p>
		);
	}
	if (withFrames.length === 0) {
		return <p className="mt-2 text-sm text-zinc-500">{t("qc.noSeriesData")}</p>;
	}

	// A label lookup so the tooltip/legend show the human series label, not key.
	const labelFor = new Map(withFrames.map((s) => [s.key, s.label]));

	return (
		<div className="mt-2 h-80 w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2">
			<ResponsiveContainer
				width="100%"
				height="100%"
				initialDimension={{ width: 0, height: 302 }}
			>
				<LineChart
					data={data}
					onClick={(state) => {
						const frame = comparisonSeekFrame(state?.activeLabel);
						if (frame !== undefined) onFrameSelect?.(frame);
					}}
					margin={{ top: 8, right: 16, bottom: 8, left: 0 }}
				>
					<CartesianGrid stroke="var(--color-zinc-800)" strokeDasharray="3 3" />
					{selectedFrame !== undefined ? (
						<ReferenceLine
							x={selectedFrame}
							stroke="var(--color-emerald-400)"
							strokeDasharray="3 3"
						/>
					) : null}
					<XAxis
						dataKey="frameNum"
						type="number"
						domain={["dataMin", "dataMax"]}
						stroke="var(--color-zinc-600)"
						tick={{ fill: "var(--color-zinc-400)", fontSize: 11 }}
						tickLine={false}
						label={{
							value: "frame",
							position: "insideBottomRight",
							fill: "var(--color-zinc-600)",
							fontSize: 11,
						}}
					/>
					<YAxis
						domain={[0, VMAF_AXIS_MAX]}
						stroke="var(--color-zinc-600)"
						tick={{ fill: "var(--color-zinc-400)", fontSize: 11 }}
						tickLine={false}
						width={36}
					/>
					<Tooltip
						contentStyle={{
							background: "var(--color-zinc-900)",
							border: "1px solid var(--color-zinc-700)",
							borderRadius: 6,
							fontSize: 12,
						}}
						labelStyle={{ color: "var(--color-zinc-200)" }}
						labelFormatter={(v) => `frame ${v}`}
						formatter={(value, name) => [
							typeof value === "number" ? value.toFixed(1) : value,
							labelFor.get(String(name)) ?? name,
						]}
					/>
					{withFrames.map((s) => (
						<Line
							key={s.key}
							type="monotone"
							dataKey={s.key}
							name={s.key}
							stroke={s.color}
							strokeWidth={1.5}
							dot={false}
							connectNulls
							isAnimationActive={false}
						/>
					))}
					<Brush
						dataKey="frameNum"
						height={20}
						stroke="var(--color-zinc-700)"
						fill="var(--color-zinc-900)"
						travellerWidth={8}
						tickFormatter={(v) => `${v}`}
					/>
				</LineChart>
			</ResponsiveContainer>
		</div>
	);
}
