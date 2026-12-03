import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import { CoverageHistory, captureCoverage, coveredIntervals } from "./coverage";
import { failureKey, minimize } from "./search";

test("a new path in the same function advances coverage but repeating it does not", async () => {
	const filename = "bitovp-coverage-probe.js";
	const profiler = await captureCoverage(new Map([[filename, "probe"]]));
	try {
		const destination: (value: string) => string = new Script(
			'(function destination(value) { if (value === "ready") return "compiled"; return "waiting"; })',
			{ filename },
		).runInThisContext();
		await profiler.take();
		const history = new CoverageHistory();
		assert.equal(destination("ready"), "compiled");
		const first = history.observe(await profiler.take());
		assert.equal(destination("ready"), "compiled");
		assert.equal(history.observe(await profiler.take()), 0);
		assert.equal(destination("other"), "waiting");
		const second = history.observe(await profiler.take());
		assert.ok(first > 0);
		assert.ok(second > 0, "V8 omitted a block with the enclosing count");
		assert.equal(history.observe(await profiler.take()), 0);
	} finally {
		profiler.close();
	}
});

test("nested ranges preserve their nearest counter", () => {
	assert.deepEqual(
		coveredIntervals([
			{ startOffset: 0, endOffset: 100, count: 1 },
			{ startOffset: 20, endOffset: 80, count: 0 },
			{ startOffset: 30, endOffset: 50, count: 1 },
			{ startOffset: 85, endOffset: 90, count: 2 },
		]),
		[
			[0, 20],
			[30, 50],
			[80, 85],
			[85, 90],
			[90, 100],
		],
	);
});

test("the reducer retains the same failed property and drops unrelated draft fields", () => {
	const input = {
		target: "vod-draft",
		raw: '{"mode":"bad","metadata":"extra"}',
	} as const;
	function verify({ raw }: typeof input | { raw: string }) {
		const value = JSON.parse(raw);
		if (value?.mode === "bad") throw new Error("lost-mode");
		throw new Error("unrelated-rejection");
	}
	const failed = failureKey(input, verify);
	assert.ok(failed);
	const result = minimize(input, failed, verify, 64);
	assert.deepEqual(JSON.parse(result.raw), { mode: "bad" });
	assert.equal(failureKey(result, verify), failed);
	assert.ok(result.raw.length < input.raw.length);
});
