/** Sample inside a single cue, never substitute a clamped frame at EOF. */
export function sampleCue({
	from,
	to,
	endMs,
}: {
	from: number;
	to: number;
	endMs: number;
}) {
	if (
		![from, to, endMs].every(Number.isSafeInteger) ||
		from < 0 ||
		to <= from ||
		to > endMs
	)
		return null;
	const at = from + Math.floor((to - from) / 2);
	const step = Math.min(125, Math.floor((to - from - 1) / 4));
	return { before: at - step, at, after: at + step };
}

type Pair = {
	widthA: number;
	heightA: number;
	widthB: number;
	heightB: number;
	matched: boolean;
	aligned: boolean;
	cropped: boolean;
};

/** The 12% band prioritizes visual review. Dimensions are CSS display-aspect
 * pixels on the same sampling grid. Never turn a failed match into zero. */
export function compareLine({
	widthA,
	heightA,
	widthB,
	heightB,
	matched,
	aligned,
	cropped,
}: Pair) {
	if (
		matched !== true ||
		aligned !== true ||
		cropped !== false ||
		![widthA, heightA, widthB, heightB].every(
			(n) => Number.isInteger(n) && n >= 1 && n <= 4096,
		)
	)
		return null;
	const observed = widthB * heightA;
	const expected = widthA * heightB;
	return {
		wider: 100 * observed > 112 * expected,
		narrower: 100 * observed < 88 * expected,
	};
}
