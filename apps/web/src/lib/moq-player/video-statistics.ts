import {
	createMoqContinuity,
	MOQ_FRAME_FRESH_MS,
	type MoqContinuity,
} from "./continuity";
import type { MoqSource } from "./types";

export type MoqVideoQuality = {
	name: string | null;
	width: number | null;
	height: number | null;
};
export type MoqVideoStatistics = {
	/** Local only. The history writer selects the individual stored metrics. */
	continuity?: MoqContinuity;
	renderingSource: "video" | "canvas" | null;
	fps: number | null;
	resolution: string | null;
	droppedFrames: number | null;
	bufferSeconds: number | null;
	bufferSource: "player" | "video" | null;
	startupMs: number | null;
	decodedFrames: number | null;
	presentedFrames: number | null;
	totalFrames: number | null;
	latencySeconds: number | null;
	currentQuality: MoqVideoQuality | null;
	availableQualities: MoqVideoQuality[] | null;
};
export const EMPTY_MOQ_VIDEO_STATISTICS: MoqVideoStatistics = Object.freeze({
	renderingSource: null,
	fps: null,
	resolution: null,
	droppedFrames: null,
	bufferSeconds: null,
	bufferSource: null,
	startupMs: null,
	decodedFrames: null,
	presentedFrames: null,
	totalFrames: null,
	latencySeconds: null,
	currentQuality: null,
	availableQualities: null,
});
const finite = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
function quality(video: HTMLVideoElement) {
	try {
		const value = video.getVideoPlaybackQuality?.();
		return {
			total: finite(value?.totalVideoFrames),
			dropped: finite(value?.droppedVideoFrames),
		};
	} catch {
		return { total: null, dropped: null };
	}
}
function videoBuffer(video: HTMLVideoElement): number | null {
	try {
		const time = finite(video.currentTime);
		if (time === null) return null;
		for (let i = 0; i < video.buffered.length; i++) {
			const start = finite(video.buffered.start(i));
			const end = finite(video.buffered.end(i));
			if (start !== null && end !== null && start <= time && time <= end)
				return end - time;
		}
	} catch {
		/* Unsupported or changing ranges remain unknown. */
	}
	return null;
}
type SourceMetrics = Pick<
	MoqSource,
	| "getLatency"
	| "getBufferLevel"
	| "getVideoQuality"
	| "getAvailableVideoQualities"
>;
function publicQuality(value: unknown): MoqVideoQuality | null {
	if (typeof value !== "object" || value === null) return null;
	const name = Reflect.get(value, "name");
	const width = finite(Reflect.get(value, "width"));
	const height = finite(Reflect.get(value, "height"));
	const safeName =
		typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,63}$/.test(name)
			? name
			: null;
	if (!safeName && !(width && height)) return null;
	return {
		name: safeName,
		width: width && height ? width : null,
		height: width && height ? height : null,
	};
}
/** No timers or React work per frame; the owner publishes snapshots once a second. */
export function createVideoStatistics(
	startedAt: number,
	source: () => SourceMetrics | undefined,
	now: () => number = () => performance.now(),
) {
	const continuity = createMoqContinuity();
	let video: HTMLVideoElement | null = null;
	let renderingSource: "video" | "canvas" = "video";
	let visualUpdates = 0;
	let presented: number | null = null;
	let firstFrame: number | null = null;
	let lastFrame: number | null = null;
	let previousFrames = 0;
	let previousTime = 0;
	let baseline: { at: number; count: number; kind: string } | null = null;
	function setVideo(
		value: HTMLVideoElement | null,
		rendering: "video" | "canvas" = "video",
	) {
		if (value === video && renderingSource === rendering) return;
		continuity.interrupt();
		video = value;
		renderingSource = rendering;
		visualUpdates = 0;
		presented = null;
		lastFrame = null;
		previousFrames = 0;
		previousTime = 0;
		baseline = null;
	}
	function frame(
		presentedFrames?: number,
		mediaTime?: number,
		observable = true,
	): boolean {
		if (!observable) continuity.interrupt();
		if (!video) return false;
		// Canvas callers have already verified a distinct readable image. Mirror
		// decoder/presentation counters are never the original source's counters.
		if (renderingSource === "canvas") {
			const at = finite(now());
			if (at === null || video.videoWidth <= 0 || video.videoHeight <= 0)
				return false;
			visualUpdates++;
			if (observable) continuity.frame("canvas", visualUpdates, at, Date.now());
			lastFrame = at;
			if (firstFrame !== null) return false;
			firstFrame = at;
			return true;
		}
		const explicit = finite(presentedFrames);
		const counters = quality(video);
		const rendered =
			counters.total !== null &&
			counters.dropped !== null &&
			counters.total >= counters.dropped
				? counters.total - counters.dropped
				: null;
		const count = explicit ?? rendered;
		const basis = explicit === null ? "rendered" : "presented";
		const time = finite(mediaTime ?? video.currentTime);
		if (count === null || time === null) {
			continuity.discard(basis, count);
			return false;
		}
		const at = finite(now());
		if (
			at !== null &&
			observable &&
			video.videoWidth > 0 &&
			video.videoHeight > 0
		) {
			continuity.frame(basis, count, at, Date.now(), time);
		} else continuity.discard(basis, count);
		const advanced =
			count > previousFrames &&
			(explicit !== null || firstFrame === null || time > previousTime);
		if (explicit !== null) presented = explicit;
		previousFrames = count;
		previousTime = time;
		if (!advanced || video.videoWidth <= 0 || video.videoHeight <= 0)
			return false;
		if (at === null) return false;
		lastFrame = at;
		if (firstFrame !== null) return false;
		firstFrame = at;
		return true;
	}
	function snapshot(): MoqVideoStatistics {
		if (!video) return { ...EMPTY_MOQ_VIDEO_STATISTICS };
		const at = finite(now());
		const counters = quality(video);
		const rendered =
			counters.total !== null &&
			counters.dropped !== null &&
			counters.total >= counters.dropped
				? counters.total - counters.dropped
				: null;
		const canvas = renderingSource === "canvas";
		const freshFrame =
			at !== null &&
			lastFrame !== null &&
			at >= lastFrame &&
			at - lastFrame < MOQ_FRAME_FRESH_MS;
		const counter = canvas ? visualUpdates : (presented ?? rendered);
		const kind = canvas
			? "canvas-images"
			: presented !== null
				? "presented"
				: "quality";
		let fps: number | null = null;
		if (at !== null && counter !== null) {
			if (
				baseline &&
				baseline.kind === kind &&
				at > baseline.at &&
				counter >= baseline.count
			)
				fps = finite(((counter - baseline.count) * 1000) / (at - baseline.at));
			baseline = { at, count: counter, kind };
		}
		if (canvas && !freshFrame) fps = null;
		let latency: number | null = null;
		let buffer: number | null = null;
		try {
			latency = finite(source()?.getLatency?.());
		} catch {
			/* No barcode evidence. */
		}
		try {
			buffer = finite(source()?.getBufferLevel?.());
		} catch {
			/* Use video ranges if observable. */
		}
		const fromPlayer = buffer !== null;
		if (!canvas) buffer ??= videoBuffer(video);
		const width = finite(video.videoWidth);
		const height = finite(video.videoHeight);
		let currentQuality: MoqVideoQuality | null = null;
		let availableQualities: MoqVideoQuality[] | null = null;
		let decoded: number | null = null;
		try {
			if (!canvas)
				decoded = finite(Reflect.get(video, "webkitDecodedFrameCount"));
		} catch {
			/* Unsupported getter. */
		}
		try {
			currentQuality = publicQuality(source()?.getVideoQuality?.());
		} catch {
			/* Unavailable. */
		}
		try {
			const available = source()?.getAvailableVideoQualities?.();
			if (Array.isArray(available))
				availableQualities = available
					.slice(0, 16)
					.map(publicQuality)
					.filter((value) => value !== null);
		} catch {
			/* Unavailable. */
		}
		return {
			renderingSource,
			fps,
			resolution: width && height ? `${width}×${height}` : null,
			droppedFrames: canvas ? null : counters.dropped,
			bufferSeconds: buffer,
			bufferSource: buffer === null ? null : fromPlayer ? "player" : "video",
			startupMs: firstFrame === null ? null : finite(firstFrame - startedAt),
			decodedFrames: decoded,
			presentedFrames: canvas ? null : presented,
			totalFrames: canvas ? null : counters.total,
			latencySeconds: freshFrame ? latency : null,
			currentQuality,
			availableQualities,
		};
	}
	return {
		setVideo,
		frame,
		snapshot,
		interruptContinuity: continuity.interrupt,
		continuity: () => continuity.snapshot(now(), Date.now()),
		lastFrameAt: () => lastFrame,
	};
}
