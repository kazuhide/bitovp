/** Hundredths of a LU or dB. Estimate the largest constant gain below
 * both limits. It does not simulate level-dependent gating or encoding. */
export type GainInput = {
	integrated: number | null;
	peak: number | null;
	target: number;
	maximum: number;
};
export function projectGain({ integrated, peak, target, maximum }: GainInput) {
	if (
		integrated === null ||
		peak === null ||
		integrated <= -7000 ||
		![integrated, peak, target, maximum].every(
			(x) => Number.isSafeInteger(x) && Math.abs(x) <= 100_000,
		)
	)
		return null;
	const gain = Math.min(target - integrated, maximum - peak);
	return { gain, integrated: integrated + gain, peak: peak + gain };
}
