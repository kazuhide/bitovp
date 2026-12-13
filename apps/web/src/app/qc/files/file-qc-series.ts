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

/** The output report pins the intake. Multiple measured tracks require an explicit selection. */
export type FileQcAudioReference = {
	referenceQcJobId: string;
	tracks: { ordinal: number; stream: number }[];
	audio: FileQcAudioSeries | null;
};
