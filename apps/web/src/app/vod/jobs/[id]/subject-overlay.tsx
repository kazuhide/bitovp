"use client";

import type { SceneAnalysisDocument } from "@bitovp/core";
import { aisaBoxRect, aisaSubjectSampleTime } from "@bitovp/core/aisa-insights";
import { useEffect, useMemo, useState } from "react";

/** The rendered frame excludes letterboxing. Unknown geometry never guesses. */
export function fittedVideoFrame(
	width: number,
	height: number,
	videoWidth: number,
	videoHeight: number,
	fit = "contain",
) {
	if (
		![width, height, videoWidth, videoHeight].every(
			(value) => Number.isFinite(value) && value > 0,
		)
	)
		return null;
	if (fit === "fill") return { left: 0, top: 0, width, height };
	const contain = Math.min(width / videoWidth, height / videoHeight);
	const scale =
		fit === "cover"
			? Math.max(width / videoWidth, height / videoHeight)
			: fit === "none"
				? 1
				: fit === "scale-down"
					? Math.min(1, contain)
					: contain;
	const frameWidth = videoWidth * scale;
	const frameHeight = videoHeight * scale;
	return {
		left: (width - frameWidth) / 2,
		top: (height - frameHeight) / 2,
		width: frameWidth,
		height: frameHeight,
	};
}

type Shot = SceneAnalysisDocument["scenes"][number]["shots"][number];

function findShot(
	analysis: SceneAnalysisDocument,
	time: number,
): Shot | undefined {
	const contains = (item: { startInSeconds: number; endInSeconds: number }) =>
		time >= item.startInSeconds && time < item.endInSeconds;
	const activeScene = analysis.scenes.find(contains);
	const activeShot = activeScene?.shots.find(contains);
	if (activeShot) return activeShot;

	// A shot may start or end outside its owning scene. Preserve the shot clock.
	for (const scene of analysis.scenes) {
		const shot = scene.shots.find(contains);
		if (shot) return shot;
	}
}

/** Rectangles in one group share the same observed instant. */
export function SubjectOverlay({
	host,
	analysis,
	time,
	showRectangles = false,
}: {
	host: HTMLDivElement | null;
	analysis: SceneAnalysisDocument;
	time: number | null;
	showRectangles?: boolean;
}) {
	const [frame, setFrame] = useState<ReturnType<typeof fittedVideoFrame>>(null);
	useEffect(() => {
		if (!host) return;
		let video: HTMLVideoElement | null = null;
		const measure = () => {
			if (!video) {
				setFrame(null);
				return;
			}
			const style = getComputedStyle(video);
			// Both shipped players center their video. Do not silently misplace
			// coordinates if a future skin changes to another object-position.
			if (
				style.objectPosition &&
				!["50% 50%", "center center", "center"].includes(style.objectPosition)
			) {
				setFrame(null);
				return;
			}
			const area = fittedVideoFrame(
				video.clientWidth,
				video.clientHeight,
				video.videoWidth,
				video.videoHeight,
				style.objectFit || "contain",
			);
			if (!area) {
				setFrame(null);
				return;
			}
			const bounds = video.getBoundingClientRect();
			const origin = host.getBoundingClientRect();
			setFrame({
				...area,
				left: area.left + bounds.left - origin.left + video.clientLeft,
				top: area.top + bounds.top - origin.top + video.clientTop,
			});
		};
		const resize =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		const discover = () => {
			const next = host.querySelector("video");
			if (next !== video) {
				if (video) {
					resize?.unobserve(video);
					video.removeEventListener("loadedmetadata", measure);
					video.removeEventListener("resize", measure);
				}
				video = next;
				if (video) {
					resize?.observe(video);
					video.addEventListener("loadedmetadata", measure);
					video.addEventListener("resize", measure);
				}
			}
			measure();
		};
		const mutation = new MutationObserver(discover);
		mutation.observe(host, { childList: true, subtree: true });
		resize?.observe(host);
		window.addEventListener("resize", measure);
		discover();
		return () => {
			mutation.disconnect();
			resize?.disconnect();
			window.removeEventListener("resize", measure);
			video?.removeEventListener("loadedmetadata", measure);
			video?.removeEventListener("resize", measure);
		};
	}, [host]);
	const shot = time === null ? undefined : findShot(analysis, time);
	const observations = useMemo(
		() =>
			shot?.mainSubjects.map((subject) => ({
				subject,
				sampleTime:
					showRectangles && subject.box2d
						? aisaSubjectSampleTime(
								shot.startInSeconds,
								shot.endInSeconds,
								subject.appearanceTimeInSeconds,
							)
						: null,
			})) ?? [],
		[shot, showRectangles],
	);
	if (!frame || time === null || !observations.length) return null;
	let latestSampleTime = Number.NEGATIVE_INFINITY;
	for (const { sampleTime } of observations) {
		if (sampleTime !== null && sampleTime <= time) {
			latestSampleTime = Math.max(latestSampleTime, sampleTime);
		}
	}
	return (
		<div className="pointer-events-none absolute inset-0 overflow-hidden">
			<div
				className="absolute overflow-hidden"
				style={frame}
				data-testid="subject-frame"
			>
				{observations.map(({ subject, sampleTime }, index) => {
					const key = `${subject.appearanceTimeInSeconds}-${index}`;
					if (showRectangles && subject.box2d) {
						if (sampleTime !== latestSampleTime) return null;
						const rect = aisaBoxRect(subject.box2d);
						return (
							<span
								key={key}
								title={subject.description}
								className="absolute text-xs text-zinc-100 ring-2 ring-emerald-300 ring-inset"
								style={{
									left: `${(rect.x * 100).toFixed(1)}%`,
									top: `${(rect.y * 100).toFixed(1)}%`,
									width: `${(rect.w * 100).toFixed(1)}%`,
									height: `${(rect.h * 100).toFixed(1)}%`,
								}}
							>
								<span className="absolute top-0 left-0 max-w-40 truncate rounded-br bg-zinc-950/90 px-1">
									{subject.classification}
								</span>
							</span>
						);
					}
					return (
						<span
							key={key}
							title={subject.description}
							className="absolute text-xs text-zinc-100"
							style={{
								left: `${subject.centerX}%`,
								top: `${subject.centerY}%`,
							}}
						>
							<span className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-emerald-300 bg-emerald-950/70" />
							<span className="absolute top-2 max-w-40 -translate-x-1/2 truncate rounded bg-zinc-950/90 px-1 py-0.5">
								{subject.classification}
							</span>
						</span>
					);
				})}
			</div>
		</div>
	);
}
