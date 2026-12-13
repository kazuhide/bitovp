/** The stored clock is in milliseconds from the presentation origin.
 * Each metric has its own timestamps. An absent observation has no value. */
export type FileQcAudioSeries = {
	track: number;
	streamIndex: number;
	durationMs: number | null;
	partial: boolean;
	loudness: {
		atMs: number;
		momentaryCentiLufs: number | null;
		shortTermCentiLufs: number | null;
		integratedCentiLufs: number | null;
	}[];
	phase: { atMs: number; correlationMilli: number }[];
};
