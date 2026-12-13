export type ReadingPolicy = {
	minMs: number;
	maxCps: number;
	maxLine: number;
	maxLines: number;
};

type ReadingMetrics = {
	durationMs: number;
	characters: number;
	longestLine: number;
	lines: number;
};

function bounded(
	value: number | null,
	low: number,
	high: number,
): value is number {
	return (
		value !== null &&
		Number.isSafeInteger(value) &&
		value >= low &&
		value <= high
	);
}

export function readingFlags(input: ReadingMetrics, policy: ReadingPolicy) {
	if (
		!input ||
		!policy ||
		!bounded(input.durationMs, 1, Number.MAX_SAFE_INTEGER) ||
		!bounded(input.characters, 0, 4096) ||
		!bounded(input.longestLine, 0, input.characters) ||
		!bounded(input.lines, 1, 4096) ||
		!bounded(policy.minMs, 1, 10_000) ||
		!bounded(policy.maxCps, 1, 100) ||
		!bounded(policy.maxLine, 1, 120) ||
		!bounded(policy.maxLines, 1, 10)
	)
		return null;
	return {
		short: input.durationMs < policy.minMs,
		fast:
			BigInt(input.characters * 1000) >
			BigInt(policy.maxCps) * BigInt(input.durationMs),
		wide: input.longestLine > policy.maxLine,
		tall: input.lines > policy.maxLines,
	};
}

type TrackClock = { startMs: number; durationMs: number | null };
const clockLimit = 1_000_000_000_000;

/** Positive offsets mean that audio starts or ends later than video. */
export function avDelta(video: TrackClock, audio: TrackClock) {
	if (
		!bounded(video?.startMs, -clockLimit, clockLimit) ||
		!bounded(audio?.startMs, -clockLimit, clockLimit)
	)
		return null;
	const startMs = audio.startMs - video.startMs;
	const endMs =
		bounded(video.durationMs, 1, clockLimit) &&
		bounded(audio.durationMs, 1, clockLimit)
			? audio.startMs + audio.durationMs - (video.startMs + video.durationMs)
			: null;
	return { startMs: startMs === 0 ? 0 : startMs, endMs };
}

/** Round the weighted 8-bit preview RGB value to the nearest code, ties up. */
export function previewLuma(r: number, g: number, b: number): number | null {
	if (!bounded(r, 0, 255) || !bounded(g, 0, 255) || !bounded(b, 0, 255))
		return null;
	return Math.floor((2126 * r + 7152 * g + 722 * b + 5000) / 10_000);
}
