// One second of signed PCM extrema per input channel, including the final
// fractional second. Bin reduction preserves both extrema and their signs.
// The fixed cap is shared by any duration, including a four-hour master.
const bins = 256;
export type WaveTap = {
	stream: number;
	tag: string;
	sampleRate: number;
	channels: number;
};
type Column = [number, number];

export function channelWave(tap: WaveTap) {
	const columns: Column[][] = Array.from({ length: tap.channels }, () => []);
	let invalid = false;
	let stride = 1,
		count = 0,
		fields = 0;
	let firstPts: number | undefined, instance: string | undefined;
	function frame(pointer: string, ordinal: number, pts: number) {
		instance ??= pointer;
		firstPts ??= pts;
		if (
			invalid ||
			pointer !== instance ||
			!Number.isSafeInteger(pts) ||
			pts < 0 ||
			count >= 14_400 ||
			count !== ordinal ||
			pts - firstPts !== count * tap.sampleRate ||
			fields !== (count ? 2 * tap.channels : 0)
		) {
			invalid = true;
			return;
		}
		if (count === bins * stride) {
			for (const row of columns) {
				for (let i = 0; i < bins / 2; i++) {
					const a = row[2 * i],
						b = row[2 * i + 1];
					if (!a || !b) {
						invalid = true;
						return;
					}
					row[i] = [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
				}
				row.length = bins / 2;
			}
			stride *= 2;
		}
		count++;
		fields = 0;
	}
	let lower = 0;
	function observe(pointer: string, message: string) {
		if (invalid) return;
		const match =
			/^lavfi\.astats\.([1-8])\.(Min|Max)_level=(-?\d{1,3}\.\d{6})$/u.exec(
				message,
			);
		const channel = Math.floor(fields / 2),
			row = columns[channel];
		const value = Number(match?.[3]);
		if (
			pointer !== instance ||
			!match ||
			!row ||
			Number(match[1]) !== channel + 1 ||
			match[2] !== (fields % 2 ? "Max" : "Min") ||
			!Number.isFinite(value) ||
			Math.abs(value) > 16
		) {
			invalid = true;
			return;
		}
		const n = Math.round(value * 1_000_000);
		if (fields % 2 === 0) lower = n;
		else {
			if (n < lower) {
				invalid = true;
				return;
			}
			const i = Math.floor((count - 1) / stride);
			const before = row[i];
			row[i] = before
				? [Math.min(before[0], lower), Math.max(before[1], n)]
				: [lower, n];
		}
		fields++;
	}
	function finish(samples: number | null | undefined, endMs: number | null) {
		if (
			invalid ||
			!samples ||
			!Number.isSafeInteger(samples) ||
			!endMs ||
			firstPts === undefined ||
			count !== Math.ceil(samples / tap.sampleRate) ||
			fields !== 2 * tap.channels ||
			Math.abs(
				Math.round(((firstPts + samples) * 1000) / tap.sampleRate) - endMs,
			) > 2
		)
			return;
		return {
			startMs: Math.round((firstPts * 1000) / tap.sampleRate),
			endMs,
			stepMs: stride * 1000,
			columns,
		};
	}
	return { frame, observe, finish };
}
export type ReviewWave = NonNullable<
	ReturnType<ReturnType<typeof channelWave>["finish"]>
>;
