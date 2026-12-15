import { sampleCue } from "./burnin-analysis";
import {
	difference,
	inspect,
	type Moment,
	pairedSlots,
	type Sample,
} from "./burnin-inspect";
import { localReader } from "./burnin-ocr";
import { type Band, detectLines, type Grid } from "./burnin-pixels";
import type { SubtitleCue } from "./subtitle-parser";

export type LocalVideo = {
	url: string;
	sha256: string;
	side: "input" | "output";
};
export type LocalScope = {
	videos: LocalVideo[];
	timed: boolean;
	endMs: number;
};
export type Target = { at: number; cue?: SubtitleCue };
type Loaded = { source: LocalVideo; video: HTMLVideoElement; origin: number };
type Preview = {
	image: ImageData;
	x: number;
	y: number;
	width: number;
	height: number;
};

function waitVideo(
	video: HTMLVideoElement,
	event: "loadeddata" | "seeked",
	signal: AbortSignal,
	action: () => void,
) {
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			window.clearTimeout(deadline);
			video.removeEventListener(event, done);
			video.removeEventListener("error", fail);
			signal.removeEventListener("abort", fail);
		};
		const done = () => {
			cleanup();
			resolve();
		};
		const fail = () => {
			cleanup();
			reject(new Error("Video unavailable"));
		};
		const deadline = window.setTimeout(fail, 10000);
		video.addEventListener(event, done);
		video.addEventListener("error", fail);
		signal.addEventListener("abort", fail);
		try {
			action();
		} catch {
			fail();
		}
	});
}

// Use the PTS of the decoded frame, not currentTime (the seek request).
function decoded(source: LocalVideo, video: HTMLVideoElement) {
	if (
		video.error ||
		video.seeking ||
		!video.paused ||
		video.ended ||
		video.readyState < 2 ||
		video.srcObject ||
		video.currentSrc !== source.url ||
		video.src !== source.url
	)
		throw new Error("Invalid local frame");
	const frame = new VideoFrame(video);
	try {
		if (!Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0)
			throw new Error("Invalid frame PTS");
		return frame.timestamp / 1000;
	} finally {
		frame.close();
	}
}
async function load(
	source: LocalVideo,
	video: HTMLVideoElement,
	signal: AbortSignal,
): Promise<Loaded> {
	if (!source.url.startsWith("blob:") || typeof VideoFrame !== "function")
		throw new Error("Unsupported source");
	video.preload = "auto";
	video.muted = true;
	video.playsInline = true;
	await waitVideo(video, "loadeddata", signal, () => {
		video.src = source.url;
		video.load();
	});
	const origin = decoded(source, video);
	if (
		!video.videoWidth ||
		!video.videoHeight ||
		!Number.isFinite(video.duration) ||
		Math.abs(video.currentTime * 1000 - origin) > 2
	)
		throw new Error("Unknown origin");
	return { source, video, origin };
}

// videoWidth/videoHeight are display dimensions. Resample both sides to
// equal display width, preserving their own aspect ratio and letterboxing.
export function grids(
	sizes: { videoWidth: number; videoHeight: number }[],
	band: Band,
) {
	if (
		!sizes.length ||
		!sizes.every(
			(v) =>
				Number.isInteger(v.videoWidth) &&
				Number.isInteger(v.videoHeight) &&
				v.videoWidth > 0 &&
				v.videoHeight > 0,
		) ||
		!Number.isFinite(band.start) ||
		!Number.isFinite(band.end) ||
		band.start < 0 ||
		band.start >= band.end ||
		band.end > 1
	)
		return null;
	const width = Math.min(
		1920,
		...sizes.map((v) =>
			Math.min(v.videoWidth, Math.floor((1080 * v.videoWidth) / v.videoHeight)),
		),
	);
	if (width < 8) return null;
	const result = sizes.map((v) => {
		const height = Math.round((v.videoHeight * width) / v.videoWidth);
		return {
			width,
			height,
			top: Math.floor(height * band.start),
			bottom: Math.ceil(height * band.end),
			...(band.vertical ? { vertical: true } : {}),
		};
	});
	return result.every((g) => g.height >= 8 && g.height <= 1080) ? result : null;
}

function preview(
	canvas: HTMLCanvasElement,
	grid: Grid,
	sample: Sample,
	before?: Sample,
): Preview {
	const visible = sample.detection?.lines ?? [];
	// Include the previous line locations in the center crop so a gap outside
	// the surviving rows is still visible. Never copy previous pixels.
	const lines = visible.length
		? [...visible, ...(before?.detection?.lines ?? [])]
		: visible;
	const margin = Math.max(0, ...lines.map((l) => Math.min(l.width, l.height)));
	const x = lines.length
		? Math.max(0, Math.min(...lines.map((l) => l.x)) - margin)
		: 0;
	const y = lines.length
		? Math.max(grid.top, Math.min(...lines.map((l) => l.y)) - margin)
		: grid.top;
	const width =
		(lines.length
			? Math.min(
					grid.width,
					Math.max(...lines.map((l) => l.x + l.width)) + margin,
				)
			: grid.width) - x;
	const height =
		(lines.length
			? Math.min(
					grid.bottom,
					Math.max(...lines.map((l) => l.y + l.height)) + margin,
				)
			: grid.bottom) - y;
	const crop = document.createElement("canvas");
	const scale = Math.min(
		1,
		960 / width,
		(grid.vertical ? 448 : 224) / height,
		Math.sqrt(215040 / (width * height)),
	);
	crop.width = Math.max(1, Math.round(width * scale));
	crop.height = Math.max(1, Math.round(height * scale));
	const ctx = crop.getContext("2d");
	if (!ctx) throw new Error("No crop");
	ctx.drawImage(
		canvas,
		x,
		y - grid.top,
		width,
		height,
		0,
		0,
		crop.width,
		crop.height,
	);
	return {
		image: ctx.getImageData(0, 0, crop.width, crop.height),
		x,
		y,
		width,
		height,
	};
}

async function sampleSide(
	side: Loaded,
	grid: Grid,
	target: Target,
	endMs: number,
	signal: AbortSignal,
) {
	const { source, video, origin } = side;
	const span = target.cue
		? sampleCue({ ...target.cue, endMs })
		: {
				before: Math.max(0, target.at - 125),
				at: target.at,
				after: Math.min(endMs - 1, target.at + 125),
			};
	if (
		!span ||
		span.at !== target.at ||
		!Number.isSafeInteger(target.at) ||
		target.at < 0 ||
		target.at >= endMs ||
		(target.cue && origin > 2)
	)
		return null;
	const canvas = document.createElement("canvas");
	canvas.width = grid.width;
	canvas.height = grid.bottom - grid.top;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	if (!ctx) throw new Error("No canvas");
	async function capture(at: number): Promise<Sample | undefined> {
		signal.throwIfAborted();
		const requested = (at + origin) / 1000;
		if (requested >= video.duration) return;
		if (Math.abs(video.currentTime - requested) > 1e-6)
			await waitVideo(video, "seeked", signal, () => {
				video.currentTime = requested;
			});
		signal.throwIfAborted();
		if (video.ended) return;
		const ptsMs = decoded(source, video) - origin;
		if (
			Math.abs(video.currentTime - requested) > 0.002001 ||
			ptsMs < 0 ||
			ptsMs >= endMs ||
			ptsMs > at + 2 ||
			(target.cue && (ptsMs < target.cue.from || ptsMs >= target.cue.to))
		)
			return;
		if (!ctx) return;
		ctx.drawImage(video, 0, -grid.top, grid.width, grid.height);
		const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
		return { ptsMs, detection: detectLines(data, grid) };
	}
	const before = span.before < span.at ? await capture(span.before) : undefined;
	const center = await capture(span.at);
	if (!center) return null;
	const crop = preview(canvas, grid, center, before);
	const after = span.after > span.at ? await capture(span.after) : undefined;
	const moment: Moment = { before, center, after };
	return { moment, crop, grid };
}

async function scanTarget(
	scope: LocalScope,
	loaded: Loaded[],
	sizes: Grid[],
	target: Target,
	signal: AbortSignal,
	reader: ReturnType<typeof localReader> | null,
) {
	const captures = await Promise.all(
		loaded.map((side, i) => {
			const grid = sizes[i];
			if (!grid) throw new Error("Missing grid");
			return sampleSide(side, grid, target, scope.endMs, signal);
		}),
	);
	signal.throwIfAborted();
	const aligned = scope.timed && loaded.every((v) => v.origin <= 2);
	return {
		target,
		...measureLines(captures, aligned, reader, target.cue?.text),
	};
}

export function measureLines<Crop>(
	captures: ({ moment: Moment; grid: Grid; crop: Crop } | null)[],
	aligned: boolean,
	reader: ReturnType<typeof localReader> | null = null,
	text?: string,
) {
	const [a, b] = captures;
	const columns = pairedSlots(a, b);
	const count = Math.max(1, columns[0].length);
	function measure(index: number) {
		const observations = captures.map((c, i) => {
			const slots = columns[i];
			if (!c || !slots) return null;
			const metrics = inspect(c.moment, c.grid, index, slots);
			const original = slots[index]?.index;
			const line =
				original === undefined
					? undefined
					: c.moment.center.detection?.lines[original];
			if (reader && line) {
				try {
					metrics.reading = reader(line, text);
				} catch {
					/* OCR unavailable. */
				}
			}
			return { metrics, crop: c.crop };
		});
		const inputIndex = columns[0][index]?.index,
			outputIndex = columns[1][index]?.index;
		return {
			observations,
			comparison:
				a && b && inputIndex !== undefined && outputIndex !== undefined
					? difference(
							a.moment.center,
							b.moment.center,
							aligned,
							inputIndex,
							outputIndex,
						)
					: null,
		};
	}
	return {
		...measure(0),
		otherLines: Array.from({ length: count - 1 }, (_, i) => measure(i + 1)),
	};
}

export type Result = Awaited<ReturnType<typeof scanTarget>>;

// Separate paused decoders leave the operator's current playback undisturbed.
// Keep only one triplet of full-resolution masks and a bounded page of crops.
export const batchSize = 24;
export async function scanBurnin(
	scope: LocalScope,
	targets: Target[],
	band: Band,
	signal: AbortSignal,
	onResult: (result: Result) => void,
) {
	signal.throwIfAborted();
	if (
		!Number.isSafeInteger(scope.endMs) ||
		scope.endMs <= 0 ||
		scope.videos.length < 1 ||
		scope.videos.length > 2 ||
		targets.length > batchSize ||
		(!scope.timed && targets.some((t) => !!t.cue))
	)
		throw new Error("Invalid scope");
	const videos = scope.videos.map(() => document.createElement("video"));
	const session = new AbortController();
	const active = AbortSignal.any([signal, session.signal]);
	try {
		const loaded = await Promise.all(
			scope.videos.map((source, i) => {
				const video = videos[i];
				if (!video) throw new Error("Missing video");
				return load(source, video, active);
			}),
		);
		const sizes = grids(videos, band);
		if (!sizes) throw new Error("Invalid grid");
		let reader: ReturnType<typeof localReader> | null = null;
		try {
			reader = localReader();
		} catch {
			/* OCR is optional. Preserve image evidence. */
		}
		for (const target of targets) {
			const result = await scanTarget(
				scope,
				loaded,
				sizes,
				target,
				active,
				reader,
			);
			active.throwIfAborted();
			onResult(result);
		}
	} finally {
		session.abort();
		for (const video of videos) {
			video.removeAttribute("src");
			video.load();
		}
	}
}
