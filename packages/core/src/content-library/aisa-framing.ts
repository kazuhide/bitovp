import { projectSubjectBoxCrop } from "../content-editing/framing";
import type { NormalizedCropRect } from "../content-editing/schema";
import {
	aisaBoxRect,
	aisaRectContains,
	aisaSubjectSampleTime,
} from "./aisa-observation";
import { aisaAdvisoryState } from "./aisa-review";
import type { SceneAnalysisDocument } from "./analysis";

type AisaBox = [number, number, number, number];
export type AisaPreviewGeometry = { width: number; height: number };
export const aisaFramingAspects = ["16:9", "9:16", "1:1"] as const;
export type AisaFramingAspect = (typeof aisaFramingAspects)[number];

function enclosingBox(a: AisaBox, b: AisaBox): AisaBox {
	return [
		Math.min(a[0], b[0]),
		Math.min(a[1], b[1]),
		Math.max(a[2], b[2]),
		Math.max(a[3], b[3]),
	];
}

export type AisaFrameCandidate = {
	sceneId: string;
	sceneTitle: string;
	shotIndex: number;
	time: number;
	box: AisaBox;
	boxCount: number;
	advisory: "NO_FINDINGS" | "UNAVAILABLE";
};

export function suggestAisaFrames(
	document: SceneAnalysisDocument,
): AisaFrameCandidate[] {
	const ranked = document.scenes.flatMap((scene) => {
		if (
			scene.type !== "MAIN_CONTENT" &&
			scene.type !== "" &&
			scene.type !== "UNKNOWN"
		)
			return [];
		let best: (AisaFrameCandidate & { rank: number }) | undefined;
		scene.shots.forEach((shot, shotIndex) => {
			const advisory = aisaAdvisoryState(shot);
			if (advisory === "BLOCKED" || advisory === "REPORTED") return;
			const frames = new Map<number, { box: AisaBox; count: number }>();
			for (const observation of shot.mainSubjects) {
				const box = observation.box2d;
				if (!box) continue;
				const time = aisaSubjectSampleTime(
					shot.startInSeconds,
					shot.endInSeconds,
					observation.appearanceTimeInSeconds,
				);
				if (
					time === null ||
					time < scene.startInSeconds ||
					time >= scene.endInSeconds
				)
					continue;
				const group = frames.get(time);
				frames.set(time, {
					box: group ? enclosingBox(group.box, box) : box,
					count: (group?.count ?? 0) + 1,
				});
			}
			for (const [time, { box, count }] of frames) {
				const { x, y, w, h } = aisaBoxRect(box);
				const distance = Math.abs(x + w / 2 - 0.5) + Math.abs(y + h / 2 - 0.5);
				const sizeCost = Math.abs(w * h - 0.28);
				const tension = scene.content?.dynamics?.tension;
				const rank =
					(advisory === "NO_FINDINGS" ? 2 : 0) +
					(scene.sensitiveTopics.length === 0 ? 0.5 : 0) +
					(tension === "HIGH" ? 0.1 : 0) -
					distance -
					sizeCost;
				if (
					!best ||
					rank > best.rank ||
					(rank === best.rank && time < best.time)
				) {
					best = {
						sceneId: scene.id,
						sceneTitle: scene.title,
						time,
						shotIndex,
						box,
						boxCount: count,
						advisory,
						rank,
					};
				}
			}
		});
		return best ? [best] : [];
	});
	return ranked
		.sort((a, b) => b.rank - a.rank || a.time - b.time)
		.slice(0, 3)
		.map(({ rank: _rank, ...candidate }) => candidate);
}

const ASPECTS = { "16:9": [16, 9], "9:16": [9, 16], "1:1": [1, 1] } as const;
export function suggestAisaFrameCrop(
	candidate: AisaFrameCandidate,
	geometry: AisaPreviewGeometry,
	aspect: AisaFramingAspect,
	coordinateSpaceVerified: boolean,
) {
	if (coordinateSpaceVerified !== true)
		return {
			subjects: aisaBoxRect(candidate.box),
			crop: null,
			openRegion: null,
		};
	return projectAisaSampleCrop(candidate, geometry, aspect);
}

/** Illustrate the AISA sample at a given aspect without attesting source alignment. */
export function projectAisaSampleCrop(
	candidate: AisaFrameCandidate,
	geometry: AisaPreviewGeometry,
	aspect: AisaFramingAspect,
) {
	const [targetWidth, targetHeight] = ASPECTS[aspect];
	const crop = projectSubjectBoxCrop(
		{
			sourceWidth: geometry.width,
			sourceHeight: geometry.height,
			targetWidth,
			targetHeight,
		},
		candidate.box,
	);
	const subjects = aisaBoxRect(candidate.box);
	if (!crop || !aisaRectContains(crop, subjects))
		return { subjects, crop: null, openRegion: null };
	return { subjects, crop, openRegion: openMargin(crop, subjects) };
}

function openMargin(crop: NormalizedCropRect, subjects: NormalizedCropRect) {
	const lower = subjects.y + subjects.h;
	const right = subjects.x + subjects.w;
	// Choose the largest margin inside the proposed crop. These gaps describe
	// only the rectangles sampled at this frame, not all content on screen.
	const margins = [
		{ x: crop.x, y: crop.y, w: crop.w, h: subjects.y - crop.y },
		{ x: crop.x, y: lower, w: crop.w, h: crop.y + crop.h - lower },
		{ x: crop.x, y: crop.y, w: subjects.x - crop.x, h: crop.h },
		{ x: right, y: crop.y, w: crop.x + crop.w - right, h: crop.h },
	].filter((item) => item.w >= crop.w * 0.05 && item.h >= crop.h * 0.05);
	return margins.sort((a, b) => b.w * b.h - a.w * a.h)[0] ?? null;
}
