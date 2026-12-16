import { type FileQcVideoTimeline, fileQcQuantizedClock } from "@bitovp/core";
import { createLineReader } from "./parser-lines";

export type { FileQcVideoTimeline } from "@bitovp/core";
export {
	compareFileQcVideoTimelines,
	fileQcVideoTimelineSchema,
} from "@bitovp/core";

// n, tb and pts come from FFmpeg stats_enc_pre for the passthrough video.
// The filter clock can have a different epoch from the original file.
const STATS_ROW = /^(\d{1,16}) (\d{1,10})\/(\d{1,10}) (-?\d{1,16})$/u;

export function createFileQcTimelineCapture(
	streamIndex: number,
	frameRate?: { num: number; den: number },
	shadow?: import("./shadow/compare").BoundaryClock,
) {
	let timeline: FileQcVideoTimeline | null = null;
	let grid: ReturnType<typeof fileQcQuantizedClock> = null;
	let invalid = false;
	let endedWithNewline = false;
	const reader = createLineReader(
		80,
		(line) => {
			if (invalid) return;
			const row = STATS_ROW.exec(line);
			const pts = Number(row?.[4]);
			const num = Number(row?.[2]);
			const den = Number(row?.[3]);
			if (
				Number(row?.[1]) !== (timeline?.frameCount ?? 0) ||
				!Number.isSafeInteger(pts) ||
				num < 1 ||
				den < 1
			) {
				invalid = true;
				return;
			}
			shadow?.frame(pts, num, den);
			if (!timeline) {
				timeline = {
					clock: "FILTER_PRESENTATION",
					streamIndex,
					timeBase: { num, den },
					frameCount: 1,
					firstPts: pts,
					lastPts: pts,
					cadenceTicks: null,
				};
				if (frameRate)
					grid = fileQcQuantizedClock(timeline.timeBase, frameRate);
				return;
			}
			const step = pts - timeline.lastPts;
			if (
				num !== timeline.timeBase.num ||
				den !== timeline.timeBase.den ||
				!Number.isSafeInteger(step) ||
				step <= 0
			) {
				invalid = true;
				return;
			}
			// A single departure from the rounded grid permanently disqualifies
			// this scan, even if a later frame compensates for the drift.
			if (
				grid &&
				BigInt(pts) - BigInt(timeline.firstPts) !==
					grid.ticksAt(timeline.frameCount)
			) {
				grid = null;
			}
			if (timeline.frameCount === 1) timeline.cadenceTicks = step;
			else if (timeline.cadenceTicks !== step) timeline.cadenceTicks = null;
			timeline.frameCount++;
			timeline.lastPts = pts;
		},
		() => {
			invalid = true;
		},
	);

	return {
		write(chunk: Uint8Array): void {
			if (invalid || chunk.length === 0) return;
			endedWithNewline = chunk[chunk.length - 1] === 10;
			reader.write(chunk);
		},
		finish(completed: boolean): FileQcVideoTimeline | null {
			if (!completed || !endedWithNewline || invalid || !timeline) return null;
			if (
				frameRate &&
				grid &&
				timeline.cadenceTicks === null &&
				BigInt(timeline.frameCount - 1) >= grid.cycle
			) {
				return {
					...timeline,
					quantizedCadence: {
						version: 1,
						frameRate,
						checkedFrames: timeline.frameCount,
					},
				};
			}
			return timeline;
		},
	};
}
