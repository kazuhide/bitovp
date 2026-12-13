type Reading = { atMs: number; value: number | null };

/** Call with the same metric and integer scale on both tracks.
 * Sharing a one-second display bucket does not imply equal sample times. */
export function reviewDelta(
	input: Reading | null,
	output: Reading | null,
): number | null {
	if (
		input?.value == null ||
		output?.value == null ||
		!Number.isSafeInteger(input.atMs) ||
		input.atMs < 0 ||
		input.atMs !== output.atMs ||
		!Number.isSafeInteger(input.value) ||
		!Number.isSafeInteger(output.value)
	)
		return null;
	const difference = output.value - input.value;
	if (!Number.isSafeInteger(difference)) return null;
	return difference === 0 ? 0 : difference;
}

type Extrema = { min: number; max: number };

/** The first signed PCM sample establishes both bounds for this column. */
export function includeSample(
	bin: Extrema | undefined,
	sample: number,
): Extrema {
	if (!bin) return { min: sample, max: sample };
	if (sample < bin.min) return { min: sample, max: bin.max };
	if (sample > bin.max) return { min: bin.min, max: sample };
	return bin;
}
