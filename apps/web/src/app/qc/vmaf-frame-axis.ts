import type { VmafResultDetail } from "./vmaf-shared";

type SeriesClock = Pick<VmafResultDetail, "live" | "comparison">;

/**
 * Project Live samples onto a display-only frame grid, relative to each
 * report's common window. Keep original sample numbers for receipts, exports
 * and player seeks. A mixed overlay follows the VOD playback grid when known.
 */
export function frameAxis(results: readonly SeriesClock[]) {
	let vodFps = 0;
	let liveFps = 0;
	for (const result of results) {
		const fps = result.live?.fps ?? result.comparison?.clock?.fps;
		if (!fps || !Number.isFinite(fps) || fps <= 0) continue;
		if (result.live) liveFps = Math.max(liveFps, fps);
		else vodFps = Math.max(vodFps, fps);
	}
	const gridFps = vodFps || liveFps;
	return (result: SeriesClock, frameNum: number) => {
		const live = result.live;
		const timing = live?.captureSelection?.timing;
		if (
			!live ||
			!timing?.comparable ||
			timing.disjoint ||
			!timing.versionVerified ||
			timing.ptsStartSec === undefined ||
			timing.commonStartSec === undefined ||
			!Number.isFinite(live.fps) ||
			live.fps <= 0 ||
			!gridFps
		)
			return frameNum;
		const origin = timing.ptsStartSec + (timing.presentationShiftSec ?? 0);
		const relative = origin - timing.commonStartSec + frameNum / live.fps;
		const position = relative * gridFps;
		if (!Number.isFinite(position)) return frameNum;
		// Only snap whole-frame boundaries within ffprobe's timestamp precision.
		// Fractional coordinates keep samples from different frame rates distinct.
		const nearest = Math.round(position);
		return Math.abs(position - nearest) <= 0.000002 * gridFps
			? nearest || 0
			: Math.round(position * 1e6) / 1e6;
	};
}
