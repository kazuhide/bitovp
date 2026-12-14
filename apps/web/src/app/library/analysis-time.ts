/** Use the same millisecond clock for markers, review and playback. Seek using the original number. */
export function markerTime(seconds: number) {
	const milliseconds = Math.round(seconds * 1000);
	const parts = [
		Math.floor(milliseconds / 3_600_000),
		Math.floor(milliseconds / 60_000) % 60,
		Math.floor(milliseconds / 1000) % 60,
	];
	return `${parts.map((part) => String(part).padStart(2, "0")).join(":")}.${String(milliseconds % 1000).padStart(3, "0")}`;
}
