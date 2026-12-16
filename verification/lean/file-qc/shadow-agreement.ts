import assert from "node:assert/strict";
import test from "node:test";
import {
	classifyEdge,
	measurement,
	ms,
	type Regression,
	ShortTerm,
	ticks,
} from "../../../apps/worker/src/file-qc/shadow/math";
import { reconcile } from "../../../apps/worker/src/file-qc/shadow/compare";

type Case = { operation: string; input: unknown; expected: unknown };
type Batch = (
	requests: readonly { schemaVersion: 1; operation: string; input: unknown }[],
) => unknown[];

type Run = { start: number; stop: number };
type Width = { tick: number; prev: number | null; next: number | null };

function check(batch: Batch, cases: Case[]) {
	for (let i = 0; i < cases.length; i += 256) {
		const group = cases.slice(i, i + 256);
		const answers = batch(group.map(({ operation, input }) => ({ schemaVersion: 1, operation, input })));
		for (const [index, entry] of group.entries()) {
			assert.deepEqual(answers[index], entry.expected, JSON.stringify(entry));
		}
	}
}

function fromMask(mask: number): Run[] {
	const result: Run[] = [];
	for (let i = 0; i < 5; i++) {
		if (!(mask & (1 << i))) continue;
		const start = i - 2;
		while (mask & (1 << (i + 1))) i++;
		result.push({ start, stop: i - 1 });
	}
	return result;
}

function comparison(left: Run[], right: Run[], minimum: number, widths: Width[]): Case {
	const span = ({ start, stop }: Run, id: number) => ({ id, start: ms(start), end: ms(stop) });
	const result = reconcile(left.map(span), right.map(span), minimum, 0, (t, later) => {
		const step = widths.find((w) => BigInt(w.tick) * t.d === t.n * 1000n);
		const n = later ? step?.next : step?.prev;
		return n === undefined || n === null ? null : ms(n);
	});
	assert.ok(result);
	const { splitLeft, splitRight, v2ExcludedByMinDurationCount, shadowExcludedByMinDurationCount } =
		result.intervalCounts;
	return {
		operation: "shadowReconcile",
		input: { left, right, minimum, widths },
		expected: {
			counts: { ...result.componentCounts, splitLeft, splitRight },
			v2ExcludedByMinDurationCount,
			shadowExcludedByMinDurationCount,
		},
	};
}

export function shadowAgreement(batch: Batch) {
	test("shadow centered coordinates agree with Rev 4 pre/post and half-even examples", () => {
		const cases: Case[] = [];
		function projection(
			divisor: number,
			t: number[],
			y: number[],
			expected: unknown,
		) {
			const points = t.map((x, i) => ({ x, y: y[i] }));
			cases.push({
				operation: "shadowProjection",
				input: { first: t[0], last: t[t.length - 1], divisor, points },
				expected,
			});
		}
		const pre = { n: 4, sx: 1, sxx: 80004001, sy: 1366, syy: 763236, sxy: -4491900 };
		projection(10000, [0, 40000000, 80010000, 120005000], [620, 606, 100, 40], pre);
		projection(10000, [0, 39995000, 80005000, 120005000], [40, 100, 606, 620], {
			...pre,
			sx: -1,
			sxy: 4491900,
		});
		// Centered coordinates [-2, -1.5, -0.5, 0.5, 1.5, 2] round toward even.
		projection(2, [-4, -3, -1, 1, 3, 4], [1, 1, 1, 2, 2, 2],
			{ n: 6, sx: 0, sxx: 16, sy: 9, syy: 15, sxy: 4 });
		projection(0, [0, 1], [1, 1], null);
		projection(1, [0, 200001], [1, 1], null);
		check(batch, cases);
	});

	test("shadow OLS uses signed integer margins and unrounded duration in all five states", () => {
		const cases: Case[] = [];
		const base: Regression = {
			n: 4, sx: 1, sxx: 80004001, sy: 1366, syy: 763236, sxy: -4491900,
			y0: 620, yn: 40, ya: 20, adj: 1, mono: 1000,
		};
		const variants: Partial<Regression>[] = [
			{}, { n: 3 }, { sx: 0, sxx: 0 }, { sy: 4, syy: 4 }, { yn: 19 },
			{ y0: 139 }, { y0: 140 }, { adj: 0 }, { mono: 799 }, { mono: 800 },
			{ yn: 170 }, { yn: 171 }, { yn: 439 }, { yn: 440 }, { y0: null }, { yn: null },
			// A safe-integer wide window whose OLS products exceed safe JS arithmetic.
			{ n: 512, sx: 0, sxx: 5120000000000, sy: 3072000, syy: 36864000000,
				sxy: -307200000000, ya: 0, y0: 12000, yn: 0 },
		];
		for (const change of variants) {
			const x = { ...base, ...change };
			for (const pre of [true, false]) {
				const r = pre ? x : { ...x, sx: -x.sx, sxy: -x.sxy, y0: x.yn, yn: x.y0 };
				const { n, sx, sxx, sy, syy, sxy } = r;
				for (const durationNum of [119999999, 120000000, 120005000]) {
					const durationDen = 1000000000;
					cases.push({
						operation: "shadowEdge",
						input: {
							stats: { n, sx, sxx, sy, syy, sxy },
							outer: x.y0, near: x.yn, anchor: x.ya, pre,
							adjacent: x.adj === 1, mono: x.mono, durationNum, durationDen,
						},
						expected: classifyEdge(r, pre, ticks(durationNum, 1, durationDen)),
					});
				}
			}
		}
		assert.equal(new Set(cases.map((entry) => entry.expected)).size, 5);
		check(batch, cases);
	});

	test("shadow invalidity precedes truncation and the first complete short-term window is exact", () => {
		const cases: Case[] = [];
		for (const invalid of [false, true]) {
			for (const dropped of [0, 1, 300]) {
				for (const eligible of [true, false]) {
					cases.push({
						operation: "shadowDetector",
						input: { eligible, invalid, dropped },
						expected: eligible ? measurement(invalid, dropped) : "NOT_APPLICABLE_OR_UNSUPPORTED",
					});
				}
			}
			for (const sr of [48000, 11025, 8000]) {
				const step = Math.floor(sr / 10);
				for (const samples of [null, 3 * sr - 1, 3 * sr, 31 * step - 1, 31 * step]) {
					const rows = Math.floor((samples ?? 3 * sr) / step);
					for (const receipt of [null, rows, rows - 1]) {
						const window = new ShortTerm(sr);
						for (let i = 1; i <= rows; i++) window.observe(i, invalid && i === 1 ? null : -17228);
						cases.push({
							operation: "shadowWindow",
							input: { sr, samples, rows, receipt, invalid },
							expected: window.finish(samples, receipt).status,
						});
					}
				}
			}
		}
		check(batch, cases);
	});

	test("shadow half-open component counts agree under exclusions and either input order", () => {
		const cases: Case[] = [];
		const widths = [{ tick: 0, prev: null, next: 1 }, { tick: 1, prev: 2, next: 1 }];
		for (let a = 0; a < 32; a++) {
			for (let b = 0; b < 32; b++) {
				const l = fromMask(a), r = fromMask(b);
				const minimum = (a + b) % 3;
				cases.push(comparison(l, r, minimum, widths));
				const reversed = comparison([...l].reverse(), [...r].reverse(), minimum, widths);
				assert.deepEqual(reversed.expected, cases.at(-1)?.expected);
				cases.push(reversed);
			}
		}
		for (const next of [null, 40, 80]) {
			cases.push(comparison([{ start: 0, stop: 560 }], [{ start: 0, stop: 640 }],
				500, [{ tick: 560, prev: 40, next }]));
		}
		cases.push(comparison([{ start: 0, stop: 2 }, { start: 3, stop: 5 }],
			[{ start: 1, stop: 4 }, { start: 4, stop: 6 }], 0, []));
		check(batch, cases);
	});
}
