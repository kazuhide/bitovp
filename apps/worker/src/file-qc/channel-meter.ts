// An ebur128 FTPK row measures a 100 ms block, not a sample timestamp.
// Keep its end time and first maximum even when compressing the display.
const maxWindows = 144_000;
const quiet = -5000;
const width = 512;
const silence = Number.NEGATIVE_INFINITY;

type Peak = {
	peak: number;
	endMs: number | null;
	quietRun: number;
	longest: number;
	quietEndMs: number | null;
	bins: number[];
};
type Phase = { atMs: number; correlationMilli: number };
export type ReviewPhasePair = {
	stream: number;
	tag: string;
	left: number;
	right: number;
	sampleRate: number;
};
export type PairReadings = Pick<ReviewPhasePair, "left" | "right"> & {
	samples: Phase[];
};

/** Only known physical layouts can justify an L/R or surround pairing. */
export function surroundPairs(layout: string | undefined, count: number) {
	if ((layout === "5.1" || layout === "5.1(side)") && count === 6)
		return [
			[0, 1],
			[4, 5],
		] as const;
	if (layout === "7.1" && count === 8)
		return [
			[0, 1],
			[4, 5],
			[6, 7],
		] as const;
	if ((layout === "5.0" || layout === "5.0(side)") && count === 5)
		return [
			[0, 1],
			[3, 4],
		] as const;
	if (layout === "quad" && count === 4)
		return [
			[0, 1],
			[2, 3],
		] as const;
	return [];
}

function peakValues(message: string, previous: Peak[]) {
	const match = /\bFTPK:\s+(.+?)\s+dBFS\s+TPK:\s+(.+?)\s+dBFS$/u.exec(message);
	if (!match?.[1] || !match[2]) return;
	const values = match[1].split(/\s+/u);
	const cumulative = match[2].split(/\s+/u);
	if (
		!values.length ||
		values.length > 64 ||
		values.length !== cumulative.length
	)
		return;
	const parse = (v: string | undefined) =>
		v === "-inf"
			? silence
			: v && /^-?\d{1,3}\.\d$/u.test(v)
				? Math.round(Number(v) * 100)
				: Number.NaN;
	const peaks = values.map(parse);
	if (
		peaks.some(
			(peak, i) =>
				parse(cumulative[i]) !== Math.max(peak, previous[i]?.peak ?? silence),
		)
	)
		return;
	return peaks;
}

/** Optional operator evidence. Never affects a pass, a gate or a finding. */
export function channelMeter() {
	let valid = true,
		count = 0,
		first = 0,
		last = 0,
		stride = 1;
	let rows: Peak[] = [];
	// Bit masks across 100 ms blocks prevent a silent channel from producing
	// a spurious phase value. Only named pairs up to 7.1 have phase taps.
	let audible: Uint8Array | undefined;
	function observe(atMs: number, message: string) {
		if (!valid) return;
		const peaks = peakValues(message, rows);
		if (
			!peaks ||
			count >= maxWindows ||
			!Number.isSafeInteger(atMs) ||
			atMs < 98 ||
			(count &&
				(rows.length !== peaks.length ||
					Math.abs(atMs - last - 100) > 2 ||
					Math.abs(atMs - first - 100 * count) > 2))
		) {
			valid = false;
			return;
		}
		if (!count) {
			first = atMs;
			audible = new Uint8Array(maxWindows);
			rows = peaks.map(() => ({
				peak: silence,
				endMs: null,
				quietRun: 0,
				longest: 0,
				quietEndMs: null,
				bins: [],
			}));
		}
		if (count === width * stride) {
			for (const row of rows) {
				for (let i = 0; i < width / 2; i++)
					row.bins[i] = Math.max(
						row.bins[2 * i] ?? silence,
						row.bins[2 * i + 1] ?? silence,
					);
				row.bins.length = width / 2;
			}
			stride *= 2;
		}
		let active = 0;
		const bin = Math.floor(count / stride);
		for (const [channel, value] of peaks.entries()) {
			const row = rows[channel];
			if (!row) return;
			if (value > row.peak) {
				row.peak = value;
				row.endMs = atMs;
			}
			row.bins[bin] = Math.max(row.bins[bin] ?? silence, value);
			if (value > quiet) {
				row.quietRun = 0;
				if (channel < 8) active |= 1 << channel;
			} else if (++row.quietRun > row.longest) {
				row.longest = row.quietRun;
				row.quietEndMs = atMs;
			}
		}
		if (audible) audible[count] = active;
		count++;
		last = atMs;
	}
	function phase({ left, right, samples }: PairReadings) {
		const mask = (1 << left) | (1 << right);
		let total = 0,
			windows = 0,
			min = 1001,
			minMs = 0;
		for (const { atMs, correlationMilli } of samples) {
			const offset = atMs - (first - 100),
				start = Math.round(offset / 100);
			if (
				start < 0 ||
				Math.abs(offset - start * 100) > 2 ||
				start + 10 > count ||
				!audible?.subarray(start, start + 10).some((a) => (a & mask) === mask)
			)
				continue;
			windows++;
			total += correlationMilli;
			if (correlationMilli < min) {
				min = correlationMilli;
				minMs = atMs;
			}
		}
		return windows
			? [
					{
						left,
						right,
						windows,
						meanMilli: Math.round(total / windows),
						minimumMilli: min,
						minimumAtMs: minMs,
					},
				]
			: [];
	}
	function finish(receipt: {
		channels: number | undefined;
		windows: number | null;
		endMs: number | null;
		truePeakCentiDbTp: number | null;
		negativeInfinity: boolean;
		pairs: PairReadings[];
	}) {
		const highest = Math.max(...rows.map((r) => r.peak));
		if (
			!valid ||
			!count ||
			count !== receipt.windows ||
			!receipt.endMs ||
			last > receipt.endMs + 2 ||
			receipt.endMs - last > 102 ||
			receipt.channels !== rows.length ||
			(highest === silence
				? !receipt.negativeInfinity || receipt.truePeakCentiDbTp !== null
				: highest !== receipt.truePeakCentiDbTp)
		)
			return;
		return {
			firstEndMs: first,
			lastEndMs: last,
			windows: count,
			stride,
			channels: rows.map(({ peak, endMs, longest, quietEndMs, bins }) => ({
				peakCentiDbTp: peak === silence ? null : peak,
				peakEndMs: endMs,
				quietMs: longest * 100,
				quietEndMs,
				// Null inside a complete sequence denotes a negative-infinity reading.
				envelope: bins.map((v) => (v === silence ? null : v)),
			})),
			phase: receipt.pairs.flatMap(phase),
		};
	}
	return { observe, finish };
}

export type ChannelReviewEvidence = NonNullable<
	ReturnType<ReturnType<typeof channelMeter>["finish"]>
>;
