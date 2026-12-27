"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/context";
import {
	renditionLabel,
	sortedRenditions,
	type VmafResultDetail,
} from "../vmaf-shared";
import { FrameChart } from "./frame-chart";
import {
	type ComparisonClock,
	MeasuredMediaComparison,
} from "./measured-media-comparison";

/** VMAF keeps its measured reference FPS and frame-index chart semantics. */
export function FrameComparison({
	results,
	mode,
	initialIds,
	labels,
	unavailableReason,
	renderChart,
}: {
	results: VmafResultDetail[];
	fps?: number;
	mode: "VOD" | "LIVE";
	initialIds?: [string, string];
	labels?: Readonly<Record<string, string>>;
	unavailableReason?: string;
	renderChart?: (selection: {
		selectedFrame?: number;
		playbackFps?: number;
		onFrameSelect: (frame: number) => void;
	}) => ReactNode;
}) {
	const { t, locale } = useT();
	const candidates = sortedRenditions(results).flatMap(({ result, index }) =>
		mode === "VOD" &&
		result.comparison?.version === 2 &&
		result.preview &&
		"url" in result.preview
			? [
					{
						id: result.id,
						url: result.preview.url,
						label:
							labels?.[result.id] ?? renditionLabel(result.renditionRef, index),
					},
				]
			: [],
	);
	const scope = JSON.stringify([
		candidates,
		results.map((r) => r.comparison),
		initialIds,
	]);
	const selected = (
		ids: [string, string],
	): { clock: ComparisonClock | null; note?: string } => {
		const a = results.find((r) => r.id === ids[0]);
		const b = results.find((r) => r.id === ids[1]);
		const left = a?.comparison?.clock;
		const right = b?.comparison?.clock;
		const ab = b && a?.comparison?.pairs[b.id],
			ba = a && b?.comparison?.pairs[a.id];
		const pair = !!ids[1];
		if (
			!left ||
			!Number.isFinite(left.fps) ||
			left.fps <= 0 ||
			left.frameCount < 1 ||
			(pair &&
				(!ab?.sync ||
					!ba?.sync ||
					!right ||
					right.fps !== left.fps ||
					right.startSeconds !== left.startSeconds ||
					right.frameCount !== left.frameCount))
		) {
			return {
				clock: null,
				note:
					locale === "ja"
						? pair
							? "参照映像または時刻の一致を確認できないため、個別に再生します。"
							: "時刻情報がないため、個別に再生します。"
						: pair
							? "Source or timing could not be matched. Play each video separately."
							: "No measured clock. Play the video independently.",
			};
		}
		const clock = {
			kind: "frame" as const,
			fps: left.fps,
			startSeconds: left.startSeconds,
			max: left.frameCount - 1,
		};
		if (!pair) return { clock };
		if (!ab?.rank || !ba?.rank)
			return {
				clock,
				note:
					locale === "ja"
						? "同期再生のみ。採点条件または採点フレームが一致しません。"
						: "Synchronized playback only. Scoring conditions or samples differ.",
			};
		const delta = (a?.pooled.mean ?? NaN) - (b?.pooled.mean ?? NaN);
		return {
			clock,
			note: Number.isFinite(delta)
				? `${locale === "ja" ? "平均 VMAF" : "Mean VMAF"} A − B  ${delta.toFixed(2)}`
				: undefined,
		};
	};
	return (
		<MeasuredMediaComparison
			key={scope}
			candidates={candidates}
			clock={null}
			frameSelection={selected}
			metric="VMAF"
			initialIds={initialIds}
			unavailableReason={
				unavailableReason ??
				t(
					mode === "LIVE"
						? "qc.previewLiveUnavailable"
						: "qc.previewUnavailable",
				)
			}
			scoreAt={(id, frame) =>
				results
					.find((result) => result.id === id)
					?.frames.find((point) => point.frameNum === frame)?.vmaf
			}
			renderChart={({ selectedPosition, playbackFps, onPositionSelect }) => {
				const selection = {
					selectedFrame: selectedPosition,
					playbackFps,
					onFrameSelect: onPositionSelect,
				};
				return renderChart ? (
					renderChart(selection)
				) : (
					<FrameChart results={results} {...selection} />
				);
			}}
		/>
	);
}
