import { coversFileQcScene, type FileQcInterval } from "@bitovp/core";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import {
	fullPictureScan,
	intervalCounts,
	localTrack,
	videoIntervals,
	videoObservations,
} from "./pair-review-data";
import { intervalOf, reviewMetadata } from "./review-clock";
import { isLowLevelAudio } from "./review-label";

type Clip = { item: FileQcFindingItem; startMs: number; endMs: number };
export type ReviewScene = Clip & { related: Clip[]; silent: boolean };
function measured(item: FileQcFindingItem): Clip | null {
	if (
		item.ignoredByRegion ||
		item.streamIndex === null ||
		!Number.isSafeInteger(item.streamIndex) ||
		item.streamIndex < 0
	)
		return null;
	const r = intervalOf(item, Number.MAX_SAFE_INTEGER);
	return r &&
		Math.abs((item.startSec ?? 0) * 1000 - r.from) < 0.000001 &&
		Math.abs((item.endSec ?? 0) * 1000 - r.to) < 0.000001
		? { item, startMs: r.from, endMs: r.to }
		: null;
}

/** Group only a wholly contained freeze on the same track. Every finding
 * keeps its identity and review action. Audio remains independently reviewable. */
export function reviewScenes(items: FileQcFindingItem[]) {
	const rows: ReviewScene[] = [],
		freezes: ReviewScene[] = [],
		black = new Map<number, ReviewScene[]>(),
		silence: Clip[] = [];
	for (const item of items) {
		const time = measured(item);
		if (!time || time.item.streamIndex === null) continue;
		if (item.category === "AUDIO_DEFECT" && item.ruleId === "AUDIO_SILENCE") {
			if (!isLowLevelAudio(item)) silence.push(time);
			continue;
		}
		if (item.category !== "VIDEO_DEFECT") continue;
		const scene = { ...time, related: [], silent: false };
		if (item.ruleId === "VIDEO_BLACK") {
			rows.push(scene);
			const track = black.get(time.item.streamIndex) ?? [];
			track.push(scene);
			black.set(time.item.streamIndex, track);
		} else if (item.ruleId === "VIDEO_FREEZE") freezes.push(scene);
	}
	for (const still of freezes) {
		const matches = black
			.get(still.item.streamIndex ?? -1)
			?.filter((b) => coversFileQcScene(b, still));
		if (matches?.length === 1 && matches[0]) matches[0].related.push(still);
		else rows.push(still);
	}
	for (const row of rows)
		row.silent = silence.some(
			(s) => s.startMs < row.endMs && s.endMs > row.startMs,
		);
	return rows.sort(
		(a, b) =>
			Number(b.silent) - Number(a.silent) ||
			b.endMs - b.startMs - (a.endMs - a.startMs) ||
			a.startMs - b.startMs,
	);
}
export type Difference = FileQcInterval & { side: "A" | "B" };
// Exact symmetric difference of two interval unions. Overlapping or duplicate
// detections on a track never inflate the reported duration.
export function differentRanges(
	a: readonly FileQcInterval[],
	b: readonly FileQcInterval[],
): Difference[] {
	const steps = new Map<number, [number, number]>();
	function step(at: number, side: 0 | 1, by: number) {
		const state = steps.get(at) ?? [0, 0];
		state[side] += by;
		steps.set(at, state);
	}
	for (const [track, side] of [
		[a, 0],
		[b, 1],
	] as const)
		for (const { startMs, endMs } of track) {
			step(startMs, side, 1);
			step(endMs, side, -1);
		}
	let x = 0,
		y = 0,
		startMs = 0;
	const out: Difference[] = [];
	for (const [endMs, [left, right]] of Array.from(steps).sort(
		([a], [b]) => a - b,
	)) {
		if (x > 0 !== y > 0) {
			const side = x > 0 ? "A" : "B";
			const last = out.at(-1);
			if (last && last.side === side && last.endMs === startMs)
				last.endMs = endMs;
			else out.push({ startMs, endMs, side });
		}
		x += left;
		y += right;
		startMs = endMs;
	}
	return out;
}

function observedScenes(job: FileQcDetail) {
	if (!fullPictureScan(job)) return null;
	const [black, freeze] = intervalCounts(job);
	if (typeof black !== "number" || typeof freeze !== "number") return null;
	const track = localTrack(job, reviewMetadata(job).durationMs);
	const intervals = videoIntervals(job);
	const clock = videoObservations(job);
	if (
		!track ||
		track.index == null ||
		!intervals ||
		track.index !== intervals.stream ||
		!clock ||
		[...intervals.black, ...intervals.freeze].some((r) => r.endMs > track.endMs)
	)
		return null;
	return { intervals, clock, end: track.endMs };
}
export function pictureDifferences(input: FileQcDetail, output: FileQcDetail) {
	const a = observedScenes(input),
		b = observedScenes(output);
	if (
		!a ||
		!b ||
		a.clock.frameCount !== b.clock.frameCount ||
		Math.abs(a.end - b.end) > 50
	)
		return null;
	return (["black", "freeze"] as const)
		.flatMap((kind) =>
			differentRanges(a.intervals[kind], b.intervals[kind]).map((r) => ({
				...r,
				kind,
			})),
		)
		.sort((x, y) =>
			x.side === y.side ? x.startMs - y.startMs : x.side === "B" ? -1 : 1,
		);
}
