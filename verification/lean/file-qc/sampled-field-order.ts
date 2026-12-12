// Verification prototype for the normalized Lean SampledFieldOrder contract.
export const SAMPLED_MAX_WINDOW_MS = 2_000;
export const SAMPLED_MAX_FRAMES = 64;

export type SampledWindow = { startMs: number; endMs: number };
export type SampledTimeBase = { num: number; den: number };
export type SampledFieldOrder = "PROGRESSIVE" | "TFF" | "BFF";
export type SampledFrame = {
	pts: number | null;
	interlaced: boolean | null;
	topFieldFirst: boolean | null;
};
export type SampledFieldOrderInput = {
	window: SampledWindow;
	timeBase: SampledTimeBase;
	frames: readonly SampledFrame[];
};
export type SampledFrameObservation = {
	pts: number;
	fieldOrder: SampledFieldOrder | null;
};

function isNatural(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

export function isSampledWindow({ startMs, endMs }: SampledWindow): boolean {
	return (
		isNatural(startMs) &&
		isNatural(endMs) &&
		startMs < endMs &&
		endMs - startMs <= SAMPLED_MAX_WINDOW_MS
	);
}

function classifyFieldOrder({
	interlaced,
	topFieldFirst,
}: SampledFrame): SampledFieldOrder | null {
	if (interlaced === false) return "PROGRESSIVE";
	if (interlaced === true) {
		if (topFieldFirst === true) return "TFF";
		if (topFieldFirst === false) return "BFF";
	}
	return null;
}

export function evaluateSampledFieldOrder({
	window,
	timeBase,
	frames,
}: SampledFieldOrderInput) {
	if (
		!isSampledWindow(window) ||
		!isNatural(timeBase.num) ||
		timeBase.num === 0 ||
		!isNatural(timeBase.den) ||
		timeBase.den === 0 ||
		frames.length > SAMPLED_MAX_FRAMES
	) {
		return null;
	}
	const scale = BigInt(timeBase.num) * 1_000n;
	const denominator = BigInt(timeBase.den);
	const start = BigInt(window.startMs) * denominator;
	const end = BigInt(window.endMs) * denominator;
	const observations: SampledFrameObservation[] = [];
	for (const frame of frames) {
		if (frame.pts === null || !isNatural(frame.pts)) continue;
		const point = BigInt(frame.pts) * scale;
		if (start <= point && point < end) {
			observations.push({
				pts: frame.pts,
				fieldOrder: classifyFieldOrder(frame),
			});
		}
	}
	return { scope: "SAMPLED" as const, window, timeBase, observations };
}
