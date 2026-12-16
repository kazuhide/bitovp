import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

function* samples() {
	// Cover one cycle of several rounded frame grids, including the 24 fps
	// 0, 42, 83 ms regression. Also check authored durations on those steps.
	const tickNs = 1_000_000;
	for (const [period, scale] of [
		[1000, 24],
		[1000, 25],
		[1001, 30],
		[1001, 60],
	]) {
		const defaultNs = Math.floor((period * tickNs) / scale);
		for (let i = 0; i < scale; i++) {
			const p = Math.round((i * period) / scale);
			const q = Math.round(((i + 1) * period) / scale);
			for (const block of [null, q - p, q - p + 1]) {
				yield { p, q, defaultNs, tickNs, block };
			}
		}
	}

	// Exercise exact thresholds and their immediate neighbours, including
	// odd divisors, sub-tick defaults, duplicate/reversed PTS and real gaps.
	const p = 12_345_678;
	for (const tickNs of [3, 1000, 1_000_000]) {
		for (const step of [1, 2, 41, 42, 257]) {
			for (const delta of [-1, 0, step - 1, step, step + 1, step + 7]) {
				for (const boundary of [
					tickNs,
					step * tickNs,
					Math.floor((step + 0.5) * tickNs),
					(step + 1) * tickNs,
				]) {
					for (const defaultNs of [boundary - 1, boundary, boundary + 1]) {
						for (const block of [null, step]) {
							yield { p, q: p + delta, defaultNs, tickNs, block };
						}
					}
				}
			}
		}
	}
}

test("strict WebM timing agrees with exact interval bounds", (t) => {
	const cases = Array.from(samples());
	assert.ok(
		cases.some(({ p, q, block }) => p === 42 && q === 83 && block === null),
	);
	const rows = JSON.parse(
		execFileSync(
			"lean",
			["-DwarningAsError=true", "--run", "StrictWebmClock.lean"],
			{
				cwd: new URL(".", import.meta.url),
				input: `${JSON.stringify(cases)}\n`,
				encoding: "utf8",
				timeout: 60_000,
			},
		),
	);
	assert.equal(rows.length, cases.length);
	for (const [index, sample] of cases.entries()) {
		const { p, q, defaultNs, tickNs, block } = sample;
		const step = q - p;
		const [strict, ordinary] = rows[index];
		const label = JSON.stringify(sample);
		if (block !== null) {
			assert.deepEqual(strict, [block, block <= step], label);
			assert.deepEqual(ordinary, strict, label);
			continue;
		}

		// Characterize the two rounding cells by integer inequalities.
		// Doubling both sides keeps half-tick ties exact for odd tick sizes.
		const [floor, fitsStrict] = strict;
		assert.ok(floor * tickNs <= defaultNs, label);
		assert.ok(defaultNs < (floor + 1) * tickNs, label);
		assert.equal(
			fitsStrict,
			tickNs <= defaultNs && defaultNs < (step + 1) * tickNs,
			label,
		);
		const [nearest, fitsOrdinary] = ordinary;
		assert.ok((2 * nearest - 1) * tickNs <= 2 * defaultNs, label);
		assert.ok(2 * defaultNs < (2 * nearest + 1) * tickNs, label);
		assert.equal(
			fitsOrdinary,
			tickNs <= 2 * defaultNs && 2 * defaultNs < (2 * step + 1) * tickNs,
			label,
		);
	}
	t.diagnostic(
		`${cases.length} generated PTS and duration cases, each in both demux modes`,
	);
});
