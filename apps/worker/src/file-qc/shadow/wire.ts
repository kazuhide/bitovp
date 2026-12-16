import type { Span } from "./compare";
import { classifyEdge, compare, type Time, ticks } from "./math";

export type Detector = "VIDEOQC" | "AUDIOQC";
export type TrackSpec = {
	detector: Detector;
	streamIndex: number;
	tag: string;
	channels?: number;
	layout?: string;
	channelConflict?: boolean;
	sr?: number;
};
type Raw = Record<string, string>;
export const MAX_EVENTS = 3200;
function valid(ok: unknown): asserts ok {
	if (!ok) throw new Error("invalid shadow record");
}
function token(f: Raw, k: string, pattern: RegExp) {
	const value = f[k];
	valid(value !== undefined && pattern.test(value));
	return value;
}
function number(f: Raw, k: string, lo = 0, hi = Number.MAX_SAFE_INTEGER) {
	const v = Number(token(f, k, /^-?\d{1,16}$/u));
	valid(Number.isSafeInteger(v) && lo <= v && v <= hi);
	return v;
}
function pts(f: Raw, k: string) {
	const value = BigInt(token(f, k, /^-?\d{1,19}$/u));
	valid(value > -(1n << 63n) && value < 1n << 63n);
	return value;
}
function clock(f: Raw) {
	const match = /^([1-9]\d{0,9})\/([1-9]\d{0,9})$/u.exec(f.tb ?? "");
	valid(
		match && Number(match[1]) <= 2147483647 && Number(match[2]) <= 2147483647,
	);
	return { num: Number(match[1]), den: Number(match[2]) };
}
function fields(parts: string[]) {
	const result: Raw = Object.create(null);
	for (const part of parts) {
		const m = /^([a-z][a-z_0-9]{0,35})=([a-zA-Z0-9_+./():-]{1,64})$/u.exec(
			part,
		);
		valid(m?.[1] && m[2] && result[m[1]] === undefined);
		result[m[1]] = m[2];
	}
	return result;
}
function config(f: Raw) {
	token(f, "cfg", /^[0-9a-f]{8}$/u);
	token(f, "range", /^(?:jpeg|mpeg|mpeg_inferred)$/u);
	token(
		f,
		"trc",
		/^(?:bt709|smpte170m|bt470m|bt470bg|smpte240m|iec61966-2-1|bt2020-10|smpte2084|arib-std-b67|sdr_inferred)$/u,
	);
	valid(
		number(f, "inferred", 0, 1) ===
			Number(f.range === "mpeg_inferred" || f.trc === "sdr_inferred"),
	);
}
function edge(f: Raw, init: Raw, side: "pre" | "post", video: boolean) {
	const get = (key: string, lo?: number, hi?: number) =>
		number(f, `${side}_${key}`, lo, hi);
	const n = get("n", 0, 512);
	const limit = video ? 1000 : 12000;
	const r = {
		n,
		sx: get("sx", -102400000, 102400000),
		sxx: get("sxx", 0, 20480000000000),
		sy: get("sy", 0, n * limit),
		syy: get("syy", 0, n * limit * limit),
		sxy: get("sxy", -1228800000000, 1228800000000),
		y0: !n && f[`${side}_y0`] === "na" ? null : get("y0", 0, limit),
		yn: !n && f[`${side}_yn`] === "na" ? null : get("yn", 0, limit),
		ya: get("ya", 0, limit),
		adj: get("adj", 0, 1),
		mono: get("mono", 0, 1000),
	};
	const x = BigInt(n) * BigInt(r.sxx) - BigInt(r.sx) ** 2n,
		y = BigInt(n) * BigInt(r.syy) - BigInt(r.sy) ** 2n;
	valid(
		x >= 0n &&
			y >= 0n &&
			(BigInt(n) * BigInt(r.sxy) - BigInt(r.sx) * BigInt(r.sy)) ** 2n <= x * y,
	);
	const us = get("dur_us", 0, 2000000);
	let duration: Time;
	if (video) {
		const tb = clock(init);
		token(f, `${side}_u`, /^(?:idx|raw|ctr)$/u);
		get("s", 1);
		get("det", 0, 1);
		// Older sample rows only carry microseconds. A rounded 120 ms value
		// cannot attest the edge threshold. The native filter supplies raw ticks.
		if (f[`${side}_ticks`] !== undefined)
			duration = ticks(get("ticks"), tb.num, tb.den);
		else {
			valid(us !== 120000);
			duration = ticks(us, 1, 1000000);
		}
	} else {
		get("ya_inf", 0, 1);
		duration = ticks(
			Math.max(n - 1, 0) * number(init, "hop", 1),
			1,
			number(init, "sr", 1),
		);
	}
	valid(
		(duration.n * 1000000n - BigInt(us) * duration.d) ** 2n <= duration.d ** 2n,
	);
	return classifyEdge(r, side === "pre", duration);
}

export class WireTrack {
	pointer: string | null = null;
	init: Raw | null = null;
	done: Raw | null = null;
	cfg = "";
	inferred = false;
	color: Raw | null = null;
	blackFrames = 0;
	changes = 0;
	seen = 0;
	reason: string | null = null;
	first: bigint | null = null;
	last: bigint | null = null;
	origin: bigint | null = null;
	samples: number | null = null;
	cDropped = 0;
	events: object[] = [];
	spans: Span[] = [];
	constructor(readonly spec: TrackSpec) {}
	fail(reason: string) {
		this.reason ??= reason;
	}
	get video() {
		return this.spec.detector === "VIDEOQC";
	}
	observe(pointer: string, message: string) {
		if (this.reason) return;
		try {
			valid(!this.done && message.length < 1024);
			this.pointer ??= pointer;
			valid(this.pointer === pointer);
			const [kind, ...parts] = message.split(" ");
			const prefix = this.video ? "vqc_" : "aqc_";
			valid(kind?.startsWith(prefix));
			const f = fields(parts);
			if (kind === `${prefix}init` || kind === `${prefix}done`) {
				valid(
					number(f, "ver") === 1 &&
						number(f, "stream") === this.spec.streamIndex,
				);
				if (kind === `${prefix}done` && f.ok === "0") {
					this.done = f;
					this.fail(token(f, "reason", /^[a-z_0-9]{1,40}$/u));
					return;
				}
				if (kind === `${prefix}init`) {
					valid(!this.init);
					this.cfg = token(f, "cfg", /^[0-9a-f]{8}$/u);
					if (this.video) {
						clock(f);
						config(f);
						this.inferred = f.inferred === "1";
						this.color = {
							range: f.range ?? "",
							trc: f.trc ?? "",
							inferred: f.inferred ?? "",
						};
						number(f, "w", 1);
						number(f, "h", 1);
						valid(f.depth === "8" || f.depth === "10");
					} else {
						valid(
							number(f, "ch", 1, 64) === this.spec.channels &&
								number(f, "sr", 1) === this.spec.sr,
						);
						valid(
							f.layout && f.layout === this.spec.layout?.replaceAll(" ", "_"),
						);
						valid(
							number(f, "fft", 16, 4096) === 2 * number(f, "hop", 8, 2048) &&
								number(f, "low_min_ms") === 2000,
						);
					}
					this.init = f;
				} else if (this.spec.channelConflict) this.fail("unknown_layout");
				else this.complete(f);
				return;
			}
			const init = this.init;
			valid(init);
			if (kind === "vqc_color_cfg") {
				valid(number(f, "seq") === this.changes++ && f.tb === init.tb);
				config(f);
				this.cfg = token(f, "cfg", /^[0-9a-f]{8}$/u);
				this.inferred = f.inferred === "1";
				this.color = {
					range: f.range ?? "",
					trc: f.trc ?? "",
					inferred: f.inferred ?? "",
				};
				const at = pts(f, "at_pts");
				valid(this.last === null || at >= this.last);
				this.last = at;
				return;
			}
			const seq = number(f, "seq");
			valid(seq === this.seen && seq < MAX_EVENTS);
			const missingFeatures: string[] = [];
			let span: Span | undefined;
			const event: Record<string, unknown> = { ...f, kind, missingFeatures };
			if (this.video) {
				valid(kind === "vqc_black" && f.cfg === this.cfg && f.tb === init.tb);
				const start = pts(f, "start_pts"),
					end = pts(f, "end_pts");
				valid(start < end && (this.last === null || start >= this.last));
				this.first ??= start;
				this.last = end;
				const tb = clock(init);
				span = {
					id: seq,
					start: ticks(start, tb.num, tb.den),
					end: ticks(end, tb.num, tb.den),
				};
				token(f, "close", /^(?:frame|padding|color_change)$/u);
				this.blackFrames += number(f, "frames", 1);
				event.color = this.color;
				for (const k of ["sub_ppm", "legal_ppm", "near_ppm"])
					number(f, k, 0, 1000000);
				number(f, "ent_milli", 0, 6000);
				for (const k of ["bc_milli", "gdiff_milli"]) {
					if (f[k] === "na") missingFeatures.push(k);
					else number(f, k, 0, 1000);
				}
				if (this.inferred) missingFeatures.push("COLOR_METADATA_INFERRED");
			} else {
				const sr = number(init, "sr", 1);
				valid(number(f, "sr") === sr);
				const start = number(f, "start_s"),
					end = number(f, "end_s");
				token(f, "close", /^(?:frame|eof)$/u);
				this.origin ??= pts(f, "origin_pts");
				valid(this.origin === pts(f, "origin_pts") && start < end);
				if (this.last === null || BigInt(end) > this.last)
					this.last = BigInt(end);
				const length = end - start,
					zero = number(f, "zero_s", 0, length);
				const db = (key: string) => {
					const isNegInf = f[key] === "-inf";
					event[key] = isNegInf ? null : number(f, key, -1000000, 1000000);
					event[key === "rms_in" ? "isNegInf" : `${key}IsNegInf`] = isNegInf;
				};
				if (kind === "aqc_ch_drop") {
					const count = number(f, "win_cnt", 1);
					valid(
						length === (count - 1) * Math.floor(sr / 10) + Math.floor(sr / 5) &&
							length >= 2 * sr,
					);
					number(f, "ch", 0, number(init, "ch") - 1);
					token(f, "role", /^[A-Z]{2,3}$/u);
					token(f, "ref_role", /^[A-Z_]{2,5}$/u);
					db("rms_ch");
					db("rms_ref");
				} else {
					const muted = zero + number(f, "sub_s", 0, length);
					valid(muted <= length);
					if (kind === "aqc_low") {
						const hop = number(init, "hop", 1);
						valid(
							start % hop === 0 &&
								length === number(f, "hops", 1) * hop &&
								length >= 2 * sr,
						);
						span = {
							id: seq,
							start: ticks(this.origin + BigInt(start), 1, sr),
							end: ticks(this.origin + BigInt(end), 1, sr),
						};
						if (token(f, "floor_st", /^(?:ok|warmup)$/u) === "warmup")
							missingFeatures.push("MCRA_WARMUP");
						db("rms_in");
						for (const k of ["floor_pre", "floor_in"]) {
							if (f[k] === "na") missingFeatures.push(k);
							else db(k);
						}
						token(f, "hum", /^(?:50hz|60hz|both_50_60|none|na)$/u);
					} else {
						valid(kind === "aqc_mute" && length * 20 >= sr && muted === length);
						if (f.pre_rms === "na") missingFeatures.push("pre_rms");
						else db("pre_rms");
						number(f, "step_drop", 0, 1);
						number(f, "ar_clamped", 0, 1);
						if (f.ar_st === "degenerate" && f.ar_spike === "na")
							missingFeatures.push("ar_spike");
						else {
							valid(f.ar_st === "ok");
							number(f, "ar_spike", 0, 999999);
						}
					}
				}
			}
			if (this.video || kind === "aqc_low") {
				event.preClass = edge(f, init, "pre", this.video);
				event.postClass = edge(f, init, "post", this.video);
			}
			this.seen++;
			if (span) this.spans.push(span);
			this.events.push(event);
		} catch {
			this.fail("invalid_record");
		}
	}
	private complete(f: Raw) {
		const init = this.init;
		valid(
			init &&
				f.ok === "1" &&
				f.reason === "none" &&
				f.cfg === this.cfg &&
				number(f, "clock_anom") === 0 &&
				number(f, "emitted") === this.seen,
		);
		this.cDropped = number(f, "c_dropped");
		valid(!this.cDropped || this.seen === MAX_EVENTS);
		if (this.video) {
			const first = pts(f, "first_pts"),
				last = pts(f, "end_pts");
			valid(
				f.tb === init.tb &&
					last > first &&
					number(f, "color_chg") === this.changes,
			);
			valid(
				(this.first === null || first <= this.first) &&
					(this.last === null || last >= this.last),
			);
			valid(number(f, "frames", 1) >= this.blackFrames);
		} else {
			const origin = pts(f, "origin_pts"),
				samples = number(f, "samples", 1);
			valid(
				f.sr === init.sr &&
					number(f, "nonfinite") === 0 &&
					(this.origin === null || origin === this.origin),
			);
			valid(
				pts(f, "end_pts") === origin + BigInt(samples) &&
					(this.last === null || this.last <= BigInt(samples)),
			);
			number(f, "total_zero_s", 0, samples);
			this.samples = samples;
		}
		this.done = f;
	}
	videoMatches(
		timeline: {
			frameCount: number;
			timeBase: { num: number; den: number };
			firstPts: number;
		} | null,
		end: Time | null,
	) {
		if (!this.done || !this.init || !timeline || !end) return false;
		const { num, den } = clock(this.init),
			tb = timeline.timeBase;
		return (
			number(this.done, "frames") === timeline.frameCount &&
			compare(
				ticks(pts(this.done, "first_pts"), num, den),
				ticks(timeline.firstPts, tb.num, tb.den),
			) === 0 &&
			compare(ticks(pts(this.done, "end_pts"), num, den), end) === 0
		);
	}
}
