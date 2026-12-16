import { compare, delta, fraction, ms, type Time, ticks } from "./math";

export type Span = { start: Time; end: Time; id: number };
export type Neighbor = (a: Time, later: boolean) => Time | null;

/** Timestamp and stderr pipes are delivered independently. Remember both pending
 * boundaries and a bounded history. Lost history is never extrapolated on VFR. */
export class BoundaryClock {
	private readonly wanted = new Map<bigint, { prev?: number; next?: number }>();
	private readonly history = new Map<
		number,
		{ prev?: number; next?: number }
	>();
	private readonly pending: Time[] = [];
	private first?: number;
	private last?: number;
	private scale?: { num: number; den: number };
	request(at: Time) {
		const scale = this.scale;
		if (!scale) {
			if (this.pending.length < 6400) this.pending.push(at);
			return;
		}
		const num = at.n * BigInt(scale.den),
			den = at.d * BigInt(scale.num);
		if (num % den !== 0n || this.wanted.size >= 6400) return;
		const k = num / den;
		if (!this.wanted.has(k))
			this.wanted.set(k, this.history.get(Number(k)) ?? {});
	}
	frame(pts: number, num: number, den: number) {
		if (!this.scale) {
			this.scale = { num, den };
			this.first = pts;
			for (const at of this.pending) this.request(at);
			this.pending.length = 0;
		}
		const item = this.wanted.get(BigInt(pts)) ?? {};
		if (this.last !== undefined) {
			const previous = this.history.get(this.last);
			if (previous) previous.next = pts - this.last;
			item.prev = pts - this.last;
		}
		this.history.set(pts, item);
		this.last = pts;
		if (this.history.size > 6400) {
			const first = this.history.keys().next().value;
			if (first !== undefined) this.history.delete(first);
		}
	}
	finish(end: Time, cadence: number | null): Neighbor {
		const scale = this.scale;
		if (!scale) return () => null;
		const { num, den } = scale;
		const endTick = end.n * BigInt(den),
			base = end.d * BigInt(num);
		if (
			endTick % base === 0n &&
			endTick / base <= BigInt(Number.MAX_SAFE_INTEGER) &&
			endTick / base >= BigInt(Number.MIN_SAFE_INTEGER)
		)
			this.frame(Number(endTick / base), num, den);
		return (at, later) => {
			const value = at.n * BigInt(den),
				div = at.d * BigInt(num);
			if (value % div !== 0n) return null;
			const item = this.wanted.get(value / div);
			const width = later ? item?.next : item?.prev;
			if (width !== undefined) return width > 0 ? ticks(width, num, den) : null;
			if (
				this.last === undefined ||
				this.first === undefined ||
				cadence === null ||
				cadence <= 0 ||
				value / div < BigInt(this.first) ||
				(!later && value / div === BigInt(this.first))
			)
				return null;
			const distance = BigInt(this.last) - value / div;
			if (
				distance < 0n ||
				distance % BigInt(cadence) !== 0n ||
				(later && distance === 0n)
			)
				return null;
			return ticks(cadence, num, den);
		};
	}
}
function edge(a: Time, b: Time, width: Neighbor) {
	const order = compare(b, a);
	if (!order) return true;
	const bound = width(a, order > 0);
	return bound === null
		? null
		: compare(order > 0 ? delta(b, a) : delta(a, b), bound) <= 0;
}
const sorted = (a: Span, b: Span) =>
	compare(a.start, b.start) || compare(a.end, b.end) || a.id - b.id;
function eligible(items: readonly Span[], minimum: number) {
	const result = items
		.filter((x) => compare(delta(x.end, x.start), ms(minimum)) >= 0)
		.sort(sorted);
	for (let i = 1; i < result.length; i++) {
		const prev = result[i - 1],
			next = result[i];
		if (prev && next && compare(prev.end, next.start) > 0) return null;
	}
	return result;
}

/** Both signal streams consist of disjoint runs. A time-ordered sweep of
 * their union therefore visits each bipartite component exactly once. */
export function reconcile(
	v2: readonly Span[],
	shadow: readonly Span[],
	v2EffectiveMinMs: number,
	shadowCollectMinMs: number,
	width: Neighbor,
) {
	const reconcileMinMs = Math.max(v2EffectiveMinMs, shadowCollectMinMs);
	const a = eligible(v2, reconcileMinMs),
		b = eligible(shadow, reconcileMinMs);
	if (!a || !b) return null;
	const counts = {
		v2Only: 0,
		shadowOnly: 0,
		matched: 0,
		boundaryShift: 0,
		boundaryToleranceUndetermined: 0,
		splitOrMerged: 0,
	};
	const intervalCounts = {
		splitLeft: 0,
		splitRight: 0,
		v2TotalObservedCount: v2.length,
		shadowTotalObservedCount: shadow.length,
		v2ExcludedByMinDurationCount: v2.length - a.length,
		shadowExcludedByMinDurationCount: shadow.length - b.length,
	};
	const details: object[] = [];
	let omittedDetailsCount = 0;
	let i = 0,
		j = 0;
	while (i < a.length || j < b.length) {
		const x = a[i],
			y = b[j];
		if (!y || (x && compare(x.end, y.start) <= 0)) {
			counts.v2Only++;
			i++;
			continue;
		}
		if (!x || compare(y.end, x.start) <= 0) {
			counts.shadowOnly++;
			j++;
			continue;
		}
		const l = i++,
			r = j++;
		let end = compare(x.end, y.end) > 0 ? x.end : y.end;
		for (;;) {
			const left = a[i],
				right = b[j];
			if (left && compare(left.start, end) < 0) {
				if (compare(left.end, end) > 0) end = left.end;
				i++;
			} else if (right && compare(right.start, end) < 0) {
				if (compare(right.end, end) > 0) end = right.end;
				j++;
			} else break;
		}
		if (i - l + j - r > 2) {
			counts.splitOrMerged++;
			intervalCounts.splitLeft += i - l;
			intervalCounts.splitRight += j - r;
			if (details.length >= 64) {
				omittedDetailsCount++;
				continue;
			}
			details.push({
				kind: "splitOrMerged",
				leftCount: i - l,
				rightCount: j - r,
				leftIds: a.slice(l, Math.min(i, l + 64)).map((x) => x.id),
				rightIds: b.slice(r, Math.min(j, r + 64)).map((x) => x.id),
				idsTruncated: i - l > 64 || j - r > 64,
			});
		} else {
			const start = edge(x.start, y.start, width),
				stop = edge(x.end, y.end, width);
			const kind =
				start === false || stop === false
					? "boundaryShift"
					: start === null || stop === null
						? "boundaryToleranceUndetermined"
						: "matched";
			counts[kind]++;
			if (kind !== "matched") {
				if (details.length >= 64) {
					omittedDetailsCount++;
					continue;
				}
				details.push({
					kind,
					leftId: x.id,
					rightId: y.id,
					startDelta: fraction(delta(y.start, x.start)),
					endDelta: fraction(delta(y.end, x.end)),
				});
			}
		}
	}
	const paired =
		counts.matched +
		counts.boundaryShift +
		counts.boundaryToleranceUndetermined;
	const conserved =
		counts.v2Only + paired + intervalCounts.splitLeft === a.length &&
		counts.shadowOnly + paired + intervalCounts.splitRight === b.length;
	if (!conserved) return null;
	return {
		conserved,
		v2EffectiveMinMs,
		shadowCollectMinMs,
		reconcileMinMs,
		componentCounts: counts,
		intervalCounts,
		details,
		omittedDetailsCount,
	};
}
