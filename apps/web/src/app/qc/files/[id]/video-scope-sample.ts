import type { VideoPosition } from "./review-video-transport";
import {
	analyzeScopes,
	type ScopeAnalysis,
	scopeSize,
} from "./video-scope-analysis";

export type ScopeSources = { input: string; output: string };
export type ScopeSample = ScopeAnalysis | "mismatch" | null;

// Match the transport's 2 ms readback tolerance after removing each
// presentation origin. Equal elapsed clocks only approximate frame alignment.
const tolerance = 0.002 + 1e-9;
function matches(video: HTMLVideoElement, url: string) {
	const expected = new URL(url, document.baseURI).href;
	return (
		video.src === expected &&
		video.currentSrc === expected &&
		!video.srcObject &&
		video.paused &&
		!video.seeking &&
		!video.ended &&
		!video.error &&
		video.readyState >= 2
	);
}

function read(video: HTMLVideoElement, width: number, height: number) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	if (!ctx) return null;
	ctx.drawImage(video, 0, 0, width, height);
	return ctx.getImageData(0, 0, width, height).data;
}

/** Only observe the existing preview elements. Never load, seek or play. */
export function observeScopes(
	a: HTMLVideoElement,
	b: HTMLVideoElement,
	sources: ScopeSources,
	position: VideoPosition,
	report: (value: ScopeSample) => void,
) {
	const { seconds, deltaMs, origins, status } = position;
	function aligned() {
		if (!origins) return false;
		const left = a.currentTime - origins.input;
		const right = b.currentTime - origins.output;
		return (
			(deltaMs === null || deltaMs === 0) &&
			Math.abs(left - right) <= tolerance &&
			Math.abs(left - seconds) <= tolerance &&
			Math.abs(right - seconds) <= tolerance
		);
	}
	const invalidate = () => report(null);
	const check = () => {
		if (!aligned() || !matches(a, sources.input) || !matches(b, sources.output))
			invalidate();
	};
	const events = [
		"play",
		"playing",
		"seeking",
		"error",
		"abort",
		"emptied",
		"loadstart",
		"resize",
		"waiting",
		"ended",
	];
	try {
		if (
			status !== "paused" ||
			a === b ||
			!matches(a, sources.input) ||
			!matches(b, sources.output)
		)
			return invalidate();
		if (!aligned()) return report("mismatch");
		const size = scopeSize(
			a.videoWidth,
			a.videoHeight,
			b.videoWidth,
			b.videoHeight,
		);
		if (!size) return invalidate();
		const { width, height } = size;
		const left = read(a, width, height);
		const right = left && read(b, width, height);
		if (!left || !right) return invalidate();
		const sample = analyzeScopes(left, right, width, height);
		if (!sample) return invalidate();
		report(sample);
	} catch {
		// Browser restrictions may prevent reading pixels. Never expose
		// media URLs or browser error details in the review surface.
		return invalidate();
	}
	// A source can be replaced before the browser dispatches emptied.
	const replaced = new MutationObserver(invalidate);
	for (const video of [a, b]) {
		replaced.observe(video, { attributes: true, attributeFilter: ["src"] });
		for (const event of events) video.addEventListener(event, invalidate);
		video.addEventListener("timeupdate", check);
	}
	return () => {
		replaced.disconnect();
		for (const video of [a, b]) {
			for (const event of events) video.removeEventListener(event, invalidate);
			video.removeEventListener("timeupdate", check);
		}
	};
}
