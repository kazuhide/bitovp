/** Closed over integers after native measurements. Do not round timestamps to ms. */
export type Time = { n: bigint; d: bigint };
export function ticks(value: number | bigint, num: number, den: number): Time {
	return { n: BigInt(value) * BigInt(num), d: BigInt(den) };
}
export const ms = (n: number) => ticks(n, 1, 1000);
export const delta = (a: Time, b: Time): Time => ({
	n: a.n * b.d - b.n * a.d,
	d: a.d * b.d,
});
export function compare(a: Time, b: Time) {
	const v = a.n * b.d - b.n * a.d;
	return v < 0n ? -1 : v > 0n ? 1 : 0;
}
export function fraction({ n, d }: Time) {
	let a = n < 0n ? -n : n,
		b = d;
	while (b !== 0n) {
		const r = a % b;
		a = b;
		b = r;
	}
	return `${String(n / a)}/${String(d / a)}`;
}

export type Regression = {
	n: number;
	sx: number;
	sxx: number;
	sy: number;
	syy: number;
	sxy: number;
	y0: number | null;
	yn: number | null;
	ya: number;
	adj: number;
	mono: number;
};
export function classifyEdge(r: Regression, pre: boolean, duration: Time) {
	const [n, sx, sxx, sy, syy, sxy] = [
		BigInt(r.n),
		BigInt(r.sx),
		BigInt(r.sxx),
		BigInt(r.sy),
		BigInt(r.syy),
		BigInt(r.sxy),
	];
	const vx = n * sxx - sx * sx,
		vy = n * syy - sy * sy,
		c = n * sxy - sx * sy;
	const outer = pre ? r.y0 : r.yn,
		near = pre ? r.yn : r.y0;
	if (n < 4n || vx <= 0n || outer === null || near === null)
		return "INSUFFICIENT_OBSERVATION";
	const total = outer - r.ya,
		edge = Math.abs(near - r.ya);
	if (total < 120) return "INSUFFICIENT_VARIATION";
	if (
		r.adj === 1 &&
		compare(duration, ms(120)) >= 0 &&
		near >= r.ya &&
		vy > 0n &&
		(pre ? c < 0n : c > 0n) &&
		100n * c * c >= 85n * vx * vy &&
		r.mono >= 800 &&
		100 * edge <= 25 * total
	)
		return "FADE";
	if (100 * edge >= 70 * total) return "STEP";
	return "AMBIGUOUS";
}

export type MeasurementState =
	| "INVALID_OR_INCOMPLETE"
	| "TRUNCATED_AT_CAP"
	| "COMPLETE";
export function measurement(
	invalid: boolean,
	dropped: number,
): MeasurementState {
	return invalid
		? "INVALID_OR_INCOMPLETE"
		: dropped > 0
			? "TRUNCATED_AT_CAP"
			: "COMPLETE";
}

/** Native ebur128 logs decimal milli-LUFS. Round the exact digits to even,
 * including negative half ties. The public meter keeps its original rounding. */
export function centiLufs(value: string | undefined) {
	const m = /^([+-]?)(\d{1,6})(?:\.(\d{1,3}))?$/u.exec(value ?? "");
	if (!m) return null;
	const magnitude = Number(m[2]) * 1000 + Number((m[3] ?? "").padEnd(3, "0"));
	const q = Math.floor(magnitude / 10);
	const units =
		q + Number(magnitude % 10 > 5 || (magnitude % 10 === 5 && q % 2 === 1));
	return units && m[1] === "-" ? -units : units;
}

/** Only compare native windows, before the public 1 Hz aggregation. */
export class ShortTerm {
	private max: number | null = null;
	private first = 0;
	private rows = 0;
	private invalid = false;
	private step: number;
	constructor(private readonly sr: number) {
		this.step = Math.floor(sr / 10);
	}
	invalidate() {
		this.invalid = true;
	}
	observe(row: number, value: number | null) {
		this.rows++;
		if (row !== this.rows || value === null || !Number.isSafeInteger(value)) {
			this.invalid = true;
			return;
		}
		if (
			row * this.step >= 3 * this.sr &&
			(this.max === null || value > this.max)
		) {
			this.first = row;
			this.max = value;
		}
	}
	finish(samples: number | null, receipt: number | null) {
		if (
			this.invalid ||
			this.step < 1 ||
			samples === null ||
			receipt !== this.rows ||
			this.rows !== Math.floor(samples / this.step)
		)
			return { status: "LOG_INCOMPLETE" } as const;
		if (samples < 3 * this.sr)
			return { status: "INSUFFICIENT_DURATION" } as const;
		if (this.max === null) return { status: "NO_FULL_WINDOW" } as const;
		return {
			status: "MEASURED",
			maxShortTermCentiLufs: this.max,
			firstMaxWindowIndex: this.first,
			windowEndSample: this.first * this.step,
			stepSamples: this.step,
		} as const;
	}
}
