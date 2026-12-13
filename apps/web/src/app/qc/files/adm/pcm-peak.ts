export type PcmPeak = { sample: number; offset: number };

/** Feed every signed sample of one channel in order, starting at offset zero
 * in the selected window. Equal magnitudes retain the first sample and sign. */
export function includePeak(
	previous: PcmPeak | undefined,
	sample: number,
	offset: number,
): PcmPeak {
	if (previous && Math.abs(previous.sample) >= Math.abs(sample))
		return previous;
	return { sample, offset };
}
