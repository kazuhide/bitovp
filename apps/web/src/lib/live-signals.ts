/**
 * In the provider heartbeat incomingBitrate is measured in bytes/s. Keep
 * nominal bitrate (bits/s) and stored receipt values out of this conversion.
 */
export function incomingRateMbps(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value / 125_000
		: null;
}

/** Output points only describe HLS updates visible to the encoder. */
export function timelineLanes(outputObservable: boolean) {
	return outputObservable
		? (["ingest", "encoder", "output"] as const)
		: (["ingest", "encoder"] as const);
}
