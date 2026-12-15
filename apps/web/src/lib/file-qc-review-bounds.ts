export const MAX_PROXY_BYTES = 4 * 1024 ** 3 + 256 * 1024 ** 2;
const sliceBytes = 4 * 1024 ** 2;

export function boundedReviewSlice(size: number, start: number, limit: number) {
	if (
		![size, start, limit].every(Number.isSafeInteger) ||
		size <= 0 ||
		size > MAX_PROXY_BYTES ||
		start < 0 ||
		start >= size ||
		limit < start
	)
		return null;
	return { start, end: Math.min(size - 1, limit, start + sliceBytes - 1) };
}

export function previewSlice(header: string | null, size: number) {
	if (header === null)
		return size <= sliceBytes ? boundedReviewSlice(size, 0, size - 1) : null;
	const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
	if (!match || (!match[1] && !match[2])) return null;
	const first = Number(match[1]),
		last = Number(match[2]);
	if (
		!Number.isSafeInteger(first) ||
		!Number.isSafeInteger(last) ||
		(!match[1] && last < 1)
	)
		return null;
	const start = match[1] ? first : Math.max(0, size - last);
	return boundedReviewSlice(
		size,
		start,
		match[1] && match[2] ? last : size - 1,
	);
}

export function channelWindow(durationMs: number, atMs: number) {
	if (
		!Number.isSafeInteger(durationMs) ||
		!Number.isSafeInteger(atMs) ||
		atMs < 0 ||
		atMs >= durationMs
	)
		return null;
	return {
		start: Math.max(0, atMs - 5000),
		end: Math.min(durationMs, atMs + 5000),
	};
}
